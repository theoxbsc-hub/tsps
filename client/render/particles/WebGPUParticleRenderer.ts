/**
 * WebGPU draw of vertex-pinned particles: the WebGL renderer's visuals (WebGLParticleRenderer) in
 * the world pass. Instanced billboards (atlas cells) and octahedra, depth tested against the
 * scene without writing depth; alpha passes sorted back to front, additive passes unsorted.
 *
 * Group 0 is the scene's own bind group (view and projection matrices), group 1 the atlas. One
 * instance buffer holds every pass; each pass binds it at its own byte offset.
 */
import { GPU_BUFFER_USAGE, GPU_SHADER_STAGE, GPU_TEXTURE_USAGE, SCENE_DEPTH_FORMAT } from "../webgpu/bindings";
import { createScenePipeline, withSampleCount, type ScenePipeline } from "../webgpu/multisample";
import type { WorldResources } from "../webgpu/WorldResources";
import { buildParticleAtlasRgba, PARTICLE_ATLAS_COLS, PARTICLE_ATLAS_HEIGHT, PARTICLE_ATLAS_ROWS, PARTICLE_ATLAS_WIDTH } from "./ParticleAtlas";
import {
    PARTICLE_OCTA_INDICES,
    PARTICLE_OCTA_VERTICES,
    PARTICLE_QUAD_CORNERS,
    PARTICLE_QUAD_INDICES,
    ParticleInstancePacker,
} from "./ParticleInstancePacker";
import { PARTICLE_BLEND_ALPHA, PARTICLE_INSTANCE_STRIDE, PARTICLE_RENDER_BILLBOARD, ParticleSystem } from "./ParticleSystem";

const INSTANCE_BYTES = PARTICLE_INSTANCE_STRIDE * 4;

const PARTICLE_WGSL = `
struct SceneMatrices {
    u_viewProjMatrix: mat4x4<f32>,
    u_viewMatrix: mat4x4<f32>,
    u_projectionMatrix: mat4x4<f32>,
};

@group(0) @binding(0) var<uniform> scene: SceneMatrices;
@group(1) @binding(0) var u_atlas: texture_2d<f32>;
@group(1) @binding(1) var u_sampler: sampler;

// gl-matrix clip coords are GL-style (z in [-w, w]); WebGPU wants [0, w].
fn toClip(viewPos: vec4<f32>) -> vec4<f32> {
    let clip = scene.u_projectionMatrix * viewPos;
    return vec4<f32>(clip.x, clip.y, (clip.z + clip.w) * 0.5, clip.w);
}

struct BillboardOut {
    @builtin(position) position: vec4<f32>,
    @location(0) v_uv: vec2<f32>,
    @location(1) v_color: vec4<f32>,
};

@vertex
fn vs_billboard(
    @location(0) a_corner: vec2<f32>,
    @location(1) a_posSize: vec4<f32>,
    @location(2) a_color: vec4<f32>,
    @location(3) a_cellRot: vec2<f32>,
) -> BillboardOut {
    var out: BillboardOut;
    let c = cos(a_cellRot.y);
    let s = sin(a_cellRot.y);
    let corner = vec2<f32>(a_corner.x * c - a_corner.y * s, a_corner.x * s + a_corner.y * c);
    var viewPos = scene.u_viewMatrix * vec4<f32>(a_posSize.xyz, 1.0);
    viewPos = vec4<f32>(viewPos.xy + corner * a_posSize.w, viewPos.z, viewPos.w);
    out.position = toClip(viewPos);
    let cols = ${PARTICLE_ATLAS_COLS}.0;
    let row = floor(a_cellRot.x / cols);
    let col = a_cellRot.x - row * cols;
    let local = vec2<f32>(a_corner.x * 0.5 + 0.5, 0.5 - a_corner.y * 0.5);
    out.v_uv = (vec2<f32>(col, row) + local) / vec2<f32>(cols, ${PARTICLE_ATLAS_ROWS}.0);
    out.v_color = a_color;
    return out;
}

fn billboardColor(in: BillboardOut) -> vec4<f32> {
    let texel = textureSample(u_atlas, u_sampler, in.v_uv);
    let a = texel.a * in.v_color.a;
    if (a <= 0.002) {
        discard;
    }
    return vec4<f32>(texel.rgb * in.v_color.rgb, a);
}

/** Particle colours are sRGB; a float (HDR) scene target holds linear light, tone mapped later. */
fn toLinear(c: vec4<f32>) -> vec4<f32> {
    return vec4<f32>(pow(max(c.rgb, vec3<f32>(0.0)), vec3<f32>(2.2)), c.a);
}

@fragment
fn fs_billboard(in: BillboardOut) -> @location(0) vec4<f32> {
    return billboardColor(in);
}

@fragment
fn fs_billboard_hdr(in: BillboardOut) -> @location(0) vec4<f32> {
    return toLinear(billboardColor(in));
}

struct ModelOut {
    @builtin(position) position: vec4<f32>,
    @location(0) v_world: vec3<f32>,
    @location(1) v_color: vec4<f32>,
};

@vertex
fn vs_model(
    @location(0) a_vertex: vec3<f32>,
    @location(1) a_posSize: vec4<f32>,
    @location(2) a_color: vec4<f32>,
    @location(3) a_cellRot: vec2<f32>,
) -> ModelOut {
    var out: ModelOut;
    let c = cos(a_cellRot.y);
    let s = sin(a_cellRot.y);
    let p = vec3<f32>(a_vertex.x * c + a_vertex.z * s, a_vertex.y, -a_vertex.x * s + a_vertex.z * c);
    let world = a_posSize.xyz + p * a_posSize.w;
    out.v_world = world;
    out.v_color = a_color;
    out.position = toClip(scene.u_viewMatrix * vec4<f32>(world, 1.0));
    return out;
}

fn modelColor(in: ModelOut) -> vec4<f32> {
    // Flat face normal; light from above (world -Y is up) and slightly to the side. A face too
    // small on screen has no derivative, so it falls back to facing up rather than a NaN normal.
    let raw = cross(dpdx(in.v_world), dpdy(in.v_world));
    let len = length(raw);
    let n = select(vec3<f32>(0.0, -1.0, 0.0), raw / max(len, 1e-6), len > 1e-6);
    let l = normalize(vec3<f32>(-0.4, -1.0, -0.3));
    let shade = 0.45 + 0.55 * abs(dot(n, l));
    return vec4<f32>(in.v_color.rgb * shade, in.v_color.a);
}

@fragment
fn fs_model(in: ModelOut) -> @location(0) vec4<f32> {
    return modelColor(in);
}

@fragment
fn fs_model_hdr(in: ModelOut) -> @location(0) vec4<f32> {
    return toLinear(modelColor(in));
}
`;

/** Pipelines per [billboard alpha, billboard additive, model alpha, model additive]. */
type PipelineSet = [ScenePipeline, ScenePipeline, ScenePipeline, ScenePipeline];

export class WebGPUParticleRenderer {
    readonly system: ParticleSystem;
    private readonly packer: ParticleInstancePacker;
    private pipelines?: PipelineSet;
    /** Twins for the scene extension's HDR target, built for `pipelinesExtFormat` when first needed. */
    private pipelinesExt?: PipelineSet;
    private pipelinesExtFormat?: GPUTextureFormat;
    private buildPipelines?: (format: GPUTextureFormat, suffix: string) => PipelineSet;
    private atlasBindGroup?: GPUBindGroup;
    private atlas?: GPUTexture;
    private instanceBuffer?: GPUBuffer;
    private quadCorners?: GPUBuffer;
    private quadIndices?: GPUBuffer;
    private octaVertices?: GPUBuffer;
    private octaIndices?: GPUBuffer;

    constructor(
        private readonly device: GPUDevice,
        private readonly format: GPUTextureFormat,
        private readonly world: WorldResources,
        system?: ParticleSystem,
    ) {
        this.system = system ?? new ParticleSystem();
        this.packer = new ParticleInstancePacker(this.system.capacity);
    }

    /** Draws the live particles into the world pass, after the actors' alpha pass. */
    draw(pass: GPURenderPassEncoder, viewMatrix: ArrayLike<number>): void {
        if (this.system.count === 0) return;
        const total = this.packer.pack(this.system, viewMatrix);
        if (total === 0) return;
        this.ensureResources();
        const world = this.world;
        const device = this.device;
        device.queue.writeBuffer(this.instanceBuffer!, 0, this.packer.data.buffer, this.packer.data.byteOffset, total * INSTANCE_BYTES);
        // The exact test WebGPURenderer uses to bind the extension's scene target, so the
        // pipeline's colour format always matches the target this pass draws into.
        const extFormat = world.extension?.sceneColorFormat;
        const useExt = !!(world.extensionActive && extFormat && world.extension?.afterScene);
        if (useExt && this.pipelinesExtFormat !== extFormat) {
            this.pipelinesExt = this.buildPipelines!(extFormat!, "-ext");
            this.pipelinesExtFormat = extFormat;
        }
        const set = useExt ? this.pipelinesExt! : this.pipelines!;
        const sampleCount = world.sampleCount ?? 1;
        pass.setBindGroup(0, world.sceneBindGroup);
        pass.setBindGroup(1, this.atlasBindGroup!);
        for (const p of this.packer.passes) {
            if (p.count === 0) continue;
            const billboard = p.renderMode === PARTICLE_RENDER_BILLBOARD;
            const alpha = p.blendMode === PARTICLE_BLEND_ALPHA;
            pass.setPipeline(withSampleCount(set[(billboard ? 0 : 2) + (alpha ? 0 : 1)], sampleCount));
            pass.setVertexBuffer(0, billboard ? this.quadCorners! : this.octaVertices!);
            pass.setVertexBuffer(1, this.instanceBuffer!, p.first * INSTANCE_BYTES, p.count * INSTANCE_BYTES);
            pass.setIndexBuffer(billboard ? this.quadIndices! : this.octaIndices!, "uint16");
            pass.drawIndexed(billboard ? PARTICLE_QUAD_INDICES.length : PARTICLE_OCTA_INDICES.length, p.count);
        }
    }

    dispose(): void {
        this.instanceBuffer?.destroy();
        this.quadCorners?.destroy();
        this.quadIndices?.destroy();
        this.octaVertices?.destroy();
        this.octaIndices?.destroy();
        this.atlas?.destroy();
        this.instanceBuffer = this.quadCorners = this.quadIndices = this.octaVertices = this.octaIndices = undefined;
        this.atlas = undefined;
        this.atlasBindGroup = undefined;
        this.pipelines = this.pipelinesExt = undefined;
        this.pipelinesExtFormat = undefined;
        this.buildPipelines = undefined;
        this.system.clear();
    }

    private ensureResources(): void {
        if (this.pipelines) return;
        const device = this.device;
        const staticBuffer = (data: Float32Array | Uint16Array, usage: number, label: string): GPUBuffer => {
            const buffer = device.createBuffer({ label, size: Math.ceil(data.byteLength / 4) * 4, usage: usage | GPU_BUFFER_USAGE.COPY_DST });
            device.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, data.byteLength);
            return buffer;
        };
        this.quadCorners = staticBuffer(PARTICLE_QUAD_CORNERS, GPU_BUFFER_USAGE.VERTEX, "particle-quad-corners");
        this.quadIndices = staticBuffer(PARTICLE_QUAD_INDICES, GPU_BUFFER_USAGE.INDEX, "particle-quad-indices");
        this.octaVertices = staticBuffer(PARTICLE_OCTA_VERTICES, GPU_BUFFER_USAGE.VERTEX, "particle-octa-vertices");
        this.octaIndices = staticBuffer(PARTICLE_OCTA_INDICES, GPU_BUFFER_USAGE.INDEX, "particle-octa-indices");
        this.instanceBuffer = device.createBuffer({
            label: "particle-instances",
            size: this.packer.data.byteLength,
            usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
        });

        this.atlas = device.createTexture({
            label: "particle-atlas",
            size: [PARTICLE_ATLAS_WIDTH, PARTICLE_ATLAS_HEIGHT],
            format: "rgba8unorm",
            usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
        });
        device.queue.writeTexture(
            { texture: this.atlas },
            buildParticleAtlasRgba(),
            { bytesPerRow: PARTICLE_ATLAS_WIDTH * 4 },
            [PARTICLE_ATLAS_WIDTH, PARTICLE_ATLAS_HEIGHT],
        );
        const sampler = device.createSampler({
            magFilter: "linear",
            minFilter: "linear",
            addressModeU: "clamp-to-edge",
            addressModeV: "clamp-to-edge",
        });
        const atlasLayout = device.createBindGroupLayout({
            label: "particle atlas layout",
            entries: [
                { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float" } },
                { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
            ],
        });
        this.atlasBindGroup = device.createBindGroup({
            label: "particle atlas",
            layout: atlasLayout,
            entries: [
                { binding: 0, resource: this.atlas.createView() },
                { binding: 1, resource: sampler },
            ],
        });

        const module = device.createShaderModule({ code: PARTICLE_WGSL, label: "particles" });
        // The scene bind group's exact layout: WebGPU requires layout identity with the bound group.
        const layout = device.createPipelineLayout({ bindGroupLayouts: [this.world.sceneUniformsLayout, atlasLayout] });
        const instances: GPUVertexBufferLayout = {
            arrayStride: INSTANCE_BYTES,
            stepMode: "instance",
            attributes: [
                { shaderLocation: 1, offset: 0, format: "float32x4" },
                { shaderLocation: 2, offset: 16, format: "float32x4" },
                { shaderLocation: 3, offset: 32, format: "float32x2" },
            ],
        };
        // Particles never write destination alpha: the canvas is "premultiplied", so lowering the
        // scene's alpha of 1.0 under stacked smoke makes rgb > alpha and the compositor blows the
        // colour out to pink/white. Keep dst.a as it is (src * 0 + dst * 1).
        const keepDstAlpha: GPUBlendComponent = { srcFactor: "zero", dstFactor: "one", operation: "add" };
        const alphaBlend: GPUBlendState = {
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: keepDstAlpha,
        };
        const additiveBlend: GPUBlendState = {
            color: { srcFactor: "src-alpha", dstFactor: "one", operation: "add" },
            alpha: keepDstAlpha,
        };
        const pipeline = (format: GPUTextureFormat, billboard: boolean, blend: GPUBlendState, label: string) => {
            // Float targets hold linear light; 8-bit ones take the sRGB colours as they are.
            const linear = format === "rgba16float" || format === "rgba32float";
            const fs = (billboard ? "fs_billboard" : "fs_model") + (linear ? "_hdr" : "");
            return createScenePipeline(device, {
                label,
                layout,
                vertex: {
                    module,
                    entryPoint: billboard ? "vs_billboard" : "vs_model",
                    buffers: [
                        billboard
                            ? { arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }] }
                            : { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] },
                        instances,
                    ],
                },
                fragment: { module, entryPoint: fs, targets: [{ format, blend }] },
                primitive: { topology: "triangle-list", cullMode: "none" },
                depthStencil: { format: SCENE_DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: "less-equal" },
            });
        };
        const set = (format: GPUTextureFormat, suffix: string): PipelineSet => [
            pipeline(format, true, alphaBlend, `particles-billboard-alpha${suffix}`),
            pipeline(format, true, additiveBlend, `particles-billboard-additive${suffix}`),
            pipeline(format, false, alphaBlend, `particles-model-alpha${suffix}`),
            pipeline(format, false, additiveBlend, `particles-model-additive${suffix}`),
        ];
        this.pipelines = set(this.format, "");
        this.buildPipelines = set;
    }
}
