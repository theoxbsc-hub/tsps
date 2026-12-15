/**
 * Splits a ParticleSystem's live particles into the four draw passes both renderers use, in draw
 * order: alpha billboards, alpha octahedra (each sorted back to front), then additive billboards
 * and additive octahedra (order independent). All passes share one contiguous instance array of
 * PARTICLE_INSTANCE_STRIDE floats; every buffer is preallocated.
 */
import {
    PARTICLE_BLEND_ADDITIVE,
    PARTICLE_BLEND_ALPHA,
    PARTICLE_INSTANCE_STRIDE,
    PARTICLE_RENDER_BILLBOARD,
    PARTICLE_RENDER_MODEL3D,
    type ParticleSystem,
} from "./ParticleSystem";

export interface ParticlePass {
    renderMode: number;
    blendMode: number;
    /** First instance of the pass in `data`. */
    first: number;
    count: number;
}

const PASS_ORDER: readonly [number, number][] = [
    [PARTICLE_RENDER_BILLBOARD, PARTICLE_BLEND_ALPHA],
    [PARTICLE_RENDER_MODEL3D, PARTICLE_BLEND_ALPHA],
    [PARTICLE_RENDER_BILLBOARD, PARTICLE_BLEND_ADDITIVE],
    [PARTICLE_RENDER_MODEL3D, PARTICLE_BLEND_ADDITIVE],
];

export class ParticleInstancePacker {
    readonly data: Float32Array;
    readonly passes: ParticlePass[] = PASS_ORDER.map(([renderMode, blendMode]) => ({
        renderMode,
        blendMode,
        first: 0,
        count: 0,
    }));
    /** Instances written by the last `pack`. */
    total = 0;
    private readonly scratch: Float32Array;
    private readonly keys: Float32Array;
    private readonly order: Uint32Array;
    private readonly byDepth = (a: number, b: number): number => this.keys[a] - this.keys[b];

    constructor(readonly capacity: number) {
        this.data = new Float32Array(capacity * PARTICLE_INSTANCE_STRIDE);
        this.scratch = new Float32Array(capacity * PARTICLE_INSTANCE_STRIDE);
        this.keys = new Float32Array(capacity);
        this.order = new Uint32Array(capacity);
    }

    /**
     * Packs every pass. `viewMatrix` is the column-major world-to-view matrix; alpha passes are
     * sorted by view-space z ascending (the camera looks down -z, so farthest first).
     */
    pack(system: ParticleSystem, viewMatrix: ArrayLike<number>): number {
        const S = PARTICLE_INSTANCE_STRIDE;
        let first = 0;
        for (const pass of this.passes) {
            pass.first = first;
            if (first >= this.capacity) {
                pass.count = 0;
                continue;
            }
            if (pass.blendMode !== PARTICLE_BLEND_ALPHA) {
                pass.count = system.packInstances(this.data.subarray(first * S), pass.renderMode, pass.blendMode);
            } else {
                const n = system.packInstances(
                    this.scratch.subarray(0, (this.capacity - first) * S),
                    pass.renderMode,
                    pass.blendMode,
                );
                this.sortInto(n, first, viewMatrix);
                pass.count = n;
            }
            first += pass.count;
        }
        this.total = first;
        return first;
    }

    private sortInto(n: number, first: number, v: ArrayLike<number>): void {
        const S = PARTICLE_INSTANCE_STRIDE;
        const src = this.scratch;
        for (let i = 0; i < n; i++) {
            const o = i * S;
            this.keys[i] = v[2] * src[o] + v[6] * src[o + 1] + v[10] * src[o + 2] + v[14];
            this.order[i] = i;
        }
        if (n > 1) this.order.subarray(0, n).sort(this.byDepth);
        const dst = this.data;
        for (let i = 0; i < n; i++) {
            const from = this.order[i] * S;
            const to = (first + i) * S;
            for (let k = 0; k < S; k++) dst[to + k] = src[from + k];
        }
    }
}

/** Unit quad corners (x, y) for billboards, two triangles. */
export const PARTICLE_QUAD_CORNERS = new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]);
export const PARTICLE_QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

/** Unit octahedron for model3d particles: 6 vertices, 8 faces (24 indices). */
export const PARTICLE_OCTA_VERTICES = new Float32Array([1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1]);
export const PARTICLE_OCTA_INDICES = new Uint16Array([
    0, 2, 4, 2, 1, 4, 1, 3, 4, 3, 0, 4,
    2, 0, 5, 1, 2, 5, 3, 1, 5, 0, 3, 5,
]);
