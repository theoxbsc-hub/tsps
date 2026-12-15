/**
 * Particle Studio viewport: the item worn by the default player, drawn the way the game draws it,
 * with vertex picking on top.
 *
 * Two stacked canvases inside the host element:
 *   - a WebGL2 canvas (PicoGL) with an opaque ground at y = 0, the merged, lit and animated OSRS
 *     player model (palette-shaded Gouraud HSL, the game's render-layer depth bias), and the game's
 *     own WebGLParticleRenderer (same shaders, atlas, back-to-front packing and blend funcs);
 *   - a transparent 2D canvas for the editing chrome (wireframe, vertex squares, emitter targets,
 *     hover readout, marquee), projected with the very view-projection matrix WebGL uses.
 *
 * World space is the game's: tiles, X east, Z south, Y down (y = 0 ground, negative = up). The
 * player model is built exactly like PlayerModelLoader.buildStaticModelFromEquipment wears one
 * item: default body kits, ModelData.merge (with vertexMapsOut), body recolours, light(64, 850,
 * -30, -50, -30) and the same face render layers. A model point (x, y, z) of a player at fine
 * position (px, pz) turned by `rot` is the world point ((px + x cos + z sin) / 128, y / 128,
 * (pz - x sin + z cos) / 128), as ParticleEmitterSampler places it in game.
 *
 * Emitter bindings stay (modelId, local vertex index of that source model); merged vertices are
 * found through ModelData.merge's vertex maps, so saved profiles keep working unchanged.
 */
import { mat4 } from "gl-matrix";
import PicoGL, { App as PicoApp, DrawCall, Program, Texture, VertexArray, VertexBuffer } from "picogl";

import type { OsrsClient } from "../../game/OsrsClient";
import { WebGLParticleRenderer } from "../../render/particles/WebGLParticleRenderer";
import { ParticleSystem } from "../../render/particles/ParticleSystem";
import { deriveEquipSlotFromParams, EquipmentSlot } from "../../rs/config/player/Equipment";
import { PlayerAppearance } from "../../rs/config/player/PlayerAppearance";
import {
    PLAYER_BODY_RECOLOR_FROM_1,
    PLAYER_BODY_RECOLOR_FROM_2,
    PLAYER_BODY_RECOLOR_TO_1,
    PLAYER_BODY_RECOLOR_TO_2,
} from "../../rs/config/player/PlayerDesignColors";
import { Model } from "../../rs/model/Model";
import { ModelData } from "../../rs/model/ModelData";
import type { SeqFrame } from "../../rs/model/seq/SeqFrame";
import type { SkeletalSeq } from "../../rs/model/skeletal/SkeletalSeq";
import { HSL_RGB_MAP } from "../../rs/util/ColorUtil";
import type { ParticleProfile } from "./particleTypes";

export type StudioGender = "male" | "female";
export type StudioMotion = "idle" | "walk" | "run" | "circle";
export type StudioViewMode = "edit" | "ingame";

// ---- Scene ----------------------------------------------------------------------------------

/** One source model of the merged player: a worn model of the item (pickable) or the body kits. */
export interface ScenePiece {
    key: string;
    kind: "item" | "body";
    /** Cache model id; -1 for the body. */
    modelId: number;
    /** Vertices of the source model (local indices 0..vertexCount-1). */
    vertexCount: number;
    /** The piece's faces are merged faces faceStart .. faceStart + faceCount - 1. */
    faceStart: number;
    faceCount: number;
    /** Local vertex index -> merged vertex index (-1 = used by no face). Null for the body. */
    vertexMap: Int32Array | null;
}

export interface ParticleScene {
    itemId: number;
    itemName: string;
    gender: StudioGender;
    /** Body first (it is merged first, as in game), then the item's worn models. */
    pieces: ScenePiece[];
    /** The merged, lit player model in rest pose. */
    model: Model;
    /** Render layer (0..7) of each merged face, as PlayerModelLoader assigns them. */
    faceLayers: Uint8Array;
    /** 0xRRGGBB texture tint of each face (0xffffff for untextured faces). */
    faceTint: Uint32Array;
}

export type SceneResult =
    | { status: "ready"; scene: ParticleScene }
    | { status: "waiting" }
    | { status: "error"; message: string };

// Tables of PlayerModelLoader (not exported there), kept in step with it.
/** Composition slot of each body part kit (0 head, 1 jaw, 2 torso, 3 arms, 4 hands, 5 legs, 6 feet). */
const KIT_PART_TO_COMPOSITION_SLOT = [8, 11, 4, 6, 9, 7, 10];
const COMPOSITION_SLOT_TO_KIT_PART: Record<number, number> = { 4: 2, 6: 3, 7: 5, 8: 0, 9: 4, 10: 6, 11: 1 };
const EQUIP_SLOT_TO_COMPOSITION_SLOT = [0, 1, 2, 3, 4, 5, 7, 9, 10, 12, 13, 11];
const LEGS_RENDER_LAYER = 0;
const CAPE_COMPOSITION_SLOT = 1;
const LEG_KIT_TOP_PRIORITY = 2;

const equipmentRenderLayer = (slot: EquipmentSlot | undefined): number => {
    if (slot === EquipmentSlot.BODY || slot === EquipmentSlot.LEGS || slot === EquipmentSlot.BOOTS) return LEGS_RENDER_LAYER;
    if (slot === EquipmentSlot.AMULET) return 5;
    return 7;
};

const capeLayerByPriority = (priorities: ArrayLike<number>): Map<number, number> => {
    const distinct = [...new Set(Array.from(priorities))];
    const upper = distinct.filter((priority) => priority > LEG_KIT_TOP_PRIORITY).sort((a, b) => a - b);
    const firstUpperLayer = upper.length === 3 ? 4 : upper.length >= 3 ? 5 : upper.length === 2 ? 6 : 7;
    const upperLayers = new Map<number, number>();
    upper.forEach((priority, index) => upperLayers.set(
        priority,
        upper.length === 1 ? 7 : Math.round(firstUpperLayer + (index * (7 - firstUpperLayer)) / (upper.length - 1)),
    ));
    return new Map(distinct.map((priority) => [priority, priority <= LEG_KIT_TOP_PRIORITY ? LEGS_RENDER_LAYER : upperLayers.get(priority)!]));
};

/**
 * Builds the default player of `gender` wearing item `itemId`, the way PlayerModelLoader builds a
 * player wearing it. "waiting" means a model is still streaming in; call again shortly.
 */
export function buildParticleScene(client: OsrsClient, itemId: number, gender: StudioGender): SceneResult {
    if (!client.objTypeLoader || !client.modelLoader || !client.idkTypeLoader || !client.textureLoader) return { status: "waiting" };
    let obj;
    try {
        obj = client.objTypeLoader.load(itemId);
    } catch {
        obj = undefined;
    }
    if (!obj) return { status: "error", message: `Item ${itemId} is not in the cache.` };
    const name = obj.name && obj.name !== "null" ? obj.name : `Item ${itemId}`;
    const female = gender === "female";
    const ids = [...new Set(
        (female ? [obj.femaleModel, obj.femaleModel1, obj.femaleModel2] : [obj.maleModel, obj.maleModel1, obj.maleModel2])
            .filter((id) => typeof id === "number" && id >= 0),
    )];
    if (!ids.length) return { status: "error", message: `${name} has no ${gender} worn model, so it cannot carry particles.` };

    const appearance = female ? PlayerAppearance.defaultFemale(client.idkTypeLoader) : PlayerAppearance.defaultMale(client.idkTypeLoader);
    const kits = [...appearance.kits];
    if (kits.length < 7) kits.length = 7;
    const slot = deriveEquipSlotFromParams(obj);
    for (const compositionSlot of [obj.wearPos2, obj.wearPos3]) {
        const part = COMPOSITION_SLOT_TO_KIT_PART[compositionSlot ?? -1];
        if (part !== undefined) kits[part] = -1;
    }
    if (slot === EquipmentSlot.BODY) kits[2] = -1;
    if (slot === EquipmentSlot.LEGS) kits[5] = -1;
    if (slot === EquipmentSlot.GLOVES) kits[4] = -1;
    if (slot === EquipmentSlot.BOOTS) kits[6] = -1;

    const missesBefore = client.modelLoader.missCount ?? 0;
    const modelDatas: ModelData[] = [];
    const layers: (number | null)[] = [];
    const compositionSlots: number[] = [];
    let bodyModels = 0;
    let bodyVertices = 0;
    for (let part = 0; part <= 6; part++) {
        const kitId = kits[part] ?? -1;
        if (kitId < 0) continue;
        try {
            const kit = client.idkTypeLoader.load(kitId) as { modelIds?: number[]; recolorFrom?: number[]; recolorTo?: number[]; retextureFrom?: number[]; retextureTo?: number[] };
            for (const modelId of kit.modelIds ?? []) {
                const md = client.modelLoader.getModel(modelId);
                if (!md) continue;
                kit.recolorFrom?.forEach((from, r) => md.recolor(from, kit.recolorTo![r]));
                kit.retextureFrom?.forEach((from, r) => md.retexture(from, kit.retextureTo![r]));
                modelDatas.push(md);
                compositionSlots.push(KIT_PART_TO_COMPOSITION_SLOT[part]);
                layers.push(part === 2 ? null : part === 5 || part === 6 ? LEGS_RENDER_LAYER : 7);
                bodyModels++;
                bodyVertices += md.verticesCount;
            }
        } catch {
            /* a missing kit is left out, as in game */
        }
    }

    const compositionSlot = slot !== undefined ? EQUIP_SLOT_TO_COMPOSITION_SLOT[slot] ?? 12 : 12;
    const itemModels: Array<{ id: number; md: ModelData }> = [];
    for (const id of ids) {
        const md = client.modelLoader.getModel(id);
        if (!md) continue;
        if (obj.resizeX !== 128 || obj.resizeY !== 128 || obj.resizeZ !== 128) md.resize(obj.resizeX, obj.resizeY, obj.resizeZ);
        obj.recolorFrom?.forEach((from, r) => md.recolor(from, obj.recolorTo[r]));
        obj.retextureFrom?.forEach((from, r) => md.retexture(from, obj.retextureTo[r]));
        const ox = (female ? obj.womanwearXOff : obj.manwearXOff) | 0;
        const oy = (female ? obj.womanwearYOff : obj.manwearYOff) | 0;
        const oz = (female ? obj.womanwearZOff : obj.manwearZOff) | 0;
        if (ox !== 0 || oy !== 0 || oz !== 0) md.translate(ox, oy, oz);
        itemModels.push({ id, md });
        modelDatas.push(md);
        compositionSlots.push(compositionSlot);
        layers.push(equipmentRenderLayer(slot));
    }
    if ((client.modelLoader.missCount ?? 0) !== missesBefore) return { status: "waiting" };
    if (!itemModels.length) return { status: "error", message: `The worn models of ${name} could not be read.` };

    // Vertices are claimed by composition slot order; faces keep the order above.
    const vertexOrder = modelDatas
        .map((model, index) => ({ model, slot: compositionSlots[index] }))
        .sort((a, b) => a.slot - b.slot)
        .map(({ model }) => model);
    const vertexMaps = new Map<ModelData, Int32Array>();
    const merged = ModelData.merge(modelDatas, modelDatas.length, vertexOrder, vertexMaps);
    const colors = appearance.colors ?? [];
    for (let c = 0; c < 5; c++) {
        const index = (colors[c] ?? 0) | 0;
        const to1 = PLAYER_BODY_RECOLOR_TO_1[c] ?? [];
        if (index >= 0 && index < to1.length) merged.recolor(PLAYER_BODY_RECOLOR_FROM_1[c] & 0xffff, to1[index] & 0xffff);
        const to2 = PLAYER_BODY_RECOLOR_TO_2[c] ?? [];
        if (index >= 0 && index < to2.length) merged.recolor(PLAYER_BODY_RECOLOR_FROM_2[c] & 0xffff, to2[index] & 0xffff);
    }
    let model: Model;
    try {
        model = merged.light(client.textureLoader, 64, 850, -30, -50, -30);
    } catch (error) {
        return { status: "error", message: `${name} could not be lit: ${String((error as Error).message ?? error)}` };
    }

    // Face render layers, exactly as PlayerModelLoader.buildStaticModelInternal sets them.
    const faceLayers = new Uint8Array(merged.faceCount);
    if (model.faceRenderPriorities) faceLayers.set(model.faceRenderPriorities);
    const torsoRanges: Array<[number, number]> = [];
    {
        let offset = 0;
        modelDatas.forEach((md, index) => {
            if (layers[index] === null) torsoRanges.push([offset, offset + md.faceCount]);
            offset += md.faceCount;
        });
    }
    if (torsoRanges.length) {
        const distinct = new Set<number>();
        for (const [start, end] of torsoRanges) for (let f = start; f < end; f++) distinct.add(faceLayers[f]);
        const sorted = [...distinct].sort((a, b) => a - b);
        const last = sorted.length - 1;
        const remapped = new Map<number, number>();
        sorted.forEach((priority, index) => remapped.set(priority, index === last ? 3 : Math.min(index, 2)));
        for (const [start, end] of torsoRanges) for (let f = start; f < end; f++) faceLayers[f] = remapped.get(faceLayers[f]) ?? 0;
    }
    const pieces: ScenePiece[] = [];
    let faceOffset = 0;
    modelDatas.forEach((md, index) => {
        const end = faceOffset + md.faceCount;
        const layer = layers[index];
        const priorities = md.faceRenderPriorities;
        if (index >= bodyModels && compositionSlot === CAPE_COMPOSITION_SLOT && priorities) {
            const byPriority = capeLayerByPriority(priorities);
            for (let f = 0; f < priorities.length; f++) faceLayers[faceOffset + f] = byPriority.get(priorities[f])!;
        } else if (layer !== null) {
            faceLayers.fill(layer, faceOffset, end);
        }
        if (index >= bodyModels) {
            const { id } = itemModels[index - bodyModels];
            pieces.push({ key: `m${id}`, kind: "item", modelId: id, vertexCount: md.verticesCount, faceStart: faceOffset, faceCount: md.faceCount, vertexMap: vertexMaps.get(md) ?? null });
        }
        faceOffset = end;
    });
    if (bodyModels > 0) {
        let bodyFaces = 0;
        for (let index = 0; index < bodyModels; index++) bodyFaces += modelDatas[index].faceCount;
        pieces.unshift({ key: "body", kind: "body", modelId: -1, vertexCount: bodyVertices, faceStart: 0, faceCount: bodyFaces, vertexMap: null });
    }

    // Textured faces carry only a lightness; their colour comes from the texture's average.
    const faceTint = new Uint32Array(model.faceCount).fill(0xffffff);
    const textures = model.faceTextures;
    if (textures) {
        for (let f = 0; f < model.faceCount; f++) {
            const texture = textures[f];
            if (texture < 0) continue;
            let rgb = 0x8c8478;
            try {
                const average = HSL_RGB_MAP[client.textureLoader.getAverageHsl(texture) & 0xffff] ?? 0;
                if (average > 1) rgb = average;
            } catch {
                /* keep the neutral tint */
            }
            faceTint[f] = rgb;
        }
    }

    return { status: "ready", scene: { itemId, itemName: name, gender, pieces, model, faceLayers, faceTint } };
}

// ---- Animation ------------------------------------------------------------------------------

/** An animation ready to pose a scene: old frame animations or a skeletal one. */
export interface SceneAnimation {
    seqId: number;
    frameCount: number;
    /** Milliseconds each frame is shown. */
    durations: number[];
    frames?: SeqFrame[];
    skeletal?: SkeletalSeq;
    op14: boolean;
}

export type AnimationResult =
    | { status: "ready"; animation: SceneAnimation }
    | { status: "waiting" }
    | { status: "error"; message: string };

/** One client cycle: OSRS advances animation frames in whole 20 ms steps. */
const CLIENT_TICK_MS = 20;

/** Reads sequence `seqId` from the client cache. "waiting" means its frames are still streaming in. */
export function loadSceneAnimation(client: OsrsClient, seqId: number): AnimationResult {
    if (!Number.isInteger(seqId) || seqId < 0) return { status: "error", message: "Give an animation id." };
    if (!client.seqTypeLoader || !client.seqFrameLoader) return { status: "waiting" };
    try {
        const seq = client.seqTypeLoader.load(seqId);
        if (!seq) return { status: "error", message: `Animation ${seqId} is not in the cache.` };
        if (seq.isSkeletalSeq?.()) {
            const skeletal = client.skeletalSeqLoader?.load(seq.skeletalId);
            if (!skeletal) return { status: "waiting" };
            const frameCount = Math.max(1, seq.getSkeletalDuration() | 0);
            return { status: "ready", animation: { seqId, frameCount, durations: new Array(frameCount).fill(CLIENT_TICK_MS), skeletal, op14: !!seq.op14 } };
        }
        const frameIds = seq.frameIds ?? [];
        if (!frameIds.length) return { status: "error", message: `Animation ${seqId} has no frames.` };
        const frames: SeqFrame[] = [];
        const durations: number[] = [];
        for (let index = 0; index < frameIds.length; index++) {
            const frame = client.seqFrameLoader.load(frameIds[index]);
            if (!frame) return { status: "waiting" };
            frames.push(frame);
            durations.push(Math.max(1, seq.frameLengths?.[index] ?? 1) * CLIENT_TICK_MS);
        }
        return { status: "ready", animation: { seqId, frameCount: frames.length, durations, frames, op14: !!seq.op14 } };
    } catch {
        // A frame group that is still downloading throws; it is there on a later try.
        return { status: "waiting" };
    }
}

// ---- Viewport -------------------------------------------------------------------------------

export interface ViewportOptions {
    showParticles: boolean;
    showWireframe: boolean;
    showBody: boolean;
    showGrid: boolean;
    symmetryX: boolean;
}

export interface VertexRef {
    modelId: number;
    index: number;
}

export interface ViewportCallbacks {
    /** The user clicked or box-selected vertices of the item. */
    onEdit(op: "add" | "remove", vertices: VertexRef[]): void;
}

const TILE = 128;
const ACCENT = "#ff8c1a";
const REMOVE = "#ff4d4d";
const BACKGROUND: [number, number, number] = [0x1c / 255, 0x20 / 255, 0x26 / 255];
/** Close-up editing lens. */
const EDIT_FOV = (30 * Math.PI) / 180;
/** The game's perspective at its 512 x 334 reference viewport (Camera.ts: 2 atan(h / 2 zoom), zoom 256). */
const INGAME_FOV = 2 * Math.atan(334 / 512);
const NEAR = 0.05;
const FAR = 400;
const PICK_RADIUS = 12;
const CLICK_SLOP = 4;
/** How far from (-x, y, z) a vertex may sit and still count as the mirror, in model units. */
const MIRROR_TOLERANCE = 5;
const GROUND_RADIUS = 48;
/** Tiles per second: a walk is one tile per 0.6 s game tick, a run is two. */
const MOTION_SPEED: Record<StudioMotion, number> = { idle: 0, walk: 1.667, run: 3.333, circle: 3.333 };
const CIRCLE_RADIUS = 1.8;

const GROUND_VERT = `#version 300 es
precision highp float;
uniform mat4 u_viewProj;
uniform vec2 u_center;
uniform float u_radius;
layout(location=0) in vec2 a_corner;
out vec2 v_world;
void main() {
    vec2 world = u_center + a_corner * u_radius;
    v_world = world;
    gl_Position = u_viewProj * vec4(world.x, 0.0, world.y, 1.0);
}
`;

const GROUND_FRAG = `#version 300 es
precision highp float;
uniform vec2 u_center;
uniform float u_grid;
uniform vec3 u_background;
in vec2 v_world;
out vec4 fragColor;
float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}
void main() {
    // The player stands on a tile centre, so tile borders sit on half tiles.
    vec2 g = v_world + 0.5;
    vec2 cell = floor(g);
    float stone = hash(cell) * 0.035 - 0.0175;
    vec3 ground = vec3(0.157, 0.169, 0.184) + stone;
    vec2 d = min(fract(g), 1.0 - fract(g));
    vec2 w = max(fwidth(g), vec2(1e-4));
    float line = 1.0 - min(min(d.x / w.x, d.y / w.y), 1.0);
    ground = mix(ground, vec3(0.255, 0.275, 0.3), line * 0.55 * u_grid);
    float dist = length(v_world - u_center);
    float fog = smoothstep(6.0, 24.0, dist);
    fragColor = vec4(mix(ground, u_background, fog), 1.0);
}
`;

// The player shader's colour path (player.vert/frag.glsl): HSL interpolated in screen space and read
// from the game's palette per pixel, and the render-layer depth bias of priority-depth.glsl.
const MODEL_VERT = `#version 300 es
precision highp float;
uniform mat4 u_viewMatrix;
uniform mat4 u_projectionMatrix;
layout(location=0) in vec3 a_pos;
layout(location=1) in float a_hsl;
layout(location=2) in vec4 a_tint;
layout(location=3) in float a_layer;
out vec2 v_hslScreen;
out vec4 v_tint;
const float PRIORITY_LAYER_EPSILON = 0.015;
const float TOP_PRIORITY_EXTRA_BIAS = 0.01;
void main() {
    vec4 viewPos = u_viewMatrix * vec4(a_pos, 1.0);
    vec4 layered = viewPos;
    float band = floor(a_layer + 0.5);
    if (band > 0.5) {
        float layer = band;
        if (band > 6.5) layer += TOP_PRIORITY_EXTRA_BIAS / PRIORITY_LAYER_EPSILON;
        layered.z += layer * PRIORITY_LAYER_EPSILON;
    }
    vec4 layeredClip = u_projectionMatrix * layered;
    gl_Position = u_projectionMatrix * viewPos;
    gl_Position.z = layeredClip.z * gl_Position.w / layeredClip.w;
    v_hslScreen = vec2(a_hsl, 1.0) * gl_Position.w;
    v_tint = a_tint;
}
`;

const MODEL_FRAG = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D u_palette;
in vec2 v_hslScreen;
in vec4 v_tint;
out vec4 fragColor;
void main() {
    int hsl = clamp(int(v_hslScreen.x / v_hslScreen.y + 0.02), 0, 65535);
    vec3 rgb = texelFetch(u_palette, ivec2(hsl & 255, hsl >> 8), 0).rgb;
    fragColor = vec4(rgb * v_tint.rgb, v_tint.a);
}
`;

type Drag = { mode: "orbit" | "pan" | "box-add" | "box-remove"; startX: number; startY: number; lastX: number; lastY: number; moved: boolean };

interface GlState {
    app: PicoApp;
    gl: WebGL2RenderingContext;
    particles: WebGLParticleRenderer;
    groundProgram: Program;
    groundCorners: VertexBuffer;
    groundArray: VertexArray;
    groundDraw: DrawCall;
    modelProgram: Program;
    palette: Texture;
    model?: {
        capacity: number;
        positions: VertexBuffer;
        hsl: VertexBuffer;
        tint: VertexBuffer;
        layer: VertexBuffer;
        array: VertexArray;
        draw: DrawCall;
    };
}

export class ParticleViewport {
    /** Called with the shown frame whenever it changes. */
    onFrame: ((frame: number) => void) | null = null;
    /** Called a few times a second with the number of live particles. */
    onParticleCount: ((count: number) => void) | null = null;

    private readonly glCanvas: HTMLCanvasElement;
    private readonly canvas: HTMLCanvasElement;
    private readonly context: CanvasRenderingContext2D;
    private readonly system = new ParticleSystem({ maxParticles: 6144 });
    private glState: GlState | null = null;
    private glError: string | null = null;
    private readonly resizeObserver: ResizeObserver;
    private raf = 0;
    private lastTime = 0;
    private disposed = false;
    private dpr = 1;
    private width = 1;
    private height = 1;

    private scene: ParticleScene | null = null;
    private animation: SceneAnimation | null = null;
    private readonly poseCache = new Map<number, Float32Array>();
    /** Rest-pose model-space positions of the merged vertices. */
    private rest: Float32Array = new Float32Array(0);
    /** The posed model-space positions shown this frame (a cached pose or `blendBuffer`). */
    private positions: Float32Array = new Float32Array(0);
    private blendBuffer = new Float32Array(0);
    /** World positions (tiles) of the merged vertices this frame. */
    private world = new Float32Array(0);
    private playing = true;
    private frame = 0;
    private frameClock = 0;
    private tickCarry = 0;
    private animSmooth = false;

    private options: ViewportOptions = { showParticles: true, showWireframe: true, showBody: true, showGrid: true, symmetryX: false };
    private viewMode: StudioViewMode = "edit";
    private isolated: string | null = null;
    /** Orbit camera; the target is relative to the player, in tiles. */
    private readonly camera = { yaw: -0.5, pitch: 0.2, distance: 4.7, x: 0, y: -0.8, z: 0, fov: EDIT_FOV };

    // The player on the ground: fine position in tiles and facing (radians; 0 faces -Z).
    private motion: StudioMotion = "idle";
    private playerX = 0;
    private playerZ = 0;
    private playerRot = 0;
    private circleAngle = 0;

    private readonly projectionMatrix = mat4.create();
    private readonly viewMatrix = mat4.create();
    private readonly viewProj = mat4.create();

    // Model draw lists: faces drawn, opaque ones first.
    private drawFaces = new Int32Array(0);
    private opaqueFaceCount = 0;
    private drawStale = true;
    private soup = new Float32Array(0);

    // Per merged vertex, the screen state of the last frame.
    private screenX = new Float32Array(0);
    private screenY = new Float32Array(0);
    private depth = new Float32Array(0);
    private facing = new Uint8Array(0);
    /** 1 = vertex of an item piece that can be picked right now. */
    private pickable = new Uint8Array(0);
    /** Merged vertex -> (piece, local) references of item pieces (CSR). */
    private refStart = new Int32Array(1);
    private refPiece = new Int16Array(0);
    private refLocal = new Int32Array(0);
    /** Item piece of each merged face, -1 for the body. */
    private pieceOfFace = new Int16Array(0);
    /** The item piece picking is limited to, or null for every item piece. */
    private activeKey: string | null = null;
    private itemEdges = new Int32Array(0);
    /** Two faces beside each item edge (-1 = none), to tell front edges from back ones. */
    private itemEdgeFaces = new Int32Array(0);
    private faceFront = new Uint8Array(0);

    private profiles: readonly ParticleProfile[] = [];
    private selectedProfileId: string | null = null;
    private selectedMask = new Uint8Array(0);
    private otherMask = new Uint8Array(0);
    private emitters: Array<{ profile: ParticleProfile; indices: Int32Array }> = [];
    private emitScratch = new Float32Array(3 * 256);
    private lastCountReport = 0;
    private lastCount = -1;

    private drag: Drag | null = null;
    private pointerX = -1;
    private pointerY = -1;
    private hover = -1;

    constructor(private readonly host: HTMLElement, private readonly callbacks: ViewportCallbacks) {
        this.glCanvas = document.createElement("canvas");
        this.glCanvas.className = "ps-canvas ps-canvas-gl";
        this.canvas = document.createElement("canvas");
        this.canvas.className = "ps-canvas ps-canvas-overlay";
        host.prepend(this.canvas);
        host.prepend(this.glCanvas);
        const context = this.canvas.getContext("2d");
        if (!context) throw new Error("This browser cannot draw the particle viewport");
        this.context = context;
        try {
            this.glState = this.createGl();
        } catch (error) {
            this.glError = `WebGL2 is not available, so the in-game preview cannot be drawn (${String((error as Error).message ?? error)}).`;
            console.warn("[particle-studio]", error);
        }
        const canvas = this.canvas;
        canvas.addEventListener("pointerdown", this.onPointerDown);
        canvas.addEventListener("pointermove", this.onPointerMove);
        canvas.addEventListener("pointerup", this.onPointerUp);
        canvas.addEventListener("pointercancel", this.onPointerUp);
        canvas.addEventListener("pointerleave", this.onPointerLeave);
        canvas.addEventListener("wheel", this.onWheel, { passive: false });
        canvas.addEventListener("contextmenu", this.onContextMenu);
        this.resizeObserver = new ResizeObserver(() => this.resize());
        this.resizeObserver.observe(host);
        this.resize();
        this.raf = requestAnimationFrame(this.tick);
    }

    dispose(): void {
        this.disposed = true;
        cancelAnimationFrame(this.raf);
        this.resizeObserver.disconnect();
        const canvas = this.canvas;
        canvas.removeEventListener("pointerdown", this.onPointerDown);
        canvas.removeEventListener("pointermove", this.onPointerMove);
        canvas.removeEventListener("pointerup", this.onPointerUp);
        canvas.removeEventListener("pointercancel", this.onPointerUp);
        canvas.removeEventListener("pointerleave", this.onPointerLeave);
        canvas.removeEventListener("wheel", this.onWheel);
        canvas.removeEventListener("contextmenu", this.onContextMenu);
        this.onFrame = null;
        this.onParticleCount = null;
        const state = this.glState;
        this.glState = null;
        if (state) {
            try {
                state.particles.dispose();
                this.deleteModelBuffers(state);
                state.groundArray.delete();
                state.groundCorners.delete();
                state.groundProgram.delete();
                state.modelProgram.delete();
                state.palette.delete();
                state.gl.getExtension("WEBGL_lose_context")?.loseContext();
            } catch {
                /* the context may already be gone */
            }
        }
        this.system.clear();
        this.glCanvas.remove();
        this.canvas.remove();
    }

    private createGl(): GlState {
        const attributes = { antialias: true, alpha: false, depth: true, premultipliedAlpha: false, preserveDrawingBuffer: false };
        const probe = this.glCanvas.getContext("webgl2", attributes);
        if (!probe) throw new Error("no webgl2 context");
        const app = PicoGL.createApp(this.glCanvas, attributes);
        const gl = (app as unknown as { gl: WebGL2RenderingContext }).gl;
        const groundProgram = app.createProgram(GROUND_VERT, GROUND_FRAG);
        const groundCorners = app.createVertexBuffer(PicoGL.FLOAT, 2, new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]));
        const groundArray = app.createVertexArray().vertexAttributeBuffer(0, groundCorners);
        const groundDraw = app.createDrawCall(groundProgram, groundArray).primitive(PicoGL.TRIANGLES);
        const modelProgram = app.createProgram(MODEL_VERT, MODEL_FRAG);
        // The game's own HSL palette (ColorUtil.HSL_RGB_MAP), one texel per packed HSL value.
        const paletteBytes = new Uint8Array(256 * 256 * 4);
        for (let hsl = 0; hsl < 65536; hsl++) {
            const rgb = HSL_RGB_MAP[hsl] | 0;
            paletteBytes[hsl * 4] = (rgb >> 16) & 255;
            paletteBytes[hsl * 4 + 1] = (rgb >> 8) & 255;
            paletteBytes[hsl * 4 + 2] = rgb & 255;
            paletteBytes[hsl * 4 + 3] = 255;
        }
        const palette = app.createTexture2D(paletteBytes, 256, 256, {
            internalFormat: PicoGL.RGBA8,
            minFilter: PicoGL.NEAREST,
            magFilter: PicoGL.NEAREST,
            wrapS: PicoGL.CLAMP_TO_EDGE,
            wrapT: PicoGL.CLAMP_TO_EDGE,
            flipY: false,
            premultiplyAlpha: false,
        } as any);
        const particles = new WebGLParticleRenderer(app, this.system);
        return { app, gl, particles, groundProgram, groundCorners, groundArray, groundDraw, modelProgram, palette };
    }

    private deleteModelBuffers(state: GlState): void {
        const model = state.model;
        if (!model) return;
        model.array.delete();
        model.positions.delete();
        model.hsl.delete();
        model.tint.delete();
        model.layer.delete();
        state.model = undefined;
    }

    // ---- Scene, animation, motion and profiles --------------------------------------------------

    /** Shows `scene` (or nothing). The camera is reframed unless `keepCamera` is set. */
    setScene(scene: ParticleScene | null, keepCamera = false): void {
        this.scene = scene;
        this.poseCache.clear();
        this.system.clear();
        this.hover = -1;
        const vertexCount = scene?.model.verticesCount ?? 0;
        const faceCount = scene?.model.faceCount ?? 0;
        this.rest = new Float32Array(vertexCount * 3);
        this.blendBuffer = new Float32Array(vertexCount * 3);
        this.world = new Float32Array(vertexCount * 3);
        this.screenX = new Float32Array(vertexCount);
        this.screenY = new Float32Array(vertexCount);
        this.depth = new Float32Array(vertexCount);
        this.facing = new Uint8Array(vertexCount);
        this.pickable = new Uint8Array(vertexCount);
        this.pieceOfFace = new Int16Array(faceCount).fill(-1);
        this.faceFront = new Uint8Array(faceCount);
        this.itemEdges = new Int32Array(0);
        this.itemEdgeFaces = new Int32Array(0);
        this.refStart = new Int32Array(vertexCount + 1);
        this.refPiece = new Int16Array(0);
        this.refLocal = new Int32Array(0);
        if (scene) {
            const { model } = scene;
            for (let v = 0; v < vertexCount; v++) {
                this.rest[v * 3] = model.verticesX[v];
                this.rest[v * 3 + 1] = model.verticesY[v];
                this.rest[v * 3 + 2] = model.verticesZ[v];
            }
            scene.pieces.forEach((piece, index) => {
                if (piece.kind === "item") this.pieceOfFace.fill(index, piece.faceStart, piece.faceStart + piece.faceCount);
            });
            this.buildRefs(scene);
            this.buildEdges(scene);
        }
        this.positions = this.rest;
        this.drawStale = true;
        this.refreshPickable();
        this.rebuildEmitters();
        if (!keepCamera) this.resetCamera();
    }

    setAnimation(animation: SceneAnimation | null): void {
        this.animation = animation;
        this.poseCache.clear();
        this.frame = 0;
        this.frameClock = 0;
        this.tickCarry = 0;
        this.positions = this.poseOf(0);
        this.onFrame?.(0);
    }

    setPlaying(playing: boolean): void {
        this.playing = playing;
        if (!playing) {
            this.frameClock = 0;
            this.tickCarry = 0;
        }
    }

    /** Jumps to one frame of the animation (the scrubber). */
    setFrame(frame: number): void {
        const count = this.animation?.frameCount ?? 1;
        this.frame = Math.max(0, Math.min(count - 1, Math.floor(frame)));
        this.frameClock = 0;
        this.tickCarry = 0;
        this.onFrame?.(this.frame);
    }

    /** Off (default): frames step on whole 20 ms client cycles, as in game. On: frames blend. */
    setAnimSmooth(enabled: boolean): void {
        this.animSmooth = enabled;
    }

    /** How the player moves: stands, walks or runs forward, or runs a 1.8-tile circle. */
    setMotion(motion: StudioMotion): void {
        if (motion === this.motion) return;
        this.motion = motion;
        // Start every motion from the tile centre facing the same way, so nothing jumps under the camera.
        this.playerX = 0;
        this.playerZ = 0;
        this.playerRot = 0;
        this.circleAngle = Math.PI / 2;
        this.system.clear();
    }

    /** Edit (wireframe and picking) or In-Game 1:1 (the bare game view, from the in-game camera). */
    setViewMode(mode: StudioViewMode): void {
        if (mode === this.viewMode) return;
        this.viewMode = mode;
        this.drawStale = true;
        this.hover = -1;
        this.drag = null;
        if (mode === "ingame") this.setInGameCamera();
        this.updateCursor();
    }

    setOptions(options: ViewportOptions): void {
        const particlesOff = this.options.showParticles && !options.showParticles;
        if (options.showBody !== this.options.showBody) this.drawStale = true;
        this.options = options;
        if (particlesOff) this.system.clear();
    }

    /** Limits picking to one item piece (its key), or null for every piece. */
    setIsolated(pieceKey: string | null): void {
        this.isolated = pieceKey;
        this.refreshPickable();
        this.drawStale = true;
    }

    /** The profiles of the shown item, and which one clicks edit. */
    setProfiles(profiles: readonly ParticleProfile[], selectedProfileId: string | null): void {
        this.profiles = profiles;
        this.selectedProfileId = selectedProfileId;
        this.rebuildEmitters();
    }

    /** Frames the item from a three-quarter view: from behind for a cape, from the front otherwise. */
    resetCamera(): void {
        const camera = this.camera;
        camera.fov = EDIT_FOV;
        let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        let sumZ = 0, count = 0;
        for (let v = 0; v < this.pickable.length; v++) {
            if (!this.pickable[v]) continue;
            const x = this.rest[v * 3], y = this.rest[v * 3 + 1], z = this.rest[v * 3 + 2];
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
            if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
            sumZ += z;
            count++;
        }
        if (!count) {
            Object.assign(camera, { yaw: this.playerRot - 0.5, pitch: 0.2, distance: 4.7, x: 0, y: -0.8, z: 0 });
            return;
        }
        const radius = Math.max(64, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2) / TILE;
        const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
        const cos = Math.cos(this.playerRot), sin = Math.sin(this.playerRot);
        camera.x = (cx * cos + cz * sin) / TILE;
        camera.y = (minY + maxY) / 2 / TILE;
        camera.z = (-cx * sin + cz * cos) / TILE;
        camera.distance = (radius / Math.sin(camera.fov / 2)) * 1.08;
        camera.pitch = 0.2;
        camera.yaw = this.playerRot + (sumZ / count > 6 ? Math.PI - 0.55 : -0.55);
    }

    /** The classic OSRS three-quarter overhead camera, behind and to the side of the player. */
    setInGameCamera(): void {
        Object.assign(this.camera, { yaw: this.playerRot + Math.PI - 0.35, pitch: 0.62, distance: 8.5, x: 0, y: -0.6, z: 0, fov: INGAME_FOV });
    }

    private buildRefs(scene: ParticleScene): void {
        const count = scene.model.verticesCount;
        const start = this.refStart;
        scene.pieces.forEach((piece) => {
            if (piece.kind !== "item" || !piece.vertexMap) return;
            for (const v of piece.vertexMap) if (v >= 0 && v < count) start[v + 1]++;
        });
        for (let v = 0; v < count; v++) start[v + 1] += start[v];
        const fill = start.slice(0, count);
        this.refPiece = new Int16Array(start[count]);
        this.refLocal = new Int32Array(start[count]);
        scene.pieces.forEach((piece, index) => {
            if (piece.kind !== "item" || !piece.vertexMap) return;
            piece.vertexMap.forEach((v, local) => {
                if (v < 0 || v >= count) return;
                const at = fill[v]++;
                this.refPiece[at] = index;
                this.refLocal[at] = local;
            });
        });
    }

    private buildEdges(scene: ParticleScene): void {
        const { model } = scene;
        const index = new Map<number, number>();
        const edges: number[] = [];
        const edgeFaces: number[] = [];
        for (let f = 0; f < model.faceCount; f++) {
            if (this.pieceOfFace[f] < 0) continue;
            const corners = [model.indices1[f], model.indices2[f], model.indices3[f]];
            for (let side = 0; side < 3; side++) {
                const p = corners[side], q = corners[(side + 1) % 3];
                const low = Math.min(p, q), high = Math.max(p, q);
                const key = low * 65536 + high;
                const known = index.get(key);
                if (known === undefined) {
                    index.set(key, edges.length / 2);
                    edges.push(low, high);
                    edgeFaces.push(f, -1);
                } else if (edgeFaces[known * 2 + 1] < 0) {
                    edgeFaces[known * 2 + 1] = f;
                }
            }
        }
        this.itemEdges = Int32Array.from(edges);
        this.itemEdgeFaces = Int32Array.from(edgeFaces);
    }

    private isActivePiece(pieceIndex: number): boolean {
        const piece = this.scene?.pieces[pieceIndex];
        return !!piece && piece.kind === "item" && (!this.activeKey || piece.key === this.activeKey);
    }

    private refreshPickable(): void {
        const scene = this.scene;
        this.pickable.fill(0);
        this.activeKey = null;
        if (!scene) return;
        this.activeKey = scene.pieces.some((piece) => piece.kind === "item" && piece.key === this.isolated) ? this.isolated : null;
        scene.pieces.forEach((piece, index) => {
            if (!piece.vertexMap || !this.isActivePiece(index)) return;
            for (const v of piece.vertexMap) if (v >= 0) this.pickable[v] = 1;
        });
        if (this.hover >= 0 && !this.pickable[this.hover]) this.hover = -1;
    }

    /** Merged vertex of a (model id, local index) binding of any item piece, or -1. */
    private mergedVertex(modelId: number, local: number): number {
        const piece = this.scene?.pieces.find((entry) => entry.kind === "item" && entry.modelId === modelId);
        if (!piece?.vertexMap || !Number.isInteger(local) || local < 0 || local >= piece.vertexMap.length) return -1;
        return piece.vertexMap[local];
    }

    private rebuildEmitters(): void {
        const scene = this.scene;
        const count = scene?.model.verticesCount ?? 0;
        if (this.selectedMask.length !== count) {
            this.selectedMask = new Uint8Array(count);
            this.otherMask = new Uint8Array(count);
        } else {
            this.selectedMask.fill(0);
            this.otherMask.fill(0);
        }
        this.emitters = [];
        if (!scene) return;
        for (const profile of this.profiles) {
            const selected = profile.id === this.selectedProfileId;
            const seen = new Set<number>();
            for (const emitter of profile.emitters) {
                for (const local of emitter.vertexIndices) {
                    const v = this.mergedVertex(emitter.modelId, local);
                    if (v >= 0) seen.add(v);
                }
            }
            for (const v of seen) {
                if (selected) this.selectedMask[v] = 1;
                else if (profile.enabled) this.otherMask[v] = 1;
            }
            const worn = profile.gender === "both" || profile.gender === scene.gender;
            if (seen.size && profile.enabled && worn) this.emitters.push({ profile, indices: Int32Array.from(seen) });
        }
    }

    // ---- Posing (Model.copyAnimated + animate / animateSkeletal, as PlayerRenderer does) -----------

    private poseOf(frame: number): Float32Array {
        const scene = this.scene, animation = this.animation;
        if (!scene || !animation) return this.rest;
        const cached = this.poseCache.get(frame);
        if (cached) return cached;
        let posed = this.rest;
        try {
            let moved: Model | null = null;
            if (animation.frames) {
                const seqFrame = animation.frames[frame];
                if (seqFrame) {
                    moved = Model.copyAnimated(scene.model, true, true);
                    moved.animate(seqFrame, undefined, animation.op14);
                }
            } else if (animation.skeletal) {
                moved = Model.copyAnimated(scene.model, true, true);
                moved.animateSkeletal(animation.skeletal, frame);
            }
            if (moved) {
                posed = new Float32Array(this.rest.length);
                for (let v = 0; v < moved.verticesCount; v++) {
                    posed[v * 3] = moved.verticesX[v];
                    posed[v * 3 + 1] = moved.verticesY[v];
                    posed[v * 3 + 2] = moved.verticesZ[v];
                }
            }
        } catch (error) {
            console.warn("[particle-studio] frame could not be posed", error);
            posed = this.rest;
        }
        this.poseCache.set(frame, posed);
        return posed;
    }

    private advanceAnimation(dtMs: number): void {
        const animation = this.animation;
        if (!this.scene || !animation) {
            this.positions = this.rest;
            return;
        }
        const count = animation.frameCount;
        if (this.playing && count > 1) {
            // Crisp: the frame clock moves in whole client cycles, like the game's.
            let step = dtMs;
            if (!this.animSmooth) {
                this.tickCarry += dtMs;
                step = Math.floor(this.tickCarry / CLIENT_TICK_MS) * CLIENT_TICK_MS;
                this.tickCarry -= step;
            }
            this.frameClock += step;
            const before = this.frame;
            let guard = 0;
            while (this.frameClock >= (animation.durations[this.frame] ?? CLIENT_TICK_MS) && guard++ < 256) {
                this.frameClock -= animation.durations[this.frame] ?? CLIENT_TICK_MS;
                this.frame = (this.frame + 1) % count;
            }
            if (guard >= 256) this.frameClock = 0;
            if (this.frame !== before) this.onFrame?.(this.frame);
        }
        const from = this.poseOf(Math.min(this.frame, count - 1));
        if (!this.animSmooth || !this.playing || count < 2) {
            this.positions = from;
            return;
        }
        const to = this.poseOf((this.frame + 1) % count);
        const blend = Math.min(1, this.frameClock / (animation.durations[this.frame] ?? CLIENT_TICK_MS));
        const out = this.blendBuffer;
        for (let i = 0; i < out.length; i++) out[i] = from[i] + (to[i] - from[i]) * blend;
        this.positions = out;
    }

    private advanceMotion(dt: number): void {
        const speed = MOTION_SPEED[this.motion];
        if (speed <= 0) return;
        if (this.motion === "circle") {
            // Counter-clockwise seen from above; the player faces along the circle's tangent.
            this.circleAngle = (this.circleAngle + (speed / CIRCLE_RADIUS) * dt) % (Math.PI * 2);
            const angle = this.circleAngle;
            this.playerX = CIRCLE_RADIUS * Math.cos(angle);
            this.playerZ = CIRCLE_RADIUS * (Math.sin(angle) - 1);
            // Forward of facing `rot` is (-sin rot, -cos rot); the tangent is (-sin a, cos a).
            this.playerRot = Math.PI - angle;
            return;
        }
        this.playerX -= Math.sin(this.playerRot) * speed * dt;
        this.playerZ -= Math.cos(this.playerRot) * speed * dt;
    }

    /** Model space -> world tiles, as ParticleEmitterSampler.placeLocalPoints places a player. */
    private placeWorld(): void {
        const positions = this.positions, world = this.world;
        const cos = Math.cos(this.playerRot), sin = Math.sin(this.playerRot);
        const px = this.playerX * TILE, pz = this.playerZ * TILE;
        const count = Math.min(positions.length, world.length) / 3;
        for (let v = 0; v < count; v++) {
            const x = positions[v * 3], y = positions[v * 3 + 1], z = positions[v * 3 + 2];
            world[v * 3] = (px + x * cos + z * sin) / TILE;
            world[v * 3 + 1] = y / TILE;
            world[v * 3 + 2] = (pz - x * sin + z * cos) / TILE;
        }
    }

    // ---- Frame loop ---------------------------------------------------------------------------

    private readonly tick = (time: number): void => {
        if (this.disposed) return;
        this.raf = requestAnimationFrame(this.tick);
        const dtMs = this.lastTime ? Math.min(100, Math.max(0, time - this.lastTime)) : 16;
        this.lastTime = time;
        const dt = dtMs / 1000;
        this.advanceMotion(dt);
        this.advanceAnimation(dtMs);
        this.placeWorld();
        this.updateMatrices();
        this.simulate(dt);
        this.renderGl();
        this.drawOverlay();
        if (time - this.lastCountReport > 250) {
            this.lastCountReport = time;
            const count = this.options.showParticles ? this.system.count : 0;
            if (count !== this.lastCount) {
                this.lastCount = count;
                this.onParticleCount?.(count);
            }
        }
    };

    private simulate(dt: number): void {
        if (!this.options.showParticles || !this.scene) return;
        const system = this.system;
        system.step(dt);
        const world = this.world;
        for (const { profile, indices } of this.emitters) {
            const count = indices.length;
            if (this.emitScratch.length < count * 3) this.emitScratch = new Float32Array(count * 3 * 2);
            const points = this.emitScratch;
            for (let i = 0; i < count; i++) {
                const v = indices[i] * 3;
                points[i * 3] = world[v];
                points[i * 3 + 1] = world[v + 1];
                points[i * 3 + 2] = world[v + 2];
            }
            // floorY = 0: the studio ground; playerRot turns horizontal velocity with the player, as in game.
            system.emitFromPoints("studio", profile, points, count, dt, 1, 0, this.playerRot);
        }
    }

    private resize(): void {
        this.dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
        const width = Math.max(1, Math.round(this.host.clientWidth * this.dpr));
        const height = Math.max(1, Math.round(this.host.clientHeight * this.dpr));
        this.width = width;
        this.height = height;
        for (const canvas of [this.glCanvas, this.canvas]) {
            if (canvas.width !== width || canvas.height !== height) {
                canvas.width = width;
                canvas.height = height;
            }
        }
        this.glState?.app.viewport(0, 0, width, height);
    }

    private updateMatrices(): void {
        const camera = this.camera;
        const cosPitch = Math.cos(camera.pitch), sinPitch = Math.sin(camera.pitch);
        // Forward (from eye to target): positive pitch looks down (+Y is down).
        const fx = cosPitch * Math.sin(camera.yaw), fy = sinPitch, fz = cosPitch * Math.cos(camera.yaw);
        const tx = this.playerX + camera.x, ty = camera.y, tz = this.playerZ + camera.z;
        const eye = [tx - fx * camera.distance, ty - fy * camera.distance, tz - fz * camera.distance];
        mat4.lookAt(this.viewMatrix, eye, [tx, ty, tz], [0, -1, 0]);
        mat4.perspective(this.projectionMatrix, camera.fov, this.width / this.height, NEAR, FAR);
        mat4.multiply(this.viewProj, this.projectionMatrix, this.viewMatrix);
    }

    // ---- WebGL --------------------------------------------------------------------------------

    /** Lists the faces to draw: hidden (-2) and fully clear faces dropped, opaque faces first. */
    private rebuildDrawList(state: GlState): void {
        this.drawStale = false;
        const scene = this.scene;
        if (!scene) {
            this.drawFaces = new Int32Array(0);
            this.opaqueFaceCount = 0;
            return;
        }
        const { model } = scene;
        const editing = this.viewMode === "edit";
        const showBody = !editing || this.options.showBody;
        const opaque: number[] = [];
        const clear: number[] = [];
        const opacity = new Float32Array(model.faceCount);
        const dim = new Uint8Array(model.faceCount);
        for (let f = 0; f < model.faceCount; f++) {
            if (model.faceColors3[f] === -2) continue;
            const piece = this.pieceOfFace[f];
            if (piece < 0 && !showBody) continue;
            let alpha = 1 - ((model.faceAlphas?.[f] ?? 0) & 255) / 255;
            if (alpha <= 0.004) continue;
            if (editing && piece >= 0 && !this.isActivePiece(piece)) {
                dim[f] = 1;
                alpha *= 0.3;
            }
            opacity[f] = alpha;
            (alpha >= 0.999 ? opaque : clear).push(f);
        }
        this.drawFaces = Int32Array.from([...opaque, ...clear]);
        this.opaqueFaceCount = opaque.length;
        const corners = this.drawFaces.length * 3;
        this.soup = new Float32Array(corners * 3);
        const hsl = new Float32Array(corners);
        const tint = new Uint8Array(corners * 4);
        const layer = new Float32Array(corners);
        const fc1 = model.faceColors1, fc2 = model.faceColors2, fc3 = model.faceColors3;
        this.drawFaces.forEach((f, i) => {
            const flat = fc3[f] === -1;
            const shades = flat ? [fc1[f], fc1[f], fc1[f]] : [fc1[f], fc2[f], fc3[f]];
            const rgb = scene.faceTint[f];
            const scale = dim[f] ? 0.55 : 1;
            for (let c = 0; c < 3; c++) {
                const k = i * 3 + c;
                hsl[k] = shades[c] & 0xffff;
                tint[k * 4] = ((rgb >> 16) & 255) * scale;
                tint[k * 4 + 1] = ((rgb >> 8) & 255) * scale;
                tint[k * 4 + 2] = (rgb & 255) * scale;
                tint[k * 4 + 3] = Math.round(opacity[f] * 255);
                layer[k] = scene.faceLayers[f] & 7;
            }
        });
        const app = state.app;
        let model3d = state.model;
        if (!model3d || model3d.capacity < corners) {
            this.deleteModelBuffers(state);
            const capacity = Math.max(3, corners);
            const positions = app.createVertexBuffer(PicoGL.FLOAT, 3, capacity * 3 * 4 as unknown as number, PicoGL.DYNAMIC_DRAW);
            const hslBuffer = app.createVertexBuffer(PicoGL.FLOAT, 1, capacity * 4 as unknown as number, PicoGL.DYNAMIC_DRAW);
            const tintBuffer = app.createVertexBuffer(PicoGL.UNSIGNED_BYTE, 4, capacity * 4 as unknown as number, PicoGL.DYNAMIC_DRAW);
            const layerBuffer = app.createVertexBuffer(PicoGL.FLOAT, 1, capacity * 4 as unknown as number, PicoGL.DYNAMIC_DRAW);
            const array = app.createVertexArray()
                .vertexAttributeBuffer(0, positions)
                .vertexAttributeBuffer(1, hslBuffer)
                .vertexAttributeBuffer(2, tintBuffer, { normalized: true } as any)
                .vertexAttributeBuffer(3, layerBuffer);
            const draw = app.createDrawCall(state.modelProgram, array).texture("u_palette", state.palette).primitive(PicoGL.TRIANGLES);
            model3d = state.model = { capacity, positions, hsl: hslBuffer, tint: tintBuffer, layer: layerBuffer, array, draw };
        }
        if (corners) {
            model3d.hsl.data(hsl);
            model3d.tint.data(tint);
            model3d.layer.data(layer);
        }
    }

    private renderGl(): void {
        const state = this.glState;
        if (!state) return;
        if (state.gl.isContextLost()) return;
        const app = state.app;
        if (this.drawStale) this.rebuildDrawList(state);
        app.viewport(0, 0, this.width, this.height);
        app.clearColor(BACKGROUND[0], BACKGROUND[1], BACKGROUND[2], 1).depthMask(true).clear();
        app.enable(PicoGL.DEPTH_TEST).depthFunc(PicoGL.LEQUAL).disable(PicoGL.BLEND);

        // Ground: opaque, depth writing, pushed back a hair so feet never z-fight it.
        app.disable(PicoGL.CULL_FACE).enable(PicoGL.POLYGON_OFFSET_FILL).polygonOffset(1, 1);
        state.groundDraw
            .uniform("u_viewProj", this.viewProj)
            .uniform("u_center", new Float32Array([this.playerX, this.playerZ]))
            .uniform("u_radius", GROUND_RADIUS)
            .uniform("u_grid", this.options.showGrid ? 1 : 0)
            .uniform("u_background", new Float32Array(BACKGROUND))
            .draw();
        app.disable(PicoGL.POLYGON_OFFSET_FILL);

        // Player model: opaque faces, then translucent ones over them without writing depth.
        const model3d = state.model;
        const total = this.drawFaces.length;
        if (model3d && total) {
            const soup = this.soup, world = this.world, faces = this.drawFaces;
            const model = this.scene!.model;
            const a = model.indices1, b = model.indices2, c = model.indices3;
            for (let i = 0; i < total; i++) {
                const f = faces[i];
                const o = i * 9;
                const va = a[f] * 3, vb = b[f] * 3, vc = c[f] * 3;
                soup[o] = world[va]; soup[o + 1] = world[va + 1]; soup[o + 2] = world[va + 2];
                soup[o + 3] = world[vb]; soup[o + 4] = world[vb + 1]; soup[o + 5] = world[vb + 2];
                soup[o + 6] = world[vc]; soup[o + 7] = world[vc + 1]; soup[o + 8] = world[vc + 2];
            }
            model3d.positions.data(soup);
            app.enable(PicoGL.CULL_FACE);
            model3d.draw.uniform("u_viewMatrix", this.viewMatrix).uniform("u_projectionMatrix", this.projectionMatrix);
            if (this.opaqueFaceCount) {
                model3d.draw.drawRanges([0, this.opaqueFaceCount * 3]).draw();
            }
            const clearCount = total - this.opaqueFaceCount;
            if (clearCount) {
                app.enable(PicoGL.BLEND).blendFuncSeparate(PicoGL.SRC_ALPHA, PicoGL.ONE_MINUS_SRC_ALPHA, PicoGL.ZERO, PicoGL.ONE).depthMask(false);
                model3d.draw.drawRanges([this.opaqueFaceCount * 3, clearCount * 3]).draw();
                app.depthMask(true).disable(PicoGL.BLEND);
            }
            app.disable(PicoGL.CULL_FACE);
        }

        // Particles: the game's renderer, depth tested against the ground and the model.
        if (this.options.showParticles) state.particles.draw(this.viewMatrix as Float32Array, this.projectionMatrix as Float32Array);
    }

    // ---- 2D overlay -----------------------------------------------------------------------------

    /** Projects every merged vertex with the WebGL view-projection matrix into device pixels. */
    private projectVertices(): void {
        const m = this.viewProj, world = this.world;
        const w = this.width, h = this.height;
        for (let v = 0; v < this.depth.length; v++) {
            const x = world[v * 3], y = world[v * 3 + 1], z = world[v * 3 + 2];
            const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
            if (cw < NEAR) {
                this.depth[v] = -1;
                continue;
            }
            const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
            const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
            this.depth[v] = cw;
            this.screenX[v] = (cx / cw * 0.5 + 0.5) * w;
            this.screenY[v] = (0.5 - cy / cw * 0.5) * h;
        }
    }

    private projectPoint(x: number, y: number, z: number): [number, number] | null {
        const m = this.viewProj;
        const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
        if (cw < NEAR) return null;
        const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
        const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
        return [(cx / cw * 0.5 + 0.5) * this.width, (0.5 - cy / cw * 0.5) * this.height];
    }

    private drawOverlay(): void {
        const ctx = this.context;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "source-over";
        ctx.clearRect(0, 0, this.width, this.height);
        if (this.glError) {
            this.drawMessage(this.glError);
            return;
        }
        const scene = this.scene;
        if (!scene || this.viewMode !== "edit") return;
        this.projectVertices();
        this.computeFacing(scene);
        if (this.options.symmetryX) this.drawSymmetryLine();
        if (this.options.showWireframe) this.drawWireframe(scene);
        this.drawEmitterMarks();
        this.drawHover(scene);
        this.drawMarquee();
    }

    private drawMessage(text: string): void {
        const ctx = this.context;
        const dpr = this.dpr;
        ctx.fillStyle = "#1c2026";
        ctx.fillRect(0, 0, this.width, this.height);
        ctx.font = `${Math.round(12 * dpr)}px system-ui, sans-serif`;
        ctx.fillStyle = "#ffc2b8";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(text, this.width / 2, this.height / 2, this.width - 32 * dpr);
        ctx.textAlign = "start";
    }

    /** Marks the item faces turned to the camera, and their vertices, for the active pieces. */
    private computeFacing(scene: ParticleScene): void {
        const { model } = scene;
        const sx = this.screenX, sy = this.screenY, depth = this.depth;
        this.facing.fill(0);
        this.faceFront.fill(0);
        for (let f = 0; f < model.faceCount; f++) {
            const piece = this.pieceOfFace[f];
            if (piece < 0 || !this.isActivePiece(piece) || model.faceColors3[f] === -2) continue;
            const a = model.indices1[f], b = model.indices2[f], c = model.indices3[f];
            if (depth[a] < 0 || depth[b] < 0 || depth[c] < 0) continue;
            const front = (sx[a] - sx[b]) * (sy[c] - sy[b]) - (sy[a] - sy[b]) * (sx[c] - sx[b]) > 0;
            if (!front) continue;
            this.faceFront[f] = 1;
            this.facing[a] = this.facing[b] = this.facing[c] = 1;
        }
    }

    private drawSymmetryLine(): void {
        const ctx = this.context;
        const cos = Math.cos(this.playerRot), sin = Math.sin(this.playerRot);
        const reach = 1.5;
        const p = this.projectPoint(this.playerX - reach * sin, 0, this.playerZ - reach * cos);
        const q = this.projectPoint(this.playerX + reach * sin, 0, this.playerZ + reach * cos);
        if (!p || !q) return;
        ctx.strokeStyle = "rgba(255,140,26,0.42)";
        ctx.lineWidth = this.dpr;
        ctx.setLineDash([4 * this.dpr, 4 * this.dpr]);
        ctx.beginPath();
        ctx.moveTo(p[0], p[1]);
        ctx.lineTo(q[0], q[1]);
        ctx.stroke();
        ctx.setLineDash([]);
    }

    private drawWireframe(scene: ParticleScene): void {
        const ctx = this.context;
        const sx = this.screenX, sy = this.screenY, depth = this.depth;
        const dpr = this.dpr;
        // Edges: the ones behind the surface stay visible, only dimmer.
        const edges = this.itemEdges, edgeFaces = this.itemEdgeFaces;
        ctx.lineWidth = dpr;
        for (let pass = 0; pass < 2; pass++) {
            ctx.beginPath();
            for (let e = 0; e < edges.length; e += 2) {
                const first = edgeFaces[e];
                if (!this.isActivePiece(this.pieceOfFace[first])) continue;
                const p = edges[e], q = edges[e + 1];
                if (depth[p] < 0 || depth[q] < 0) continue;
                const second = edgeFaces[e + 1];
                const front = this.faceFront[first] === 1 || (second >= 0 && this.faceFront[second] === 1);
                if (front !== (pass === 1)) continue;
                ctx.moveTo(sx[p], sy[p]);
                ctx.lineTo(sx[q], sy[q]);
            }
            ctx.strokeStyle = pass === 1 ? "rgba(214,222,230,0.5)" : "rgba(160,176,192,0.14)";
            ctx.stroke();
        }
        // Vertex squares, snapped to whole device pixels.
        const side = Math.max(2, Math.round(3 * dpr));
        const half = side >> 1;
        for (let pass = 0; pass < 2; pass++) {
            ctx.fillStyle = pass === 1 ? "#e3e8ed" : "rgba(196,206,216,0.3)";
            for (let v = 0; v < this.pickable.length; v++) {
                if (!this.pickable[v] || depth[v] < 0 || this.facing[v] !== pass || this.selectedMask[v]) continue;
                ctx.fillRect(Math.round(sx[v]) - half, Math.round(sy[v]) - half, side, side);
            }
        }
        void scene;
    }

    private drawEmitterMarks(): void {
        const ctx = this.context;
        const sx = this.screenX, sy = this.screenY, depth = this.depth;
        const dpr = this.dpr;
        const wire = this.options.showWireframe;
        // Emitters of the other profiles: small dim rings.
        ctx.beginPath();
        for (let v = 0; v < this.otherMask.length; v++) {
            if (!this.otherMask[v] || this.selectedMask[v] || depth[v] < 0) continue;
            ctx.moveTo(sx[v] + 3.5 * dpr, sy[v]);
            ctx.arc(sx[v], sy[v], 3.5 * dpr, 0, Math.PI * 2);
        }
        ctx.lineWidth = dpr;
        ctx.strokeStyle = "rgba(255,140,26,0.42)";
        ctx.stroke();
        // Emitters of the profile being edited: concentric orange targets with a soft halo.
        for (let pass = 0; pass < 2; pass++) {
            const rings = new Path2D();
            const cores = new Path2D();
            let any = false;
            for (let v = 0; v < this.selectedMask.length; v++) {
                if (!this.selectedMask[v] || depth[v] < 0) continue;
                if ((wire ? this.facing[v] : 1) !== pass) continue;
                const x = sx[v], y = sy[v];
                rings.moveTo(x + 6.5 * dpr, y);
                rings.arc(x, y, 6.5 * dpr, 0, Math.PI * 2);
                rings.moveTo(x + 3.75 * dpr, y);
                rings.arc(x, y, 3.75 * dpr, 0, Math.PI * 2);
                cores.moveTo(x + 1.6 * dpr, y);
                cores.arc(x, y, 1.6 * dpr, 0, Math.PI * 2);
                any = true;
            }
            if (!any) continue;
            ctx.globalAlpha = pass === 1 ? 1 : 0.45;
            ctx.strokeStyle = "rgba(255,140,26,0.2)";
            ctx.lineWidth = 4.5 * dpr;
            ctx.stroke(rings);
            ctx.strokeStyle = ACCENT;
            ctx.lineWidth = 1.25 * dpr;
            ctx.stroke(rings);
            ctx.fillStyle = "#ffd9a8";
            ctx.fill(cores);
        }
        ctx.globalAlpha = 1;
    }

    /** The (piece, local) reference a merged vertex is labelled with: the first one of an active piece. */
    private labelRef(v: number): VertexRef | null {
        const scene = this.scene;
        if (!scene) return null;
        for (let at = this.refStart[v]; at < this.refStart[v + 1]; at++) {
            if (!this.isActivePiece(this.refPiece[at])) continue;
            return { modelId: scene.pieces[this.refPiece[at]].modelId, index: this.refLocal[at] };
        }
        return null;
    }

    private drawHover(scene: ParticleScene): void {
        const v = this.hover;
        if (v < 0 || v >= this.depth.length || this.depth[v] < 0 || (this.drag && this.drag.mode !== "orbit")) return;
        const ref = this.labelRef(v);
        if (!ref) return;
        const ctx = this.context;
        const dpr = this.dpr;
        const x = this.screenX[v], y = this.screenY[v];
        ctx.beginPath();
        ctx.arc(x, y, 9 * dpr, 0, Math.PI * 2);
        ctx.lineWidth = 1.25 * dpr;
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
        const label = `m${ref.modelId} v${ref.index}`;
        ctx.font = `${Math.round(11 * dpr)}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
        ctx.textBaseline = "middle";
        const padX = 6 * dpr, boxHeight = 18 * dpr;
        const boxWidth = ctx.measureText(label).width + padX * 2;
        let boxX = x + 14 * dpr, boxY = y - 22 * dpr;
        if (boxX + boxWidth > this.width - 4) boxX = x - 14 * dpr - boxWidth;
        if (boxY < 4) boxY = y + 12 * dpr;
        ctx.fillStyle = "rgba(14,14,14,0.92)";
        ctx.fillRect(Math.round(boxX), Math.round(boxY), Math.round(boxWidth), Math.round(boxHeight));
        ctx.strokeStyle = this.selectedMask[v] ? ACCENT : "#4a4a4a";
        ctx.lineWidth = dpr;
        ctx.strokeRect(Math.round(boxX) + 0.5, Math.round(boxY) + 0.5, Math.round(boxWidth) - 1, Math.round(boxHeight) - 1);
        ctx.fillStyle = "#f2f2f2";
        ctx.fillText(label, boxX + padX, boxY + boxHeight / 2 + dpr * 0.5);
        void scene;
    }

    private drawMarquee(): void {
        const drag = this.drag;
        if (!drag || (drag.mode !== "box-add" && drag.mode !== "box-remove") || !drag.moved) return;
        const ctx = this.context;
        const dpr = this.dpr;
        const color = drag.mode === "box-add" ? ACCENT : REMOVE;
        const left = Math.min(drag.startX, drag.lastX), top = Math.min(drag.startY, drag.lastY);
        const right = Math.max(drag.startX, drag.lastX), bottom = Math.max(drag.startY, drag.lastY);
        // What the box would change, before the button is released.
        const side = Math.max(3, Math.round(5 * dpr));
        const half = side >> 1;
        ctx.fillStyle = color;
        for (const v of this.verticesInBox(left, top, right, bottom)) {
            if ((drag.mode === "box-add") === (this.selectedMask[v] === 1)) continue;
            ctx.fillRect(Math.round(this.screenX[v]) - half, Math.round(this.screenY[v]) - half, side, side);
        }
        ctx.globalAlpha = 0.09;
        ctx.fillRect(left, top, right - left, bottom - top);
        ctx.globalAlpha = 1;
        ctx.setLineDash([5 * dpr, 4 * dpr]);
        ctx.lineWidth = dpr;
        ctx.strokeStyle = color;
        ctx.strokeRect(Math.round(left) + 0.5, Math.round(top) + 0.5, Math.round(right - left), Math.round(bottom - top));
        ctx.setLineDash([]);
    }

    // ---- Picking and input --------------------------------------------------------------------

    /** The pickable vertex nearest the pointer (device pixels), or -1. Front vertices win ties. */
    private pick(x: number, y: number): number {
        if (!this.scene || this.viewMode !== "edit") return -1;
        const radius = PICK_RADIUS * this.dpr;
        const frontOnly = !this.options.showWireframe;
        let best = -1, bestScore = Infinity;
        for (let v = 0; v < this.pickable.length; v++) {
            if (!this.pickable[v] || this.depth[v] < 0) continue;
            const front = this.facing[v] === 1 || this.selectedMask[v] === 1;
            if (frontOnly && !front) continue;
            const distance = Math.hypot(this.screenX[v] - x, this.screenY[v] - y);
            if (distance > radius) continue;
            // A hidden vertex has to be clearly closer to the pointer to beat one in front.
            const score = distance + (this.facing[v] === 1 ? 0 : 4 * this.dpr) + this.depth[v] * 1e-4;
            if (score < bestScore) {
                bestScore = score;
                best = v;
            }
        }
        return best;
    }

    private verticesInBox(left: number, top: number, right: number, bottom: number): number[] {
        const inside: number[] = [];
        const frontOnly = !this.options.showWireframe;
        for (let v = 0; v < this.pickable.length; v++) {
            if (!this.pickable[v] || this.depth[v] < 0) continue;
            if (frontOnly && this.facing[v] !== 1 && this.selectedMask[v] !== 1) continue;
            const x = this.screenX[v], y = this.screenY[v];
            if (x >= left && x <= right && y >= top && y <= bottom) inside.push(v);
        }
        return inside;
    }

    /** The pickable vertex mirrored across X in the rest pose, or -1. */
    private mirrorOf(v: number): number {
        const rest = this.rest;
        const x = -rest[v * 3], y = rest[v * 3 + 1], z = rest[v * 3 + 2];
        let best = -1, bestDistance = MIRROR_TOLERANCE * MIRROR_TOLERANCE;
        for (let other = 0; other < this.pickable.length; other++) {
            if (other === v || !this.pickable[other]) continue;
            const dx = rest[other * 3] - x, dy = rest[other * 3 + 1] - y, dz = rest[other * 3 + 2] - z;
            const distance = dx * dx + dy * dy + dz * dz;
            if (distance <= bestDistance) {
                bestDistance = distance;
                best = other;
            }
        }
        return best;
    }

    /** Reports merged vertices as every (model id, local index) of the active pieces that share them. */
    private emitEdit(op: "add" | "remove", vertices: readonly number[]): void {
        const scene = this.scene;
        if (!scene || !vertices.length) return;
        const all = new Set(vertices);
        if (this.options.symmetryX) {
            for (const v of vertices) {
                const mirror = this.mirrorOf(v);
                if (mirror >= 0) all.add(mirror);
            }
        }
        const refs: VertexRef[] = [];
        for (const v of all) {
            for (let at = this.refStart[v]; at < this.refStart[v + 1]; at++) {
                if (!this.isActivePiece(this.refPiece[at])) continue;
                refs.push({ modelId: scene.pieces[this.refPiece[at]].modelId, index: this.refLocal[at] });
            }
        }
        if (refs.length) this.callbacks.onEdit(op, refs);
    }

    private pointerPosition(event: PointerEvent | WheelEvent): [number, number] {
        const bounds = this.canvas.getBoundingClientRect();
        return [(event.clientX - bounds.left) * this.dpr, (event.clientY - bounds.top) * this.dpr];
    }

    private readonly onPointerDown = (event: PointerEvent): void => {
        if (this.drag) return;
        const [x, y] = this.pointerPosition(event);
        const editing = this.viewMode === "edit";
        let mode: Drag["mode"];
        if (editing && (event.ctrlKey || event.metaKey)) mode = "box-remove";
        else if (editing && event.shiftKey) mode = "box-add";
        else if (event.button === 1 || event.button === 2) mode = "pan";
        else if (event.button === 0) mode = "orbit";
        else return;
        event.preventDefault();
        this.canvas.setPointerCapture(event.pointerId);
        this.drag = { mode, startX: x, startY: y, lastX: x, lastY: y, moved: false };
        this.updateCursor();
    };

    private readonly onPointerMove = (event: PointerEvent): void => {
        const [x, y] = this.pointerPosition(event);
        this.pointerX = x;
        this.pointerY = y;
        const drag = this.drag;
        if (!drag) {
            const hover = this.pick(x, y);
            if (hover !== this.hover) {
                this.hover = hover;
                this.updateCursor();
            }
            return;
        }
        const dx = x - drag.lastX, dy = y - drag.lastY;
        drag.lastX = x;
        drag.lastY = y;
        if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) > CLICK_SLOP * this.dpr) drag.moved = true;
        if (!drag.moved) return;
        const camera = this.camera;
        if (drag.mode === "orbit") {
            this.hover = -1;
            camera.yaw += (dx / this.dpr) * 0.008;
            camera.pitch = Math.max(-1.45, Math.min(1.45, camera.pitch + (dy / this.dpr) * 0.008));
        } else if (drag.mode === "pan") {
            // Tiles per device pixel at the target's distance.
            const scale = (camera.distance * 2 * Math.tan(camera.fov / 2)) / this.height;
            const v = this.viewMatrix;
            // Rows 0 and 1 of the view matrix: screen right and screen up, in world space.
            camera.x += (-v[0] * dx + v[1] * dy) * scale;
            camera.y += (-v[4] * dx + v[5] * dy) * scale;
            camera.z += (-v[8] * dx + v[9] * dy) * scale;
        }
    };

    private readonly onPointerUp = (event: PointerEvent): void => {
        const drag = this.drag;
        if (!drag) return;
        this.drag = null;
        if (this.canvas.hasPointerCapture(event.pointerId)) this.canvas.releasePointerCapture(event.pointerId);
        if (this.scene && this.viewMode === "edit" && event.type !== "pointercancel") {
            if (drag.mode === "orbit" && !drag.moved) {
                const v = this.pick(drag.startX, drag.startY);
                if (v >= 0) this.emitEdit(this.selectedMask[v] ? "remove" : "add", [v]);
            } else if ((drag.mode === "box-add" || drag.mode === "box-remove") && drag.moved) {
                const inside = this.verticesInBox(
                    Math.min(drag.startX, drag.lastX), Math.min(drag.startY, drag.lastY),
                    Math.max(drag.startX, drag.lastX), Math.max(drag.startY, drag.lastY),
                );
                this.emitEdit(drag.mode === "box-add" ? "add" : "remove", inside);
            }
        }
        this.hover = this.pick(this.pointerX, this.pointerY);
        this.updateCursor();
    };

    private readonly onPointerLeave = (): void => {
        if (this.drag) return;
        this.hover = -1;
        this.updateCursor();
    };

    private readonly onWheel = (event: WheelEvent): void => {
        event.preventDefault();
        const delta = event.deltaMode === 1 ? event.deltaY * 32 : event.deltaY;
        this.camera.distance = Math.max(0.45, Math.min(48, this.camera.distance * Math.exp(delta * 0.0012)));
    };

    private readonly onContextMenu = (event: Event): void => {
        event.preventDefault();
    };

    private updateCursor(): void {
        const drag = this.drag;
        this.canvas.style.cursor = !drag
            ? this.hover >= 0 ? "pointer" : "default"
            : drag.mode === "orbit" ? "grabbing"
            : drag.mode === "pan" ? "move"
            : "crosshair";
    }
}
