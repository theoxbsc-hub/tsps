/**
 * Procedural particle sprite atlas: a deterministic 256×256 RGBA8 image built in plain JS (no DOM or
 * canvas), so WebGL, WebGPU, the Studio preview and tests all upload the exact same bytes.
 *
 * Layout: 64×64 cells in a 4×4 grid (16 shapes), cell index = row * 4 + col. COLS × CELL and
 * ROWS × CELL must both equal the texture size: the shaders divide the UV by COLS and ROWS, so a
 * mismatch (the old 4×2 grid in a 256-high texture) samples two cells stacked into one sprite.
 * Each cell's RGB is the sprite's shading and alpha its coverage. Every shape is also faded out by a
 * round mask before its cell edge, and the 2 outer pixels of every cell are fully transparent with
 * coverage feathering in over the next 3, so bilinear filtering and mipmaps never bleed a neighbour
 * or show a box edge. Shaders tint RGB by the particle colour and multiply alpha by its opacity.
 */
import type { ParticleShape } from "../../custom/particles/particleTypes";

export const PARTICLE_ATLAS_WIDTH = 256;
export const PARTICLE_ATLAS_HEIGHT = 256;
export const PARTICLE_ATLAS_COLS = 4;
export const PARTICLE_ATLAS_ROWS = 4;
export const PARTICLE_ATLAS_CELL = 64;

export const SHAPE_TO_CELL: Readonly<Record<ParticleShape, number>> = {
    default: 0,
    smoke: 1,
    spark: 2,
    star: 3,
    ring: 4,
    square: 5,
    wisp: 6,
    flame: 7,
    ember: 8,
    snowflake: 9,
    petal: 10,
    rune: 11,
    skull: 12,
    lightning: 13,
    droplet: 14,
    halo: 15,
};
/** Alias of SHAPE_TO_CELL. */
export const SHAPE_UV_INDEX = SHAPE_TO_CELL;

/** [u0, v0, u1, v1] of a cell in normalized texture coordinates (v0 = top row). */
export function particleCellUv(cell: number): [number, number, number, number] {
    const col = cell % PARTICLE_ATLAS_COLS;
    const row = Math.floor(cell / PARTICLE_ATLAS_COLS);
    return [
        col / PARTICLE_ATLAS_COLS,
        row / PARTICLE_ATLAS_ROWS,
        (col + 1) / PARTICLE_ATLAS_COLS,
        (row + 1) / PARTICLE_ATLAS_ROWS,
    ];
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (a: number, b: number, v: number) => {
    const t = clamp01((v - a) / (b - a));
    return t * t * (3 - 2 * t);
};

// Deterministic value noise (integer hash, no Math.random) for the smoke puff.
function hash2(x: number, y: number, seed: number): number {
    let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed, 2246822519);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function valueNoise(x: number, y: number, seed: number): number {
    const xi = Math.floor(x), yi = Math.floor(y);
    const xf = x - xi, yf = y - yi;
    const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    const a = hash2(xi, yi, seed), b = hash2(xi + 1, yi, seed);
    const c = hash2(xi, yi + 1, seed), d = hash2(xi + 1, yi + 1, seed);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function fbm(x: number, y: number): number {
    let sum = 0, amp = 0.5, freq = 1, norm = 0;
    for (let octave = 0; octave < 4; octave++) {
        sum += amp * valueNoise(x * freq, y * freq, 17 + octave);
        norm += amp;
        amp *= 0.5;
        freq *= 2.03;
    }
    return sum / norm;
}

/** Soft overlapping lobes of the smoke puff: [x, y, radius, weight] in cell space (-1..1). */
const SMOKE_LOBES: readonly (readonly [number, number, number, number])[] = [
    [0, 0.05, 0.5, 1],
    [-0.28, -0.12, 0.34, 0.8],
    [0.3, -0.16, 0.32, 0.75],
    [-0.1, -0.34, 0.3, 0.7],
    [0.18, 0.26, 0.3, 0.65],
    [-0.32, 0.22, 0.26, 0.55],
];

type Sample = { a: number; l: number };

const gauss = (d: number, sigma: number) => Math.exp(-(d * d) / (2 * sigma * sigma));
/** Soft union of coverages (screen blend): overlaps brighten without a hard seam. */
const screen = (a: number, b: number) => 1 - (1 - clamp01(a)) * (1 - clamp01(b));

/** Distance from (px, py) to the segment (ax, ay)–(bx, by). */
function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
    const dx = bx - ax, dy = by - ay;
    const t = clamp01(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy));
    return Math.hypot(px - ax - dx * t, py - ay - dy * t);
}

/**
 * Approximate signed distance to a vertical teardrop running from tipY (v = 0) to baseY (v = 1),
 * half-width k·v^a·(1 − v)^b at each height; outside the span it is the distance to the end point.
 */
function teardropDistance(x: number, y: number, tipY: number, baseY: number, k: number, a: number, b: number): number {
    const v = (y - tipY) / (baseY - tipY);
    if (v <= 0) return Math.hypot(x, y - tipY);
    if (v >= 1) return Math.hypot(x, y - baseY);
    return Math.abs(x) - k * Math.pow(v, a) * Math.pow(1 - v, b);
}

/** Lightning bolt polyline (tip to tip) and its side fork, in cell space. */
const BOLT: readonly (readonly [number, number])[] = [[0.2, -0.76], [-0.1, -0.06], [0.12, 0.06], [-0.18, 0.74]];
const BOLT_FORK: readonly [number, number, number, number] = [0.12, 0.06, 0.42, 0.32];

/** Coverage (a) and shading (l) of one shape at cell-space (x, y) ∈ [-1, 1], r = |(x, y)|. */
function sampleShape(shape: ParticleShape, x: number, y: number, r: number, out: Sample): void {
    out.l = 1;
    switch (shape) {
        case "default": {
            // Luminous orb: a bright core inside a wide soft bloom.
            out.a = screen(gauss(r, 0.24), 0.35 * gauss(r, 0.42));
            out.l = 0.86 + 0.14 * gauss(r, 0.2);
            return;
        }
        case "smoke": {
            let density = 0;
            for (const [lx, ly, lr, w] of SMOKE_LOBES) {
                const dx = x - lx, dy = y - ly;
                density += w * Math.exp(-(dx * dx + dy * dy) / (2 * lr * lr * 0.45));
            }
            // Low-frequency noise: broad billows rather than grain.
            const noise = fbm(x * 2 + 7.3, y * 2 + 2.9);
            density *= 0.4 + 0.95 * noise;
            density *= 1 - smoothstep(0.42, 0.92, r); // long feather: overlapping puffs blend into mist
            // Exponential saturation instead of a clamp: dense centres never flatten into a hard plateau.
            out.a = 1 - Math.exp(-1.9 * density);
            out.l = 0.72 + 0.28 * clamp01(noise * 1.2 - y * 0.15);
            return;
        }
        case "spark": {
            const core = gauss(r, 0.07);
            const halo = 0.55 * gauss(r, 0.24);
            out.a = clamp01(core + halo);
            out.l = 0.82 + 0.18 * gauss(r, 0.1);
            return;
        }
        case "star": {
            const ax = Math.abs(x), ay = Math.abs(y);
            const ray = (along: number, across: number) =>
                gauss(across, 0.032 * (1 - 0.6 * clamp01(along / 0.8))) * Math.pow(clamp01(1 - along / 0.8), 1.5);
            const flare = Math.max(ray(ax, ay), ray(ay, ax));
            out.a = clamp01(flare + 0.85 * gauss(r, 0.15));
            return;
        }
        case "ring": {
            const band = gauss(r - 0.6, 0.07);
            const glow = 0.18 * gauss(r, 0.4);
            out.a = clamp01(band + glow);
            return;
        }
        case "square": {
            // Rounded (superellipse) pixel mote with a soft bevel toward its rim.
            const d = Math.pow(Math.pow(Math.abs(x), 6) + Math.pow(Math.abs(y), 6), 1 / 6);
            out.a = 1 - smoothstep(0.5, 0.62, d);
            out.l = 1 - 0.28 * smoothstep(0.3, 0.6, d);
            return;
        }
        case "wisp": {
            // A comma of mist: bright head, a tail spiralling inward and thinning, over a faint core.
            const theta = Math.atan2(y, x);
            const t = (((theta - 0.6) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) / 4.2; // 0 at the head
            let tail = 0;
            if (t <= 1) {
                const radius = 0.46 - 0.24 * t;
                tail = gauss(r - radius, 0.1 * (1 - t) + 0.025) * Math.pow(1 - t, 0.8);
            }
            const head = gauss(Math.hypot(x - 0.46 * Math.cos(0.6), y - 0.46 * Math.sin(0.6)), 0.14);
            out.a = screen(screen(tail, head), 0.55 * gauss(r, 0.17));
            out.l = 0.8 + 0.2 * head;
            return;
        }
        case "flame": {
            // Teardrop lick, tip up, with a gentle sway and a hot core low in the body.
            // Main tongue curling to one side plus a smaller lick beside it.
            const v = clamp01((y + 0.72) / 1.3);
            const sway = 0.2 * Math.sin((1 - v) * 2.6) * (1 - v) * (1 - v);
            const main = 1 - smoothstep(-0.12, 0.02, teardropDistance(x - sway, y, -0.72, 0.58, 1.06, 1.3, 0.5));
            const lick = 1 - smoothstep(-0.08, 0.02, teardropDistance(x + 0.2, y, -0.3, 0.5, 0.55, 1.2, 0.5));
            out.a = screen(main, 0.8 * lick);
            out.l = 0.7 + 0.3 * gauss(Math.hypot(x, y - 0.26), 0.2);
            return;
        }
        case "ember": {
            // Irregular cinder flake: a noise-bent outline around a white-hot centre.
            const theta = Math.atan2(y, x);
            const edge = 0.42 * (0.78 + 0.45 * valueNoise(Math.cos(theta) * 1.7 + 3, Math.sin(theta) * 1.7 + 5, 41));
            out.a = 1 - smoothstep(edge - 0.1, edge, r);
            out.l = (0.62 + 0.38 * gauss(r, 0.2)) * (0.85 + 0.15 * fbm(x * 4 + 1.3, y * 4 + 8.1));
            return;
        }
        case "snowflake": {
            // Fold into one 30° wedge so a single arm (+x) with two branch pairs draws all six.
            const sector = Math.PI / 3;
            let theta = ((Math.atan2(y, x) % sector) + sector) % sector;
            if (theta > sector / 2) theta = sector - theta;
            const qx = r * Math.cos(theta), qy = r * Math.sin(theta);
            const c60 = Math.cos(sector), s60 = Math.sin(sector);
            const arm = gauss(segmentDistance(qx, qy, 0, 0, 0.76, 0), 0.03) * (1 - smoothstep(0.62, 0.8, qx));
            const branch1 = gauss(segmentDistance(qx, qy, 0.34, 0, 0.34 + 0.2 * c60, 0.2 * s60), 0.026);
            const branch2 = gauss(segmentDistance(qx, qy, 0.54, 0, 0.54 + 0.12 * c60, 0.12 * s60), 0.024);
            out.a = Math.max(arm, branch1, branch2, gauss(r, 0.11));
            return;
        }
        case "petal": {
            // Leaf/petal: pointed tip, round base, slight curl, darker midrib.
            const v = clamp01((y + 0.7) / 1.3);
            const curl = 0.1 * (v - 0.5) * (v - 0.5);
            const d = teardropDistance(x - curl, y, -0.7, 0.6, 0.95, 0.75, 0.55);
            out.a = 1 - smoothstep(-0.06, 0.02, d);
            out.l = 1 - 0.2 * gauss(x - curl, 0.022) * v;
            return;
        }
        case "rune": {
            // Faceted diamond shard with a crisp edge, a lit facet and a soft glow around it.
            const d = Math.abs(x) / 0.4 + Math.abs(y) / 0.68;
            const body = 1 - smoothstep(0.88, 1, d);
            out.a = screen(body, 0.32 * gauss(r, 0.34));
            const facet = smoothstep(-0.06, 0.06, -x - 0.35 * y);
            out.l = body > 0.01 ? 0.72 + 0.2 * facet + 0.08 * gauss(r, 0.12) : 0.85;
            return;
        }
        case "skull": {
            const cranium = 1 - smoothstep(0.36, 0.44, Math.hypot(x, y + 0.12));
            const qx = Math.abs(x) - 0.2, qy = Math.abs(y - 0.32) - 0.14;
            const jawSdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - 0.07;
            const jaw = 1 - smoothstep(-0.04, 0.03, jawSdf);
            const eye = 1 - smoothstep(0.07, 0.12, Math.hypot(Math.abs(x) - 0.16, y + 0.08));
            const nose = 1 - smoothstep(0.03, 0.07, Math.hypot(x, y - 0.13));
            const teeth = y > 0.3 ? gauss(((Math.abs(x) + 0.045) % 0.09) - 0.045, 0.01) : 0;
            const hole = Math.max(eye, 0.8 * nose);
            out.a = Math.max(cranium, jaw) * (1 - 0.6 * hole);
            out.l = (1 - 0.85 * hole) * (1 - 0.35 * teeth);
            return;
        }
        case "lightning": {
            let d = Infinity;
            for (let k = 1; k < BOLT.length; k++) {
                d = Math.min(d, segmentDistance(x, y, BOLT[k - 1][0], BOLT[k - 1][1], BOLT[k][0], BOLT[k][1]));
            }
            const fork = segmentDistance(x, y, ...BOLT_FORK);
            const taper = 1 - smoothstep(0.55, 0.8, r); // thin, fading ends
            const core = gauss(d, 0.03 * (0.4 + 0.6 * taper)) * (0.35 + 0.65 * taper);
            const glow = 0.45 * gauss(d, 0.1) * taper;
            const branch = 0.7 * gauss(fork, 0.02) * (1 - smoothstep(0.2, 0.55, r));
            out.a = clamp01(Math.max(core, branch) + glow);
            out.l = 0.78 + 0.22 * Math.max(core, branch);
            return;
        }
        case "droplet": {
            // Round bottom (circle at y = 0.2, radius 0.4) rising to a point at y = -0.68.
            let d: number;
            if (y >= 0.2) d = Math.hypot(x, y - 0.2) - 0.4;
            else if (y <= -0.68) d = Math.hypot(x, y + 0.68);
            else d = (Math.abs(x) - 0.4 * Math.pow((y + 0.68) / 0.88, 1.4)) * 0.85;
            out.a = 1 - smoothstep(-0.06, 0.02, d);
            out.l = 0.7 + 0.3 * gauss(Math.hypot(x + 0.13, y - 0.1), 0.1);
            return;
        }
        case "halo": {
            // Wide, very soft haze with a slow ripple so stacked halos read as aurora, not discs.
            out.a = gauss(r, 0.36) * (0.85 + 0.15 * fbm(x * 2.2 + 4.1, y * 2.2 + 9.7));
            out.l = 0.9 + 0.1 * gauss(r, 0.2);
            return;
        }
    }
}

let built: Uint8Array | undefined;

/**
 * The atlas as tightly packed RGBA8, row 0 at the top. Deterministic; the result is cached, so
 * callers must not modify it (copy first if needed).
 */
export function buildParticleAtlasRgba(): Uint8Array {
    if (built) return built;
    const data = new Uint8Array(PARTICLE_ATLAS_WIDTH * PARTICLE_ATLAS_HEIGHT * 4);
    const size = PARTICLE_ATLAS_CELL;
    const sample: Sample = { a: 0, l: 1 };
    for (const [shape, cell] of Object.entries(SHAPE_TO_CELL) as [ParticleShape, number][]) {
        const cellX = (cell % PARTICLE_ATLAS_COLS) * size;
        const cellY = Math.floor(cell / PARTICLE_ATLAS_COLS) * size;
        for (let py = 0; py < size; py++) {
            for (let px = 0; px < size; px++) {
                const x = ((px + 0.5) / size) * 2 - 1;
                const y = ((py + 0.5) / size) * 2 - 1;
                const r = Math.hypot(x, y);
                sampleShape(shape, x, y, r, sample);
                // Round mask: every sprite is gone before its cell's inscribed circle, never a box.
                const round = 1 - smoothstep(0.8, 0.97, r);
                // Pixels 0–1 and 62–63 are transparent; coverage ramps in over the next 3 pixels.
                const border = Math.min(px, size - 1 - py, py, size - 1 - px);
                const window = clamp01((border - 1) / 3);
                const alpha = Math.round(clamp01(sample.a) * round * window * 255);
                const shade = Math.round(clamp01(sample.l) * 255);
                const offset = ((cellY + py) * PARTICLE_ATLAS_WIDTH + cellX + px) * 4;
                data[offset] = shade;
                data[offset + 1] = shade;
                data[offset + 2] = shade;
                data[offset + 3] = alpha;
            }
        }
    }
    built = data;
    return data;
}
