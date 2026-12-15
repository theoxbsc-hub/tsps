/**
 * Direct idle-vs-trail values for the Particle Studio. A profile stores a base value plus idle and
 * moving percentages; the Studio shows the two resulting numbers instead (idle size 8, trail size 14)
 * and writes them back so editing one never moves the other.
 */
import { PARTICLE_FIELD_RANGES, type ParticleProfile } from "./particleTypes";

export interface DirectValues {
    /** Start size while standing (OSRS units, 128 = 1 tile). */
    idleSize: number;
    /** Start size while walking/running and of every trail particle. */
    trailSize: number;
    /** Particles/sec while standing; 0 = nothing while standing. */
    idleRate: number;
    /** Opacity 0..255 while standing. */
    idleOpacity: number;
    /** Opacity 0..255 while walking/running and of every trail particle. */
    trailOpacity: number;
    /** Trail particles per tile moved. */
    trailPerTile: number;
    /** Seconds each particle lives while standing. */
    idleLife: number;
    /** Seconds each particle lives while moving = trail length. */
    trailLife: number;
}

const pct = (profile: ParticleProfile, key: keyof ParticleProfile): number => {
    const value = profile[key];
    return typeof value === "number" && Number.isFinite(value) ? value / 100 : 1;
};
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
/** Two decimals keep a stored percentage exact enough that the shown value round-trips. */
const ratio = (part: number, base: number, [min, max]: readonly [number, number]) =>
    clamp(Number(((part / base) * 100).toFixed(2)), min, max);

export function readDirect(profile: ParticleProfile): DirectValues {
    return {
        idleSize: Math.round(profile.size * pct(profile, "idleSizePct")),
        trailSize: Math.round(profile.size * pct(profile, "movingSizePct")),
        idleRate: Math.round(profile.ratePerSec * pct(profile, "idleRatePct")),
        idleOpacity: Math.min(255, Math.round(profile.opacity * pct(profile, "idleOpacityPct"))),
        trailOpacity: Math.min(255, Math.round(profile.opacity * pct(profile, "movingOpacityPct"))),
        trailPerTile: profile.trailPerTile,
        idleLife: profile.lifetime,
        trailLife: Number((profile.lifetime * pct(profile, "trailLifetimePct")).toFixed(2)),
    };
}

/**
 * The profile patch that makes `next` true while every value not in `next` stays as shown. Only the
 * stored fields behind the changed values are rewritten.
 */
export function writeDirect(profile: ParticleProfile, next: Partial<DirectValues>): Partial<ParticleProfile> {
    const v = { ...readDirect(profile), ...next };
    const patch: Partial<ParticleProfile> = {};
    if (next.idleSize !== undefined || next.trailSize !== undefined) {
        const [min, max] = PARTICLE_FIELD_RANGES.size;
        const idle = clamp(Math.round(v.idleSize), 0, max);
        const trail = clamp(Math.round(v.trailSize), 0, max);
        const base = clamp(Math.max(idle, trail), min, max);
        patch.size = base;
        patch.idleSizePct = ratio(idle, base, PARTICLE_FIELD_RANGES.idleSizePct);
        patch.movingSizePct = ratio(trail, base, PARTICLE_FIELD_RANGES.movingSizePct);
    }
    if (next.idleOpacity !== undefined || next.trailOpacity !== undefined) {
        const max = PARTICLE_FIELD_RANGES.opacity[1];
        const idle = clamp(Math.round(v.idleOpacity), 0, max);
        const trail = clamp(Math.round(v.trailOpacity), 0, max);
        const base = clamp(Math.max(idle, trail), 1, max);
        patch.opacity = base;
        patch.idleOpacityPct = ratio(idle, base, PARTICLE_FIELD_RANGES.idleOpacityPct);
        patch.movingOpacityPct = ratio(trail, base, PARTICLE_FIELD_RANGES.movingOpacityPct);
    }
    if (next.idleRate !== undefined) {
        const rate = clamp(Math.round(v.idleRate), ...PARTICLE_FIELD_RANGES.ratePerSec);
        // 0 switches idle off but keeps the stored rate, which still runs while moving.
        if (rate <= 0) {
            patch.idleRatePct = 0;
        } else {
            patch.ratePerSec = rate;
            patch.idleRatePct = 100;
        }
    }
    if (next.trailPerTile !== undefined) {
        patch.trailPerTile = clamp(Math.round(v.trailPerTile), ...PARTICLE_FIELD_RANGES.trailPerTile);
    }
    if (next.idleLife !== undefined || next.trailLife !== undefined) {
        const life = clamp(v.idleLife, ...PARTICLE_FIELD_RANGES.lifetime);
        patch.lifetime = life;
        patch.trailLifetimePct = ratio(v.trailLife, life, PARTICLE_FIELD_RANGES.trailLifetimePct);
    }
    return patch;
}
