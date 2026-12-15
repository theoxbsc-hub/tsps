/**
 * Item particle profiles, schema v1 — shared by the game renderers, the particle registry and the
 * Particle Studio. The server copy of these rules is server/plugins/tools/particles/Particles.Store.cjs;
 * keep the ranges in step.
 *
 * Units: 1 world unit = 1 tile = 128 model units. X east, Z south, Y down-positive (negative Y = up).
 */

export type ParticleGender = "male" | "female" | "both";
export type ParticleRenderMode = "billboard" | "model3d";
export type ParticleShape =
    | "default" | "smoke" | "spark" | "star" | "ring" | "square" | "wisp" | "flame"
    | "ember" | "snowflake" | "petal" | "rune" | "skull" | "lightning" | "droplet" | "halo";
export type ParticleBlendMode = "additive" | "alpha";

export interface ParticleEmitterBinding {
    /** Individual item/piece model id (NOT the merged player mesh). */
    modelId: number;
    /** Local vertex indices within `modelId`. */
    vertexIndices: number[];
}

export interface ParticleProfile {
    id: string;
    name: string;
    enabled: boolean;
    gender: ParticleGender;
    emitters: ParticleEmitterBinding[];
    // Appearance
    /** Hex "#ff6a00". */
    color: string;
    colorOverLife: boolean;
    /** Hex "#220800". */
    endColor: string;
    /** 0..100: % of life after which alpha fades to 0. */
    fadeStartPct: number;
    renderMode: ParticleRenderMode;
    shape: ParticleShape;
    blendMode: ParticleBlendMode;
    /** 0..255. */
    opacity: number;
    /** 1..128 OSRS model units (128 = 1 tile); size / 128 = world radius in tiles. */
    size: number;
    /** 0..100 (%). */
    sizeJitter: number;
    /** 0..500 (% of start size at end of life). */
    growthPct: number;
    // Emission
    /** 0..400 particles/sec, spread across the emitter points. */
    ratePerSec: number;
    /** 0..200 particles per tile each emitter point moves. */
    trailPerTile: number;
    // Motion
    /** 0.05..8 seconds. */
    lifetime: number;
    /** 0..90 (%). */
    lifetimeJitter: number;
    /** Tiles/sec (Y negative = upward). */
    velocity: [number, number, number];
    /** Tiles/sec random half-extent per axis. */
    velocitySpread: [number, number, number];
    /** Tiles/sec² (positive = falls, negative = rises). */
    gravity: number;
    /** 0..10 per sec. */
    drag: number;
    /** 0..5 tiles/sec swirl. */
    turbulence: number;
    // Idle vs moving. Optional so older saved files and presets stay valid; missing = 100.
    /** 0..250 (%): start size while standing still. */
    idleSizePct?: number;
    /** 0..250 (%): time emission rate while standing still; 0 = only a trail while moving. */
    idleRatePct?: number;
    /** 0..250 (%): start size while walking or running (and of every trail particle). */
    movingSizePct?: number;
    /** 0..250 (%): opacity while walking or running (and of every trail particle). */
    movingOpacityPct?: number;
    /** 0..250 (%): opacity while standing still; 0 = invisible when idle (a trail still shows). */
    idleOpacityPct?: number;
    /** 10..250 (%): lifetime while walking or running (and of every trail particle) = trail length. */
    trailLifetimePct?: number;
}

export interface ItemParticleConfig {
    itemId: number;
    itemName?: string;
    profiles: ParticleProfile[];
}

export interface ParticleDocument {
    version: 1;
    items: Record<string, ItemParticleConfig>;
}

export const PARTICLE_GENDERS: readonly ParticleGender[] = ["male", "female", "both"];
export const PARTICLE_RENDER_MODES: readonly ParticleRenderMode[] = ["billboard", "model3d"];
export const PARTICLE_SHAPES: readonly ParticleShape[] = [
    "default", "smoke", "spark", "star", "ring", "square", "wisp", "flame",
    "ember", "snowflake", "petal", "rune", "skull", "lightning", "droplet", "halo",
];
export const PARTICLE_BLEND_MODES: readonly ParticleBlendMode[] = ["additive", "alpha"];

type NumericField =
    | "fadeStartPct" | "opacity" | "size" | "sizeJitter" | "growthPct" | "ratePerSec" | "trailPerTile"
    | "lifetime" | "lifetimeJitter" | "gravity" | "drag" | "turbulence" | MotionStateField;

/** The optional idle-vs-moving multipliers; each defaults to 100 (%) when missing. */
export type MotionStateField =
    | "idleSizePct" | "idleRatePct" | "movingSizePct" | "movingOpacityPct" | "idleOpacityPct" | "trailLifetimePct";
export const PARTICLE_MOTION_STATE_DEFAULT = 100;

/** [min, max] of every numeric profile field; the Studio's sliders use these too. */
export const PARTICLE_FIELD_RANGES: Readonly<Record<NumericField, readonly [number, number]>> = {
    fadeStartPct: [0, 100],
    opacity: [0, 255],
    size: [1, 128],
    sizeJitter: [0, 100],
    growthPct: [0, 500],
    ratePerSec: [0, 400],
    trailPerTile: [0, 200],
    lifetime: [0.05, 8],
    lifetimeJitter: [0, 90],
    gravity: [-50, 50],
    drag: [0, 10],
    turbulence: [0, 5],
    idleSizePct: [0, 250],
    idleRatePct: [0, 250],
    movingSizePct: [0, 250],
    movingOpacityPct: [0, 250],
    idleOpacityPct: [0, 250],
    trailLifetimePct: [10, 250],
};
export const PARTICLE_VELOCITY_RANGE: readonly [number, number] = [-20, 20];
export const PARTICLE_SPREAD_RANGE: readonly [number, number] = [0, 20];

export const PARTICLE_LIMITS = {
    items: 4096,
    profilesPerItem: 16,
    emittersPerProfile: 16,
    verticesPerEmitter: 1024,
    maxModelId: 0xffffff,
    maxVertexIndex: 0xffff,
    maxItemId: 0xffffff,
    idLength: 64,
    nameLength: 80,
} as const;

const HEX = /^#[0-9a-fA-F]{6}$/;

export function createEmptyParticleDocument(): ParticleDocument {
    return { version: 1, items: {} };
}

/** A short unique profile id (letters/digits only, valid for the server's id rule). */
export function createParticleProfileId(): string {
    const random = Math.floor(Math.random() * 0x7fffffff).toString(36);
    return `p${Date.now().toString(36)}${random}`;
}

/** A sensible starting profile: a soft orange glow drifting upward. */
export function createDefaultProfile(overrides: Partial<ParticleProfile> = {}): ParticleProfile {
    return {
        id: createParticleProfileId(),
        name: "New effect",
        enabled: true,
        gender: "both",
        emitters: [],
        color: "#ff6a00",
        colorOverLife: true,
        endColor: "#220800",
        fadeStartPct: 60,
        renderMode: "billboard",
        shape: "default",
        blendMode: "additive",
        opacity: 200,
        size: 12,
        sizeJitter: 25,
        growthPct: 140,
        ratePerSec: 40,
        trailPerTile: 20,
        lifetime: 0.9,
        lifetimeJitter: 30,
        velocity: [0, -0.6, 0],
        velocitySpread: [0.15, 0.15, 0.15],
        gravity: -0.2,
        drag: 1.2,
        turbulence: 0.3,
        idleSizePct: 100,
        idleRatePct: 100,
        movingSizePct: 100,
        movingOpacityPct: 100,
        idleOpacityPct: 100,
        trailLifetimePct: 100,
        ...overrides,
    };
}

/** "#ff6a00" -> [1, 0.416, 0]; anything unparsable is white. */
export function hexToRgb01(hex: string): [number, number, number] {
    if (typeof hex !== "string" || !HEX.test(hex)) return [1, 1, 1];
    const value = parseInt(hex.slice(1), 16);
    return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

const isObject = (value: unknown): value is Record<string, any> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

const clamp = (value: unknown, [min, max]: readonly [number, number], fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

const pick = <T extends string>(value: unknown, options: readonly T[], fallback: T): T =>
    options.includes(value as T) ? (value as T) : fallback;

const hexOr = (value: unknown, fallback: string): string =>
    typeof value === "string" && HEX.test(value) ? value.toLowerCase() : fallback;

function vector(value: unknown, range: readonly [number, number], fallback: [number, number, number]): [number, number, number] {
    if (!Array.isArray(value) || value.length !== 3) return [...fallback];
    return [clamp(value[0], range, fallback[0]), clamp(value[1], range, fallback[1]), clamp(value[2], range, fallback[2])];
}

function sanitizeEmitter(value: unknown): ParticleEmitterBinding | undefined {
    if (!isObject(value)) return undefined;
    const modelId = value.modelId;
    if (!Number.isInteger(modelId) || modelId < 0 || modelId > PARTICLE_LIMITS.maxModelId) return undefined;
    const raw: unknown[] = Array.isArray(value.vertexIndices) ? value.vertexIndices : [];
    const indices = new Set<number>();
    for (const index of raw) {
        if (indices.size >= PARTICLE_LIMITS.verticesPerEmitter) break;
        if (Number.isInteger(index) && (index as number) >= 0 && (index as number) <= PARTICLE_LIMITS.maxVertexIndex) {
            indices.add(index as number);
        }
    }
    return { modelId, vertexIndices: [...indices] };
}

function sanitizeProfile(value: unknown): ParticleProfile | undefined {
    if (!isObject(value)) return undefined;
    const id = typeof value.id === "string" ? value.id.trim() : "";
    if (!id || id.length > PARTICLE_LIMITS.idLength || !/^[A-Za-z0-9_-]+$/.test(id)) return undefined;
    const base = createDefaultProfile({ id });
    const name = typeof value.name === "string" && value.name.trim() ? value.name.trim().slice(0, PARTICLE_LIMITS.nameLength) : base.name;
    const emitters = (Array.isArray(value.emitters) ? value.emitters : [])
        .slice(0, PARTICLE_LIMITS.emittersPerProfile)
        .map(sanitizeEmitter)
        .filter((emitter): emitter is ParticleEmitterBinding => emitter !== undefined);
    const profile: ParticleProfile = {
        ...base,
        name,
        enabled: typeof value.enabled === "boolean" ? value.enabled : base.enabled,
        gender: pick(value.gender, PARTICLE_GENDERS, base.gender),
        emitters,
        color: hexOr(value.color, base.color),
        colorOverLife: typeof value.colorOverLife === "boolean" ? value.colorOverLife : base.colorOverLife,
        endColor: hexOr(value.endColor, base.endColor),
        renderMode: pick(value.renderMode, PARTICLE_RENDER_MODES, base.renderMode),
        shape: pick(value.shape, PARTICLE_SHAPES, base.shape),
        blendMode: pick(value.blendMode, PARTICLE_BLEND_MODES, base.blendMode),
        velocity: vector(value.velocity, PARTICLE_VELOCITY_RANGE, base.velocity),
        velocitySpread: vector(value.velocitySpread, PARTICLE_SPREAD_RANGE, base.velocitySpread),
    };
    for (const field of Object.keys(PARTICLE_FIELD_RANGES) as NumericField[]) {
        profile[field] = clamp(value[field], PARTICLE_FIELD_RANGES[field], base[field] ?? PARTICLE_MOTION_STATE_DEFAULT);
    }
    return profile;
}

/**
 * Lenient client-side cleanup of any JSON into a valid document: bad items/profiles/emitters are
 * dropped, out-of-range numbers are clamped and missing fields take the defaults. Never throws.
 */
export function sanitizeParticleDocument(value: unknown): ParticleDocument {
    const document = createEmptyParticleDocument();
    if (!isObject(value) || value.version !== 1 || !isObject(value.items)) return document;
    let count = 0;
    for (const [key, raw] of Object.entries(value.items)) {
        if (count >= PARTICLE_LIMITS.items) break;
        if (!/^\d+$/.test(key) || !isObject(raw)) continue;
        const itemId = Number(key);
        if (itemId > PARTICLE_LIMITS.maxItemId || (raw.itemId !== undefined && raw.itemId !== itemId)) continue;
        const seen = new Set<string>();
        const profiles = (Array.isArray(raw.profiles) ? raw.profiles : [])
            .slice(0, PARTICLE_LIMITS.profilesPerItem)
            .map(sanitizeProfile)
            .filter((profile): profile is ParticleProfile => {
                if (!profile || seen.has(profile.id)) return false;
                seen.add(profile.id);
                return true;
            });
        const config: ItemParticleConfig = { itemId, profiles };
        if (typeof raw.itemName === "string" && raw.itemName.trim()) {
            config.itemName = raw.itemName.trim().slice(0, PARTICLE_LIMITS.nameLength);
        }
        document.items[key] = config;
        count++;
    }
    return document;
}

/** The look-and-motion part of a profile; a preset never carries id, name, emitters or gender. */
export type ParticleStyle = Omit<ParticleProfile, "id" | "name" | "enabled" | "gender" | "emitters">;

export interface ParticleStylePreset {
    id: string;
    name: string;
    description: string;
    style: ParticleStyle;
}

/** One-click looks for any cape or weapon, tuned to OSRS scale: small, clean motes and soft trails. */
export const PARTICLE_STYLE_PRESETS: readonly ParticleStylePreset[] = [
    {
        id: "infernal-smoke",
        name: "Infernal Smoke",
        description: "Deep crimson, ember-lit mist that rolls upward and trails behind movement.",
        style: {
            color: "#c8321a", colorOverLife: true, endColor: "#1a0e0c", fadeStartPct: 40,
            renderMode: "billboard", shape: "smoke", blendMode: "alpha", opacity: 150,
            size: 20, sizeJitter: 35, growthPct: 240,
            ratePerSec: 26, trailPerTile: 16,
            lifetime: 1.6, lifetimeJitter: 35,
            velocity: [0, -0.45, 0], velocitySpread: [0.12, 0.1, 0.12],
            gravity: -0.35, drag: 1.1, turbulence: 0.45,
        },
    },
    {
        id: "infernal-embers",
        name: "Infernal Embers",
        description: "Hot orange-gold cinders that rise, drift and cool to red.",
        style: {
            color: "#ffc25a", colorOverLife: true, endColor: "#b3200a", fadeStartPct: 55,
            renderMode: "billboard", shape: "ember", blendMode: "additive", opacity: 235,
            size: 4, sizeJitter: 45, growthPct: 70,
            ratePerSec: 22, trailPerTile: 10,
            lifetime: 1.2, lifetimeJitter: 40,
            velocity: [0, -0.8, 0], velocitySpread: [0.3, 0.25, 0.3],
            gravity: -0.6, drag: 0.9, turbulence: 0.7,
        },
    },
    {
        id: "infernal-flames",
        name: "Infernal Flames",
        description: "Short volcanic fire tongues licking upward from the item.",
        style: {
            color: "#ffb040", colorOverLife: true, endColor: "#a01800", fadeStartPct: 45,
            renderMode: "billboard", shape: "flame", blendMode: "additive", opacity: 215,
            size: 10, sizeJitter: 30, growthPct: 55,
            ratePerSec: 30, trailPerTile: 12,
            lifetime: 0.7, lifetimeJitter: 30,
            velocity: [0, -0.9, 0], velocitySpread: [0.1, 0.15, 0.1],
            gravity: -0.8, drag: 1.4, turbulence: 0.3,
        },
    },
    {
        id: "fire-cape-magma",
        name: "Fire Cape Magma",
        description: "Warm molten orange-red glow that leaves a soft trail.",
        style: {
            color: "#ff7a1a", colorOverLife: true, endColor: "#6a0c00", fadeStartPct: 50,
            renderMode: "billboard", shape: "default", blendMode: "additive", opacity: 190,
            size: 9, sizeJitter: 30, growthPct: 110,
            ratePerSec: 28, trailPerTile: 18,
            lifetime: 1.0, lifetimeJitter: 30,
            velocity: [0, -0.3, 0], velocitySpread: [0.12, 0.1, 0.12],
            gravity: -0.15, drag: 1.5, turbulence: 0.4,
        },
    },
    {
        id: "volcanic-ash",
        name: "Volcanic Ash",
        description: "Dark, faintly glowing cinders that tumble and fall.",
        style: {
            color: "#ff6a20", colorOverLife: true, endColor: "#2a1a14", fadeStartPct: 40,
            renderMode: "billboard", shape: "square", blendMode: "alpha", opacity: 210,
            size: 3, sizeJitter: 40, growthPct: 80,
            ratePerSec: 16, trailPerTile: 8,
            lifetime: 1.5, lifetimeJitter: 35,
            velocity: [0, -0.3, 0], velocitySpread: [0.35, 0.2, 0.35],
            gravity: 1.2, drag: 1.2, turbulence: 0.5,
        },
    },
    {
        id: "vorkath-frost",
        name: "Vorkath Frost",
        description: "Crisp icy-blue crystals that drift down and spin.",
        style: {
            color: "#e8f8ff", colorOverLife: true, endColor: "#4a9cff", fadeStartPct: 55,
            renderMode: "billboard", shape: "snowflake", blendMode: "additive", opacity: 225,
            size: 6, sizeJitter: 35, growthPct: 90,
            ratePerSec: 14, trailPerTile: 8,
            lifetime: 1.8, lifetimeJitter: 30,
            velocity: [0, 0.1, 0], velocitySpread: [0.25, 0.08, 0.25],
            gravity: 0.35, drag: 1.3, turbulence: 0.4,
        },
    },
    {
        id: "ice-barrage-mist",
        name: "Ice Barrage Mist",
        description: "Cold pale-cyan frost haze that sinks and spreads out.",
        style: {
            color: "#d6fbff", colorOverLife: true, endColor: "#5fb4e6", fadeStartPct: 30,
            renderMode: "billboard", shape: "halo", blendMode: "alpha", opacity: 105,
            size: 22, sizeJitter: 35, growthPct: 220,
            ratePerSec: 16, trailPerTile: 12,
            lifetime: 1.9, lifetimeJitter: 30,
            velocity: [0, 0.1, 0], velocitySpread: [0.22, 0.05, 0.22],
            gravity: 0.2, drag: 1.5, turbulence: 0.3,
        },
    },
    {
        id: "arcane-runes",
        name: "Arcane Runes",
        description: "Violet-blue glowing shards that hover and slowly rise.",
        style: {
            color: "#9fb4ff", colorOverLife: true, endColor: "#6a2cd8", fadeStartPct: 55,
            renderMode: "billboard", shape: "rune", blendMode: "additive", opacity: 220,
            size: 6, sizeJitter: 30, growthPct: 85,
            ratePerSec: 14, trailPerTile: 8,
            lifetime: 1.4, lifetimeJitter: 30,
            velocity: [0, -0.35, 0], velocitySpread: [0.18, 0.12, 0.18],
            gravity: -0.15, drag: 1.4, turbulence: 0.6,
        },
    },
    {
        id: "ancient-zaros-glow",
        name: "Ancient Zaros Glow",
        description: "Deep royal-purple luminous motes that swirl close to the item.",
        style: {
            color: "#b06bff", colorOverLife: true, endColor: "#2c0f6e", fadeStartPct: 50,
            renderMode: "billboard", shape: "default", blendMode: "additive", opacity: 185,
            size: 8, sizeJitter: 30, growthPct: 115,
            ratePerSec: 32, trailPerTile: 14,
            lifetime: 1.2, lifetimeJitter: 30,
            velocity: [0, -0.25, 0], velocitySpread: [0.2, 0.2, 0.2],
            gravity: -0.1, drag: 1.6, turbulence: 0.9,
        },
    },
    {
        id: "shadow-wisps",
        name: "Shadow Wisps",
        description: "Dark smoky violet-black wisps that curl away behind movement.",
        style: {
            color: "#5a3a7a", colorOverLife: true, endColor: "#0a0610", fadeStartPct: 40,
            renderMode: "billboard", shape: "wisp", blendMode: "alpha", opacity: 165,
            size: 14, sizeJitter: 35, growthPct: 170,
            ratePerSec: 18, trailPerTile: 14,
            lifetime: 1.5, lifetimeJitter: 35,
            velocity: [0, -0.3, 0], velocitySpread: [0.15, 0.1, 0.15],
            gravity: -0.2, drag: 1.2, turbulence: 0.8,
        },
    },
    {
        id: "blood-siphon",
        name: "Blood Siphon",
        description: "Deep crimson droplets that drift, then fall away.",
        style: {
            color: "#d0102a", colorOverLife: true, endColor: "#4a0008", fadeStartPct: 55,
            renderMode: "billboard", shape: "droplet", blendMode: "alpha", opacity: 220,
            size: 4, sizeJitter: 35, growthPct: 85,
            ratePerSec: 14, trailPerTile: 8,
            lifetime: 1.1, lifetimeJitter: 35,
            velocity: [0, -0.4, 0], velocitySpread: [0.2, 0.15, 0.2],
            gravity: 1.4, drag: 1.0, turbulence: 0.25,
        },
    },
    {
        id: "soul-necro-wisps",
        name: "Soul Necro Wisps",
        description: "Ghostly teal-green wisps that rise and fade like lost souls.",
        style: {
            color: "#7affd0", colorOverLife: true, endColor: "#0e5a4a", fadeStartPct: 45,
            renderMode: "billboard", shape: "wisp", blendMode: "additive", opacity: 175,
            size: 12, sizeJitter: 35, growthPct: 150,
            ratePerSec: 16, trailPerTile: 12,
            lifetime: 1.6, lifetimeJitter: 35,
            velocity: [0, -0.45, 0], velocitySpread: [0.15, 0.1, 0.15],
            gravity: -0.3, drag: 1.2, turbulence: 0.9,
        },
    },
    {
        id: "saradomin-holy-aura",
        name: "Saradomin Holy Aura",
        description: "Crisp golden-white sparkles rising around the item.",
        style: {
            color: "#ffffff", colorOverLife: true, endColor: "#ffc840", fadeStartPct: 50,
            renderMode: "billboard", shape: "star", blendMode: "additive", opacity: 235,
            size: 7, sizeJitter: 45, growthPct: 80,
            ratePerSec: 16, trailPerTile: 8,
            lifetime: 1.1, lifetimeJitter: 35,
            velocity: [0, -0.5, 0], velocitySpread: [0.25, 0.15, 0.25],
            gravity: -0.2, drag: 1.0, turbulence: 0.35,
        },
    },
    {
        id: "guthix-nature-petals",
        name: "Guthix Nature Petals",
        description: "Emerald and gold leaves that flutter down and drift.",
        style: {
            color: "#6fe05a", colorOverLife: true, endColor: "#c8a83a", fadeStartPct: 60,
            renderMode: "billboard", shape: "petal", blendMode: "alpha", opacity: 215,
            size: 6, sizeJitter: 35, growthPct: 100,
            ratePerSec: 10, trailPerTile: 6,
            lifetime: 2.0, lifetimeJitter: 30,
            velocity: [0, -0.2, 0], velocitySpread: [0.3, 0.1, 0.3],
            gravity: 0.5, drag: 1.6, turbulence: 1.1,
        },
    },
    {
        id: "zamorak-hellfire",
        name: "Zamorak Hellfire",
        description: "Fierce dark-red and scarlet flames that flick upward.",
        style: {
            color: "#ff3a1a", colorOverLife: true, endColor: "#3a0000", fadeStartPct: 45,
            renderMode: "billboard", shape: "flame", blendMode: "additive", opacity: 225,
            size: 11, sizeJitter: 30, growthPct: 60,
            ratePerSec: 32, trailPerTile: 12,
            lifetime: 0.65, lifetimeJitter: 30,
            velocity: [0, -1.0, 0], velocitySpread: [0.12, 0.15, 0.12],
            gravity: -0.9, drag: 1.4, turbulence: 0.35,
        },
    },
    {
        id: "toxic-venom-mist",
        name: "Toxic Venom Mist",
        description: "Eerie dark-green venom clouds that bubble up and linger.",
        style: {
            color: "#5ad02a", colorOverLife: true, endColor: "#0f2a06", fadeStartPct: 40,
            renderMode: "billboard", shape: "smoke", blendMode: "alpha", opacity: 140,
            size: 19, sizeJitter: 40, growthPct: 230,
            ratePerSec: 22, trailPerTile: 14,
            lifetime: 1.7, lifetimeJitter: 35,
            velocity: [0, -0.3, 0], velocitySpread: [0.18, 0.12, 0.18],
            gravity: -0.15, drag: 1.3, turbulence: 0.6,
        },
    },
    {
        id: "abyssal-whip-sparks",
        name: "Abyssal Whip Sparks",
        description: "Sharp red-white crackle sparks that flick out and fall.",
        style: {
            color: "#ffe0d0", colorOverLife: true, endColor: "#c01010", fadeStartPct: 50,
            renderMode: "billboard", shape: "spark", blendMode: "additive", opacity: 255,
            size: 3, sizeJitter: 40, growthPct: 60,
            ratePerSec: 24, trailPerTile: 10,
            lifetime: 0.6, lifetimeJitter: 45,
            velocity: [0, -1.2, 0], velocitySpread: [0.7, 0.5, 0.7],
            gravity: 3.2, drag: 0.8, turbulence: 0.15,
        },
    },
    {
        id: "crystal-prifddinas",
        name: "Crystal Prifddinas",
        description: "Shimmering pale cyan-white crystal glints that hang in the air.",
        style: {
            color: "#f0ffff", colorOverLife: true, endColor: "#7fe0f0", fadeStartPct: 55,
            renderMode: "billboard", shape: "star", blendMode: "additive", opacity: 220,
            size: 6, sizeJitter: 45, growthPct: 75,
            ratePerSec: 14, trailPerTile: 8,
            lifetime: 1.3, lifetimeJitter: 35,
            velocity: [0, -0.15, 0], velocitySpread: [0.2, 0.12, 0.2],
            gravity: -0.05, drag: 1.8, turbulence: 0.5,
        },
    },
    {
        id: "slayer-skulls",
        name: "Slayer Skulls",
        description: "Subtle crimson-white ghostly skulls that rise and fade.",
        style: {
            color: "#f4e8e0", colorOverLife: true, endColor: "#a0101a", fadeStartPct: 45,
            renderMode: "billboard", shape: "skull", blendMode: "alpha", opacity: 190,
            size: 7, sizeJitter: 25, growthPct: 110,
            ratePerSec: 6, trailPerTile: 4,
            lifetime: 1.6, lifetimeJitter: 30,
            velocity: [0, -0.4, 0], velocitySpread: [0.12, 0.08, 0.12],
            gravity: -0.15, drag: 1.4, turbulence: 0.35,
        },
    },
    {
        id: "storm-lightning",
        name: "Storm Lightning",
        description: "Bright cyan-white electric arcs that crackle for a moment.",
        style: {
            color: "#e8ffff", colorOverLife: true, endColor: "#3aa8ff", fadeStartPct: 35,
            renderMode: "billboard", shape: "lightning", blendMode: "additive", opacity: 245,
            size: 10, sizeJitter: 35, growthPct: 100,
            ratePerSec: 12, trailPerTile: 6,
            lifetime: 0.3, lifetimeJitter: 40,
            velocity: [0, 0, 0], velocitySpread: [0.1, 0.1, 0.1],
            gravity: 0, drag: 2.0, turbulence: 0.2,
        },
    },
    {
        id: "golden-max-shimmer",
        name: "Golden Max Shimmer",
        description: "Tight, crisp gold-white luminous motes, like a max cape's glint.",
        style: {
            color: "#fff6c8", colorOverLife: true, endColor: "#e0a020", fadeStartPct: 50,
            renderMode: "billboard", shape: "default", blendMode: "additive", opacity: 215,
            size: 5, sizeJitter: 35, growthPct: 90,
            ratePerSec: 24, trailPerTile: 10,
            lifetime: 1.0, lifetimeJitter: 35,
            velocity: [0, -0.35, 0], velocitySpread: [0.15, 0.12, 0.15],
            gravity: -0.15, drag: 1.5, turbulence: 0.4,
        },
    },
    {
        id: "divine-ring-pulse",
        name: "Divine Ring Pulse",
        description: "Soft golden rings that expand outward and fade.",
        style: {
            color: "#fff0a0", colorOverLife: true, endColor: "#ffb020", fadeStartPct: 30,
            renderMode: "billboard", shape: "ring", blendMode: "additive", opacity: 170,
            size: 8, sizeJitter: 15, growthPct: 320,
            ratePerSec: 3, trailPerTile: 0,
            lifetime: 1.2, lifetimeJitter: 15,
            velocity: [0, 0, 0], velocitySpread: [0, 0, 0],
            gravity: 0, drag: 2.0, turbulence: 0,
        },
    },
];

/** A copy of `profile` with a preset's look applied; identity, gender and emitters are kept. */
export function applyParticleStylePreset(profile: ParticleProfile, preset: ParticleStylePreset): ParticleProfile {
    return {
        ...profile,
        ...preset.style,
        velocity: [...preset.style.velocity],
        velocitySpread: [...preset.style.velocitySpread],
    };
}

/**
 * A cape effect decoded from the RS3 build-952 cache (server/data/definitions/rs3-particle-presets.json), served at
 * /api/rs3-particle-presets. Each layer is the converted look of one RS3 emitter on the cape.
 */
export interface Rs3ParticlePreset {
    id: string;
    name: string;
    rs3ItemId: number;
    rs3EmitterIds: number[];
    layers: ParticleStylePreset[];
}

/** Reads /api/rs3-particle-presets; bad presets and layers are dropped and every field is clamped. */
export function readRs3ParticlePresets(value: unknown): Rs3ParticlePreset[] {
    if (!isObject(value) || !Array.isArray(value.presets)) return [];
    const presets: Rs3ParticlePreset[] = [];
    for (const raw of value.presets) {
        if (!isObject(raw) || typeof raw.id !== "string" || typeof raw.name !== "string" || !Array.isArray(raw.layers)) continue;
        const layers: ParticleStylePreset[] = [];
        for (const layer of raw.layers.slice(0, PARTICLE_LIMITS.profilesPerItem)) {
            if (!isObject(layer)) continue;
            const profile = sanitizeProfile({ ...layer, id: "rs3" });
            if (!profile) continue;
            const { id: _id, name: _name, enabled: _enabled, gender: _gender, emitters: _emitters, ...style } = profile;
            const name = typeof layer.name === "string" && layer.name.trim() ? layer.name.trim() : `${raw.name} layer ${layers.length + 1}`;
            layers.push({ id: `${raw.id}-${layers.length}`, name: name.slice(0, PARTICLE_LIMITS.nameLength), description: "", style });
        }
        if (!layers.length) continue;
        presets.push({
            id: raw.id,
            name: raw.name.slice(0, PARTICLE_LIMITS.nameLength),
            rs3ItemId: Number.isInteger(raw.rs3ItemId) ? raw.rs3ItemId : 0,
            rs3EmitterIds: Array.isArray(raw.rs3EmitterIds) ? raw.rs3EmitterIds.filter((id: unknown) => Number.isInteger(id)) : [],
            layers,
        });
    }
    return presets;
}
