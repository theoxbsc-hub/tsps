/**
 * WebGL2 draw of vertex-pinned particles: instanced billboards (atlas cells) and instanced
 * octahedra, depth tested against the scene without writing depth. Alpha passes are sorted back
 * to front (ParticleInstancePacker), additive passes are not.
 *
 * World space is tiles with Y down; the camera's view matrix already carries the scene's Y-down /
 * 180° roll convention, so billboards are expanded in view space (+x right, +y up on screen) and
 * stay screen aligned whatever the camera orientation.
 */
import PicoGL, { App as PicoApp, DrawCall, Program, Texture, VertexArray, VertexBuffer } from "picogl";

import { buildParticleAtlasRgba, PARTICLE_ATLAS_COLS, PARTICLE_ATLAS_HEIGHT, PARTICLE_ATLAS_ROWS, PARTICLE_ATLAS_WIDTH } from "./ParticleAtlas";
import {
    PARTICLE_OCTA_INDICES,
    PARTICLE_OCTA_VERTICES,
    PARTICLE_QUAD_CORNERS,
    PARTICLE_QUAD_INDICES,
    ParticleInstancePacker,
} from "./ParticleInstancePacker";
import { PARTICLE_BLEND_ALPHA, PARTICLE_INSTANCE_STRIDE, PARTICLE_RENDER_BILLBOARD, ParticleSystem } from "./ParticleSystem";

const INSTANCE_ATTRIBUTES = `
layout(location=1) in vec4 a_posSize;   // world xyz (tiles), radius (tiles)
layout(location=2) in vec4 a_color;
layout(location=3) in vec2 a_cellRot;   // atlas cell, rotation (radians)
`;

const BILLBOARD_VERT = `#version 300 es
precision highp float;
uniform mat4 u_viewMatrix;
uniform mat4 u_projectionMatrix;
layout(location=0) in vec2 a_corner;
${INSTANCE_ATTRIBUTES}
out vec2 v_uv;
out vec4 v_color;
void main() {
    float c = cos(a_cellRot.y);
    float s = sin(a_cellRot.y);
    vec2 corner = vec2(a_corner.x * c - a_corner.y * s, a_corner.x * s + a_corner.y * c);
    vec4 viewPos = u_viewMatrix * vec4(a_posSize.xyz, 1.0);
    viewPos.xy += corner * a_posSize.w;
    gl_Position = u_projectionMatrix * viewPos;
    float cell = a_cellRot.x;
    float col = mod(cell, ${PARTICLE_ATLAS_COLS}.0);
    float row = floor(cell / ${PARTICLE_ATLAS_COLS}.0);
    vec2 local = vec2(a_corner.x * 0.5 + 0.5, 0.5 - a_corner.y * 0.5);
    v_uv = (vec2(col, row) + local) / vec2(${PARTICLE_ATLAS_COLS}.0, ${PARTICLE_ATLAS_ROWS}.0);
    v_color = a_color;
}
`;

const BILLBOARD_FRAG = `#version 300 es
precision mediump float;
uniform sampler2D u_atlas;
in vec2 v_uv;
in vec4 v_color;
out vec4 fragColor;
void main() {
    vec4 texel = texture(u_atlas, v_uv);
    float a = texel.a * v_color.a;
    if (a <= 0.002) discard;
    fragColor = vec4(texel.rgb * v_color.rgb, a);
}
`;

const MODEL_VERT = `#version 300 es
precision highp float;
uniform mat4 u_viewMatrix;
uniform mat4 u_projectionMatrix;
layout(location=0) in vec3 a_vertex;
${INSTANCE_ATTRIBUTES}
out vec3 v_world;
out vec4 v_color;
void main() {
    float c = cos(a_cellRot.y);
    float s = sin(a_cellRot.y);
    vec3 p = vec3(a_vertex.x * c + a_vertex.z * s, a_vertex.y, -a_vertex.x * s + a_vertex.z * c);
    vec3 world = a_posSize.xyz + p * a_posSize.w;
    v_world = world;
    v_color = a_color;
    gl_Position = u_projectionMatrix * (u_viewMatrix * vec4(world, 1.0));
}
`;

const MODEL_FRAG = `#version 300 es
precision mediump float;
in vec3 v_world;
in vec4 v_color;
out vec4 fragColor;
void main() {
    // Flat face normal; light from above (world -Y is up) and slightly to the side. A face too
    // small on screen has no derivative, so it falls back to facing up rather than a NaN normal.
    vec3 raw = cross(dFdx(v_world), dFdy(v_world));
    float len = length(raw);
    vec3 n = len > 1e-6 ? raw / len : vec3(0.0, -1.0, 0.0);
    vec3 l = normalize(vec3(-0.4, -1.0, -0.3));
    float shade = 0.45 + 0.55 * abs(dot(n, l));
    fragColor = vec4(v_color.rgb * shade, v_color.a);
}
`;

export class WebGLParticleRenderer {
    readonly system: ParticleSystem;
    private readonly packer: ParticleInstancePacker;
    private billboardProgram?: Program;
    private modelProgram?: Program;
    private atlas?: Texture;
    private quadCorners?: VertexBuffer;
    private quadIndices?: VertexBuffer;
    private octaVertices?: VertexBuffer;
    private octaIndices?: VertexBuffer;
    private instanceBuffer?: VertexBuffer;
    private billboardArray?: VertexArray;
    private modelArray?: VertexArray;
    private billboardDraw?: DrawCall;
    private modelDraw?: DrawCall;

    constructor(private readonly app: PicoApp, system?: ParticleSystem) {
        this.system = system ?? new ParticleSystem();
        this.packer = new ParticleInstancePacker(this.system.capacity);
    }

    /** Draws the live particles. Restores blend func (SRC_ALPHA, ONE_MINUS_SRC_ALPHA) and depthMask(true). */
    draw(viewMatrix: Float32Array, projectionMatrix: Float32Array): void {
        if (this.system.count === 0) return;
        if (this.packer.pack(this.system, viewMatrix) === 0) return;
        this.ensureResources();
        const app = this.app;
        const gl = (app as unknown as { gl: WebGL2RenderingContext }).gl;
        const cullWasOn = gl.isEnabled(gl.CULL_FACE);
        app.enable(PicoGL.BLEND).enable(PicoGL.DEPTH_TEST).disable(PicoGL.CULL_FACE).depthMask(false);
        const S = PARTICLE_INSTANCE_STRIDE;
        for (const pass of this.packer.passes) {
            if (pass.count === 0) continue;
            const billboard = pass.renderMode === PARTICLE_RENDER_BILLBOARD;
            const drawCall = billboard ? this.billboardDraw! : this.modelDraw!;
            // Colour blends normally; destination alpha is kept (ZERO, ONE) so stacked smoke never
            // lowers the scene's alpha of 1.0 and gets blown out by a premultiplied compositor.
            if (pass.blendMode === PARTICLE_BLEND_ALPHA) {
                app.blendFuncSeparate(PicoGL.SRC_ALPHA, PicoGL.ONE_MINUS_SRC_ALPHA, PicoGL.ZERO, PicoGL.ONE);
            } else {
                app.blendFuncSeparate(PicoGL.SRC_ALPHA, PicoGL.ONE, PicoGL.ZERO, PicoGL.ONE);
            }
            this.instanceBuffer!.data(this.packer.data.subarray(pass.first * S, (pass.first + pass.count) * S));
            drawCall
                .uniform("u_viewMatrix", viewMatrix)
                .uniform("u_projectionMatrix", projectionMatrix)
                .drawRanges([0, billboard ? PARTICLE_QUAD_INDICES.length : PARTICLE_OCTA_INDICES.length, pass.count]);
            drawCall.draw();
        }
        app.blendFunc(PicoGL.SRC_ALPHA, PicoGL.ONE_MINUS_SRC_ALPHA).depthMask(true);
        if (cullWasOn) app.enable(PicoGL.CULL_FACE);
    }

    dispose(): void {
        this.billboardArray?.delete();
        this.modelArray?.delete();
        this.instanceBuffer?.delete();
        this.quadCorners?.delete();
        this.quadIndices?.delete();
        this.octaVertices?.delete();
        this.octaIndices?.delete();
        this.atlas?.delete();
        this.billboardProgram?.delete();
        this.modelProgram?.delete();
        this.billboardArray = this.modelArray = undefined;
        this.instanceBuffer = this.quadCorners = this.quadIndices = this.octaVertices = this.octaIndices = undefined;
        this.atlas = undefined;
        this.billboardProgram = this.modelProgram = undefined;
        this.billboardDraw = this.modelDraw = undefined;
        this.system.clear();
    }

    private ensureResources(): void {
        if (this.billboardDraw && this.modelDraw) return;
        const app = this.app;
        this.billboardProgram = app.createProgram(BILLBOARD_VERT, BILLBOARD_FRAG);
        this.modelProgram = app.createProgram(MODEL_VERT, MODEL_FRAG);
        this.atlas = app.createTexture2D(buildParticleAtlasRgba(), PARTICLE_ATLAS_WIDTH, PARTICLE_ATLAS_HEIGHT, {
            internalFormat: PicoGL.RGBA8,
            minFilter: PicoGL.LINEAR,
            magFilter: PicoGL.LINEAR,
            wrapS: PicoGL.CLAMP_TO_EDGE,
            wrapT: PicoGL.CLAMP_TO_EDGE,
            flipY: false,
            premultiplyAlpha: false,
        } as any);
        this.quadCorners = app.createVertexBuffer(PicoGL.FLOAT, 2, PARTICLE_QUAD_CORNERS);
        this.quadIndices = app.createIndexBuffer(PicoGL.UNSIGNED_SHORT, 3, PARTICLE_QUAD_INDICES);
        this.octaVertices = app.createVertexBuffer(PicoGL.FLOAT, 3, PARTICLE_OCTA_VERTICES);
        this.octaIndices = app.createIndexBuffer(PicoGL.UNSIGNED_SHORT, 3, PARTICLE_OCTA_INDICES);
        this.instanceBuffer = app.createInterleavedBuffer(PARTICLE_INSTANCE_STRIDE * 4, this.packer.data.byteLength, PicoGL.DYNAMIC_DRAW);
        const withInstances = (array: VertexArray): VertexArray => {
            const stride = PARTICLE_INSTANCE_STRIDE * 4;
            return array
                .instanceAttributeBuffer(1, this.instanceBuffer!, { type: PicoGL.FLOAT, size: 4, stride, offset: 0 } as any)
                .instanceAttributeBuffer(2, this.instanceBuffer!, { type: PicoGL.FLOAT, size: 4, stride, offset: 16 } as any)
                .instanceAttributeBuffer(3, this.instanceBuffer!, { type: PicoGL.FLOAT, size: 2, stride, offset: 32 } as any);
        };
        this.billboardArray = withInstances(app.createVertexArray().vertexAttributeBuffer(0, this.quadCorners)).indexBuffer(this.quadIndices);
        this.modelArray = withInstances(app.createVertexArray().vertexAttributeBuffer(0, this.octaVertices)).indexBuffer(this.octaIndices);
        this.billboardDraw = app
            .createDrawCall(this.billboardProgram, this.billboardArray)
            .texture("u_atlas", this.atlas)
            .primitive(PicoGL.TRIANGLES);
        this.modelDraw = app.createDrawCall(this.modelProgram, this.modelArray).primitive(PicoGL.TRIANGLES);
    }
}
