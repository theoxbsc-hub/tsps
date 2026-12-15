/**
 * World-space particle simulator for vertex-pinned item particles.
 *
 * Coordinates match the game's world space: 1 unit = 1 tile, X east, Z south, Y down-positive
 * (negative Y = up). `ParticleProfile.size` is in model units; `size / 128` is the world radius.
 *
 * Storage is a fixed-capacity struct-of-arrays pool: no per-particle objects, and expired particles
 * are swap-removed so live particles are always indices [0, count).
 *
 * Per frame, in this order:
 *   1. step(dt)                     — age, move and recolour what is already alive;
 *   2. emitFromPoints(...)          — once per (owner, profile) with that frame's world points;
 *   3. packInstances(...) per pass  — one instanced draw per (renderMode, blendMode).
 * Particles born during the frame get a sub-frame age, so emission stays smooth at any frame rate.
 */
import { hexToRgb01, type ParticleBlendMode, type ParticleProfile, type ParticleRenderMode } from "../../custom/particles/particleTypes";
import type { ParticleRenderSettings } from "../../game/plugins/particles/ParticlesPlugin";
import { SHAPE_TO_CELL } from "./ParticleAtlas";

export const PARTICLE_BLEND_ADDITIVE = 0;
export const PARTICLE_BLEND_ALPHA = 1;
export const PARTICLE_RENDER_BILLBOARD = 0;
export const PARTICLE_RENDER_MODEL3D = 1;

/** Floats per packed instance: x, y, z, size (world radius), r, g, b, a (0..1), cell, rotation (rad). */
export const PARTICLE_INSTANCE_STRIDE = 10;

/** An emitter point that moves further than this in one frame teleported: no streak is drawn. */
export const TRAIL_TELEPORT_DISTANCE = 3;
/** Particles as before the Item Particles plugin existed: used while it is not registered. */
export const DEFAULT_PARTICLE_SETTINGS: Readonly<ParticleRenderSettings> = Object.freeze({
    enabled: true,
    qualityScale: 1,
    showSelf: true,
    showOtherPlayers: true,
});
/** Emitter-centre speed (tiles/sec) at or below which an owner counts as standing still. */
export const MOVE_SPEED_IDLE = 0.35;
/** Emitter-centre speed (tiles/sec) at or above which an owner counts as fully moving (walk is 1.67). */
export const MOVE_SPEED_FULL = 1.5;
/** How fast the idle <-> moving blend follows the target (per second; ~0.15 s to settle most of the way). */
const MOVE_BLEND_RATE = 8;
/** Fraction of life spent fading in (Hermite smoothstep), so new particles never pop. */
export const PARTICLE_FADE_IN = 0.1;
const SPIN_SOFT = 0;
const SPIN_UPRIGHT = 1;
const SPIN_CRYSTAL = 2;
const UPRIGHT_SHAPES: ReadonlySet<string> = new Set(["flame", "droplet", "skull", "lightning"]);
const SOFT_SHAPES: ReadonlySet<string> = new Set(["default", "smoke", "halo", "wisp"]);

/** Spin family for a profile: soft clouds, upright directional sprites, or crystals / 3D models. */
function spinStyle(profile: ParticleProfile): number {
    if (profile.renderMode === "model3d") return SPIN_CRYSTAL;
    if (UPRIGHT_SHAPES.has(profile.shape)) return SPIN_UPRIGHT;
    if (SOFT_SHAPES.has(profile.shape)) return SPIN_SOFT;
    return SPIN_CRYSTAL;
}

/** Upper bound on particles one emitFromPoints call may spawn. */
export const MAX_SPAWN_PER_CALL = 1024;

export const DEFAULT_MAX_PARTICLES = 6144;
/** How far above its floor (tiles) a particle rests, so its centre never meets the terrain. */
export const PARTICLE_FLOOR_OFFSET = 0.03;
/** Horizontal slow-down (per second) of a particle sliding along its floor. */
const FLOOR_FRICTION = 2.5;

export const blendModeCode = (mode: ParticleBlendMode): number => (mode === "alpha" ? PARTICLE_BLEND_ALPHA : PARTICLE_BLEND_ADDITIVE);
export const renderModeCode = (mode: ParticleRenderMode): number => (mode === "model3d" ? PARTICLE_RENDER_MODEL3D : PARTICLE_RENDER_BILLBOARD);

interface EmitterState {
    owner: string;
    /** Fraction of a particle carried over by time-based emission. */
    timeCarry: number;
    /** Round-robin cursor over the points for time-based emission. */
    cursor: number;
    /** Per-point fraction of a particle carried over by trail emission. */
    trailCarry: Float32Array;
    prev: Float32Array;
    prevCount: number;
    hasPrev: boolean;
    /** Average X/Z of the last call's points: idle sway barely moves it, walking moves it at walk speed. */
    prevCenterX: number;
    prevCenterZ: number;
    hasCenter: boolean;
    /** 0 = standing still, 1 = walking/running; eased so starting or stopping never pops. */
    moveBlend: number;
    color: string;
    endColor: string;
    rgb0: [number, number, number];
    rgb1: [number, number, number];
}

export interface ParticleSystemOptions {
    maxParticles?: number;
    /** Seed of the internal PRNG; the same seed and inputs give the same particles. */
    seed?: number;
}

export class ParticleSystem {
    readonly capacity: number;
    /** Live particles occupy indices [0, count). */
    count = 0;

    // Render-facing state (current values, refreshed by step and on spawn).
    readonly posX: Float32Array;
    readonly posY: Float32Array;
    readonly posZ: Float32Array;
    /** Current world radius in tiles. */
    readonly size: Float32Array;
    readonly r: Float32Array;
    readonly g: Float32Array;
    readonly b: Float32Array;
    /** Current alpha 0..1 (opacity × fade). */
    readonly a: Float32Array;
    readonly rotation: Float32Array;
    readonly cellIndex: Uint8Array;
    readonly blendMode: Uint8Array;
    readonly renderMode: Uint8Array;

    // Simulation state.
    readonly velX: Float32Array;
    readonly velY: Float32Array;
    readonly velZ: Float32Array;
    readonly age: Float32Array;
    readonly life: Float32Array;
    private readonly size0: Float32Array;
    private readonly size1: Float32Array;
    private readonly r0: Float32Array;
    private readonly g0: Float32Array;
    private readonly b0: Float32Array;
    private readonly r1: Float32Array;
    private readonly g1: Float32Array;
    private readonly b1: Float32Array;
    private readonly opacity: Float32Array;
    private readonly fadeStart: Float32Array;
    private readonly gravity: Float32Array;
    private readonly drag: Float32Array;
    private readonly turbulence: Float32Array;
    private readonly phase: Float32Array;
    private readonly spin: Float32Array;
    /** Ground height in tiles (Y down) each particle may not sink below; Infinity = no floor. */
    readonly floorY: Float32Array;

    /** Every per-particle Float32Array, for swap-remove. */
    private readonly floatArrays: Float32Array[];
    private readonly emitters = new Map<string, EmitterState>();
    private rng: number;

    constructor(options: ParticleSystemOptions = {}) {
        const n = Math.max(1, Math.floor(options.maxParticles ?? DEFAULT_MAX_PARTICLES));
        this.capacity = n;
        const f = () => new Float32Array(n);
        this.posX = f(); this.posY = f(); this.posZ = f();
        this.size = f(); this.r = f(); this.g = f(); this.b = f(); this.a = f();
        this.rotation = f();
        this.cellIndex = new Uint8Array(n);
        this.blendMode = new Uint8Array(n);
        this.renderMode = new Uint8Array(n);
        this.velX = f(); this.velY = f(); this.velZ = f();
        this.age = f(); this.life = f();
        this.size0 = f(); this.size1 = f();
        this.r0 = f(); this.g0 = f(); this.b0 = f();
        this.r1 = f(); this.g1 = f(); this.b1 = f();
        this.opacity = f(); this.fadeStart = f();
        this.gravity = f(); this.drag = f(); this.turbulence = f();
        this.phase = f(); this.spin = f();
        this.floorY = f();
        this.rng = (options.seed ?? 0x9e3779b9) >>> 0;
        this.floatArrays = [
            this.posX, this.posY, this.posZ, this.size, this.r, this.g, this.b, this.a, this.rotation,
            this.velX, this.velY, this.velZ, this.age, this.life, this.size0, this.size1,
            this.r0, this.g0, this.b0, this.r1, this.g1, this.b1, this.opacity, this.fadeStart,
            this.gravity, this.drag, this.turbulence, this.phase, this.spin, this.floorY,
        ];
    }

    /** Number of tracked (owner, profile) emitters. */
    get emitterCount(): number {
        return this.emitters.size;
    }

    /** mulberry32: deterministic, allocation-free. */
    private random(): number {
        let t = (this.rng = (this.rng + 0x6d2b79f5) >>> 0);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    private signed(): number {
        return this.random() * 2 - 1;
    }

    private emitterFor(ownerKey: string, profile: ParticleProfile, pointCount: number): EmitterState {
        const key = `${ownerKey}\u0000${profile.id}`;
        let state = this.emitters.get(key);
        if (!state) {
            state = {
                owner: ownerKey,
                timeCarry: 0,
                cursor: 0,
                trailCarry: new Float32Array(pointCount),
                prev: new Float32Array(pointCount * 3),
                prevCount: pointCount,
                hasPrev: false,
                prevCenterX: 0,
                prevCenterZ: 0,
                hasCenter: false,
                moveBlend: 0,
                color: "",
                endColor: "",
                rgb0: [1, 1, 1],
                rgb1: [1, 1, 1],
            };
            this.emitters.set(key, state);
        }
        if (state.prevCount !== pointCount) {
            // The bound vertices changed (new gear, new profile): restart the trail history.
            if (state.prev.length < pointCount * 3) {
                state.prev = new Float32Array(pointCount * 3);
                state.trailCarry = new Float32Array(pointCount);
            } else {
                state.trailCarry.fill(0);
            }
            state.prevCount = pointCount;
            state.hasPrev = false;
            state.hasCenter = false;
        }
        if (state.color !== profile.color) {
            state.color = profile.color;
            state.rgb0 = hexToRgb01(profile.color);
        }
        if (state.endColor !== profile.endColor) {
            state.endColor = profile.endColor;
            state.rgb1 = hexToRgb01(profile.endColor);
        }
        return state;
    }

    /**
     * Emits particles for one (owner, profile) from this frame's world-space emitter points
     * (`worldPoints` = x0, y0, z0, x1, ...). Time emission spawns `ratePerSec * dt * qualityScale`
     * particles spread round-robin over the points; trail emission spawns `trailPerTile` per tile each
     * point moved since the previous call, along its path, unless it jumped more than 3 tiles.
     * The profile's idle/moving percentages scale rate, size, opacity and lifetime by how fast the points'
     * centre moves (eased; see MOVE_SPEED_IDLE / MOVE_SPEED_FULL). Trail particles use the moving look.
     * `floorY` (tiles, Y down) is the ground under the owner: particles rest on it instead of
     * sinking into the terrain. Omitted or non-finite = no floor.
     * `facingRad` is the owner's heading: the profile's horizontal velocity (X, Z) is rotated by it
     * exactly as placeLocalPoints rotates model points, so +Z drifts behind a player whichever way
     * they face. 0 = world axes.
     */
    emitFromPoints(
        ownerKey: string,
        profile: ParticleProfile,
        worldPoints: Float32Array,
        pointCount: number,
        dtSec: number,
        qualityScale = 1,
        floorY = Infinity,
        facingRad = 0,
    ): void {
        const floor = Number.isFinite(floorY) ? floorY : Infinity;
        const facing = Number.isFinite(facingRad) ? facingRad : 0;
        const fc = facing === 0 ? 1 : Math.cos(facing);
        const fs = facing === 0 ? 0 : Math.sin(facing);
        pointCount = Math.min(pointCount | 0, Math.floor(worldPoints.length / 3));
        if (pointCount <= 0) return;
        const state = this.emitterFor(ownerKey, profile, pointCount);
        const dt = dtSec > 0 && Number.isFinite(dtSec) ? Math.min(dtSec, 0.25) : 0;
        const quality = Math.max(0, Math.min(4, Number.isFinite(qualityScale) ? qualityScale : 1));
        let budget = MAX_SPAWN_PER_CALL;

        // Idle <-> moving: the speed of the points' centre eases moveBlend toward 0 (still) or 1 (moving).
        let cx = 0, cz = 0;
        for (let p = 0; p < pointCount; p++) {
            cx += worldPoints[p * 3];
            cz += worldPoints[p * 3 + 2];
        }
        cx /= pointCount;
        cz /= pointCount;
        if (dt > 0 && state.hasCenter) {
            const horizDist = Math.hypot(cx - state.prevCenterX, cz - state.prevCenterZ);
            if (horizDist <= TRAIL_TELEPORT_DISTANCE && Number.isFinite(horizDist)) {
                const speed = horizDist / dt;
                const target = Math.min(1, Math.max(0, (speed - MOVE_SPEED_IDLE) / (MOVE_SPEED_FULL - MOVE_SPEED_IDLE)));
                state.moveBlend += (target - state.moveBlend) * (1 - Math.exp(-dt * MOVE_BLEND_RATE));
            }
        }
        if (Number.isFinite(cx) && Number.isFinite(cz)) {
            state.prevCenterX = cx;
            state.prevCenterZ = cz;
            state.hasCenter = true;
        }
        const move = state.moveBlend;
        const idleSize = (profile.idleSizePct ?? 100) / 100;
        const idleRate = (profile.idleRatePct ?? 100) / 100;
        const movingSize = (profile.movingSizePct ?? 100) / 100;
        const movingOpacity = (profile.movingOpacityPct ?? 100) / 100;
        const idleOpacity = (profile.idleOpacityPct ?? 100) / 100;
        const trailLife = (profile.trailLifetimePct ?? 100) / 100;
        const rateMul = idleRate + (1 - idleRate) * move;
        const sizeMul = idleSize + (movingSize - idleSize) * move;
        const opacityMul = idleOpacity + (movingOpacity - idleOpacity) * move;
        const lifeMul = 1 + (trailLife - 1) * move;

        if (profile.enabled && dt > 0 && profile.ratePerSec > 0 && quality > 0 && rateMul > 0) {
            state.timeCarry += profile.ratePerSec * dt * quality * rateMul;
            let spawns = Math.floor(state.timeCarry);
            state.timeCarry -= spawns;
            spawns = Math.min(spawns, budget);
            budget -= spawns;
            for (let k = 0; k < spawns; k++) {
                const p = state.cursor++ % pointCount;
                const o = p * 3;
                this.spawn(profile, state, worldPoints[o], worldPoints[o + 1], worldPoints[o + 2], this.random() * dt, floor, fc, fs, sizeMul, opacityMul, lifeMul);
            }
            if (state.cursor >= pointCount) state.cursor %= pointCount;
        }

        const perTile = profile.trailPerTile * quality;
        if (state.hasPrev && profile.enabled && perTile > 0) {
            for (let p = 0; p < pointCount; p++) {
                const o = p * 3;
                const x1 = worldPoints[o], y1 = worldPoints[o + 1], z1 = worldPoints[o + 2];
                const x0 = state.prev[o], y0 = state.prev[o + 1], z0 = state.prev[o + 2];
                const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
                const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
                if (dist > TRAIL_TELEPORT_DISTANCE || !Number.isFinite(dist)) {
                    state.trailCarry[p] = 0;
                    continue;
                }
                const want = dist * perTile;
                const carry = state.trailCarry[p];
                let spawns = Math.floor(want + carry);
                state.trailCarry[p] = want + carry - spawns;
                if (spawns > budget) spawns = budget;
                budget -= spawns;
                for (let k = 0; k < spawns; k++) {
                    // Evenly spaced along prev -> curr, continuing last frame's spacing.
                    const t = Math.min(1, (k + 1 - carry) / want);
                    // A point reached at fraction t of the frame was born (1 - t) * dt ago.
                    // Trail particles are only born while moving: they always take the moving look.
                    this.spawn(profile, state, x0 + dx * t, y0 + dy * t, z0 + dz * t, (1 - t) * dt, floor, fc, fs, movingSize, movingOpacity, trailLife);
                }
            }
        }

        state.prev.set(worldPoints.subarray(0, pointCount * 3));
        state.hasPrev = true;
    }

    private spawn(
        profile: ParticleProfile,
        state: EmitterState,
        x: number,
        y: number,
        z: number,
        age: number,
        floorY = Infinity,
        facingCos = 1,
        facingSin = 0,
        sizeMul = 1,
        opacityMul = 1,
        lifeMul = 1,
    ): void {
        if (this.count >= this.capacity) return;
        const i = this.count++;
        const life = Math.max(0.01, profile.lifetime * lifeMul * (1 + this.signed() * (profile.lifetimeJitter / 100)));
        // Base horizontal velocity follows the owner's facing (same rotation as placeLocalPoints);
        // the spread stays symmetric so it needs no rotation.
        const vx0 = profile.velocity[0], vz0 = profile.velocity[2];
        const vx = vx0 * facingCos + vz0 * facingSin + this.signed() * profile.velocitySpread[0];
        const vy = profile.velocity[1] + this.signed() * profile.velocitySpread[1];
        const vz = -vx0 * facingSin + vz0 * facingCos + this.signed() * profile.velocitySpread[2];
        const startSize = Math.max(0, (profile.size / 128) * (1 + this.signed() * (profile.sizeJitter / 100)) * sizeMul);
        const spawnAge = Math.min(age, life * 0.999);
        // Advance the sub-frame age ballistically so a spawn mid-frame sits where it would be now.
        this.posX[i] = x + vx * spawnAge;
        this.posY[i] = y + vy * spawnAge + 0.5 * profile.gravity * spawnAge * spawnAge;
        this.posZ[i] = z + vz * spawnAge;
        this.velX[i] = vx;
        this.velY[i] = vy + profile.gravity * spawnAge;
        this.velZ[i] = vz;
        this.age[i] = spawnAge;
        this.life[i] = life;
        this.size0[i] = startSize;
        this.size1[i] = startSize * (profile.growthPct / 100);
        const [r0, g0, b0] = state.rgb0;
        const [r1, g1, b1] = profile.colorOverLife ? state.rgb1 : state.rgb0;
        this.r0[i] = r0; this.g0[i] = g0; this.b0[i] = b0;
        this.r1[i] = r1; this.g1[i] = g1; this.b1[i] = b1;
        this.opacity[i] = Math.max(0, Math.min(1, (Math.max(0, Math.min(255, profile.opacity)) / 255) * opacityMul));
        this.fadeStart[i] = Math.max(0, Math.min(100, profile.fadeStartPct)) / 100;
        this.gravity[i] = profile.gravity;
        this.drag[i] = profile.drag;
        this.turbulence[i] = profile.turbulence;
        this.phase[i] = this.random() * Math.PI * 2;
        // Shape-aware orientation: soft clouds drift lazily, directional sprites stay upright
        // (flames lick up, droplets fall point-down), crystals and 3D models tumble gently.
        const motion = spinStyle(profile);
        if (motion === SPIN_UPRIGHT) {
            this.spin[i] = this.signed() * 0.15;
            this.rotation[i] = this.signed() * 0.2;
        } else {
            this.spin[i] = this.signed() * (motion === SPIN_SOFT ? 0.35 : 0.9);
            this.rotation[i] = this.random() * Math.PI * 2;
        }
        this.cellIndex[i] = SHAPE_TO_CELL[profile.shape] ?? 0;
        this.blendMode[i] = blendModeCode(profile.blendMode);
        this.renderMode[i] = renderModeCode(profile.renderMode);
        this.floorY[i] = floorY;
        this.restOnFloor(i, 0);
        this.refresh(i);
    }

    /** Recomputes size, colour and alpha from age. */
    private refresh(i: number): void {
        const t = Math.min(1, this.age[i] / this.life[i]);
        this.size[i] = this.size0[i] + (this.size1[i] - this.size0[i]) * t;
        this.r[i] = this.r0[i] + (this.r1[i] - this.r0[i]) * t;
        this.g[i] = this.g0[i] + (this.g1[i] - this.g0[i]) * t;
        this.b[i] = this.b0[i] + (this.b1[i] - this.b0[i]) * t;
        // Hermite smoothstep on both ends: particles bloom in and dissolve out with no pop or kink.
        const fade = this.fadeStart[i];
        const out = t <= fade || fade >= 1 ? 0 : Math.min(1, (t - fade) / (1 - fade));
        const fadeOut = 1 - out * out * (3 - 2 * out);
        const inn = t >= PARTICLE_FADE_IN ? 1 : t / PARTICLE_FADE_IN;
        const fadeIn = inn * inn * (3 - 2 * inn);
        this.a[i] = this.opacity[i] * fadeOut * fadeIn;
    }

    /** Ages, moves and recolours every live particle; removes the expired ones. */
    step(dtSec: number): void {
        const dt = dtSec > 0 && Number.isFinite(dtSec) ? Math.min(dtSec, 0.25) : 0;
        if (dt === 0) return;
        let i = 0;
        while (i < this.count) {
            const age = this.age[i] + dt;
            if (age >= this.life[i]) {
                this.removeAt(i);
                continue;
            }
            this.age[i] = age;
            const damping = Math.exp(-this.drag[i] * dt);
            let vx = this.velX[i] * damping;
            let vy = this.velY[i] * damping + this.gravity[i] * dt;
            let vz = this.velZ[i] * damping;
            this.velX[i] = vx; this.velY[i] = vy; this.velZ[i] = vz;
            const turbulence = this.turbulence[i];
            if (turbulence > 0) {
                // Smooth, deterministic swirl: a slowly rotating horizontal push plus a gentle bob.
                const phase = this.phase[i];
                const angle = phase + age * 2.3 + Math.sin(phase * 1.7 + age * 1.3) * 1.5;
                vx += Math.cos(angle) * turbulence;
                vz += Math.sin(angle) * turbulence;
                vy += Math.sin(phase * 2.1 + age * 3.1) * turbulence * 0.35;
            }
            this.posX[i] += vx * dt;
            this.posY[i] += vy * dt;
            this.posZ[i] += vz * dt;
            this.restOnFloor(i, dt);
            this.rotation[i] += this.spin[i] * dt;
            this.refresh(i);
            i++;
        }
    }

    /**
     * Keeps a particle at least PARTICLE_FLOOR_OFFSET above its floor (Y down: larger Y is lower).
     * One that reaches the floor loses its downward speed and slides, slowing a little, instead of
     * being cut in half by the terrain's depth.
     */
    private restOnFloor(i: number, dt: number): void {
        const floor = this.floorY[i];
        if (!(floor < Infinity)) return; // no floor (Infinity, or NaN from a bad caller)
        const rest = floor - PARTICLE_FLOOR_OFFSET;
        if (this.posY[i] < rest) return;
        this.posY[i] = rest;
        if (this.velY[i] > 0) this.velY[i] = 0;
        if (dt > 0) {
            const friction = Math.exp(-FLOOR_FRICTION * dt);
            this.velX[i] *= friction;
            this.velZ[i] *= friction;
        }
    }

    private removeAt(i: number): void {
        const last = --this.count;
        if (i === last) return;
        const arrays = this.floatArrays;
        for (let k = 0; k < arrays.length; k++) arrays[k][i] = arrays[k][last];
        this.cellIndex[i] = this.cellIndex[last];
        this.blendMode[i] = this.blendMode[last];
        this.renderMode[i] = this.renderMode[last];
    }

    /**
     * Writes the live particles of one (renderMode, blendMode) pass into `out` as
     * PARTICLE_INSTANCE_STRIDE floats each; returns how many were written (bounded by `out`'s size).
     * Pass -1 for either code to include every mode.
     */
    packInstances(out: Float32Array, renderMode = -1, blendMode = -1): number {
        const max = Math.floor(out.length / PARTICLE_INSTANCE_STRIDE);
        let n = 0;
        for (let i = 0; i < this.count && n < max; i++) {
            if (renderMode >= 0 && this.renderMode[i] !== renderMode) continue;
            if (blendMode >= 0 && this.blendMode[i] !== blendMode) continue;
            if (this.a[i] <= 0 || !(this.size[i] > 0)) continue;
            const o = n++ * PARTICLE_INSTANCE_STRIDE;
            out[o] = this.posX[i];
            out[o + 1] = this.posY[i];
            out[o + 2] = this.posZ[i];
            out[o + 3] = this.size[i];
            out[o + 4] = this.r[i];
            out[o + 5] = this.g[i];
            out[o + 6] = this.b[i];
            out[o + 7] = this.a[i];
            out[o + 8] = this.cellIndex[i];
            out[o + 9] = this.rotation[i];
        }
        return n;
    }

    /** Forgets emitter history (prev points, carries) of owners not in `activeOwnerKeys`. */
    pruneStaleOwners(activeOwnerKeys: Set<string>): void {
        for (const [key, state] of this.emitters) {
            if (!activeOwnerKeys.has(state.owner)) this.emitters.delete(key);
        }
    }

    /** Removes every live particle and every emitter history. */
    clear(): void {
        this.count = 0;
        this.emitters.clear();
    }
}
