/**
 * Vertex-pinned particle emitters: resolving a profile's item-model vertices to the merged player
 * mesh, and sampling those vertices in world space each frame exactly where the player shader
 * draws them.
 *
 * Placement mirrors player.vert.glsl (and actor.wgsl.ts):
 *   pos   = pose(rest)                                  (label matrix, or the CPU-animated model)
 *   pos   = vec4(pos, 1) * rotationY(rot * TAU / 2048)  =>  x' = x cos + z sin, z' = -x sin + z cos
 *   pos  += (tilePos.x, 0, tilePos.y)                   (fine units inside the map square)
 *   pos.y -= footprint height; pos.y += u_modelYOffset; pos.y -= elevation
 *   world = pos / 128 + (mapPos.x * 64, 0, mapPos.y * 64)
 * Map-square offset plus tilePos equals the player's absolute fine position, so the CPU form is
 * world = ((px + x') / 128, groundY + (y + yOffset - elevation) / 128, (pz + z') / 128), with
 * groundY the footprint height in tiles (Y down).
 */
import type { ParticleProfile } from "../../custom/particles/particleTypes";
import type { Model } from "../../rs/model/Model";
import type { ModelData } from "../../rs/model/ModelData";
import { POSE_FLOATS_PER_LABEL } from "../player/LabelPose";
import type { ParticleSystem } from "./ParticleSystem";

/** One profile's emitter vertices on one worn item, as indices into the merged player model. */
export interface ResolvedParticleEmitter {
    itemId: number;
    profileId: string;
    profile: ParticleProfile;
    /** Deduplicated, in-range merged vertex indices. */
    mergedVertexIndices: Int32Array;
    /** Animation label (vertex skin) of each merged vertex, -1 = unlabelled (never posed). */
    vertexLabels: Int16Array;
}

/** A source model of a player merge: which worn item and model id it came from. */
export interface ParticleMergeSource {
    model: ModelData;
    itemId: number;
    modelId: number;
}

/** Where a player is drawn this frame (see the file comment). */
export interface EmitterPlacement {
    /** Absolute fine world X (tiles * 128). */
    x: number;
    /** Absolute fine world Z (the ECS "y" axis, tiles * 128). */
    z: number;
    /** 0..2047 OSRS rotation, as the shader receives it. */
    rotation: number;
    /** Footprint ground height in tiles, Y down. */
    groundY: number;
    /** u_modelYOffset in model units. */
    modelYOffset: number;
    /** Elevation in model units (0 for players). */
    elevation: number;
}

const RS_TO_RADIANS = (Math.PI * 2) / 2048;

/**
 * Resolves the profiles of each worn item onto the merged model. `profilesFor(itemId)` returns the
 * profiles for the player's gender; `vertexMaps` is ModelData.merge's `vertexMapsOut`.
 */
export function resolveParticleEmitters(
    merged: ModelData,
    sources: readonly ParticleMergeSource[],
    vertexMaps: Map<ModelData, Int32Array>,
    profilesFor: (itemId: number) => readonly ParticleProfile[],
): ResolvedParticleEmitter[] | undefined {
    const items = new Set<number>();
    for (const source of sources) items.add(source.itemId);
    let out: ResolvedParticleEmitter[] | undefined;
    const vertexCount = merged.verticesCount | 0;
    for (const itemId of items) {
        const profiles = profilesFor(itemId);
        for (const profile of profiles) {
            const seen = new Set<number>();
            const indices: number[] = [];
            for (const emitter of profile.emitters) {
                for (const source of sources) {
                    if (source.itemId !== itemId || source.modelId !== emitter.modelId) continue;
                    const map = vertexMaps.get(source.model);
                    if (!map) continue;
                    for (const local of emitter.vertexIndices) {
                        if (!Number.isInteger(local) || local < 0 || local >= map.length) continue;
                        const v = map[local];
                        if (v < 0 || v >= vertexCount || seen.has(v)) continue;
                        seen.add(v);
                        indices.push(v);
                    }
                }
            }
            if (indices.length === 0) continue;
            const mergedVertexIndices = Int32Array.from(indices);
            const vertexLabels = new Int16Array(indices.length);
            for (let i = 0; i < indices.length; i++) vertexLabels[i] = merged.vertexSkins?.[indices[i]] ?? -1;
            (out ??= []).push({ itemId, profileId: profile.id, profile, mergedVertexIndices, vertexLabels });
        }
    }
    return out;
}

/**
 * Writes the emitter's model-space points (x, y, z per vertex) into `out` from `outOffset` and
 * returns how many were written. The CPU path reads `animatedModel` (posed and re-centred as drawn);
 * the GPU path moves the rest vertex by its label's row-major 3x4 matrix, as the shader does; with
 * neither, the rest pose. Allocation free.
 */
export function sampleEmitterLocalPoints(
    emitter: ResolvedParticleEmitter,
    restModel: Model,
    animatedModel: Model | undefined,
    poseMatrices: Float32Array | undefined,
    out: Float32Array,
    outOffset = 0,
): number {
    const indices = emitter.mergedVertexIndices;
    const n = Math.min(indices.length, Math.floor((out.length - outOffset) / 3));
    const src = animatedModel ?? restModel;
    const vx = src.verticesX;
    const vy = src.verticesY;
    const vz = src.verticesZ;
    for (let i = 0; i < n; i++) {
        const v = indices[i];
        const o = outOffset + i * 3;
        if (v >= src.verticesCount) {
            out[o] = out[o + 1] = out[o + 2] = 0;
            continue;
        }
        const x = vx[v];
        const y = vy[v];
        const z = vz[v];
        const label = animatedModel ? -1 : emitter.vertexLabels[i];
        const m = label * POSE_FLOATS_PER_LABEL;
        if (poseMatrices && label >= 0 && m + POSE_FLOATS_PER_LABEL <= poseMatrices.length) {
            out[o] = poseMatrices[m] * x + poseMatrices[m + 1] * y + poseMatrices[m + 2] * z + poseMatrices[m + 3];
            out[o + 1] = poseMatrices[m + 4] * x + poseMatrices[m + 5] * y + poseMatrices[m + 6] * z + poseMatrices[m + 7];
            out[o + 2] = poseMatrices[m + 8] * x + poseMatrices[m + 9] * y + poseMatrices[m + 10] * z + poseMatrices[m + 11];
        } else {
            out[o] = x;
            out[o + 1] = y;
            out[o + 2] = z;
        }
    }
    return n;
}

/** Moves `count` model-space points from `local` to world space in `out` (may be the same array). */
export function placeLocalPoints(
    local: Float32Array,
    count: number,
    placement: EmitterPlacement,
    out: Float32Array,
    localOffset = 0,
): number {
    const n = Math.min(count, Math.floor((local.length - localOffset) / 3), Math.floor(out.length / 3));
    const angle = (placement.rotation & 2047) * RS_TO_RADIANS;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const yBase = placement.modelYOffset - placement.elevation;
    for (let i = 0; i < n; i++) {
        const li = localOffset + i * 3;
        const x = local[li];
        const y = local[li + 1];
        const z = local[li + 2];
        const o = i * 3;
        out[o] = (placement.x + x * c + z * s) / 128;
        out[o + 1] = placement.groundY + (y + yBase) / 128;
        out[o + 2] = (placement.z - x * s + z * c) / 128;
    }
    return n;
}

/** Samples one emitter straight to world space (x, y, z per point in `outPoints`). */
export function sampleEmitterWorldPoints(
    binding: ResolvedParticleEmitter,
    restModel: Model,
    animatedModel: Model | undefined,
    poseMatrices: Float32Array | undefined,
    placement: EmitterPlacement,
    outPoints: Float32Array,
): number {
    const n = sampleEmitterLocalPoints(binding, restModel, animatedModel, poseMatrices, outPoints, 0);
    return placeLocalPoints(outPoints, n, placement, outPoints, 0);
}

/** Each emitter's model-space points on a CPU-posed model, for caching beside its geometry. */
export function computeEmitterLocalPoints(
    emitters: readonly ResolvedParticleEmitter[],
    restModel: Model,
    animatedModel: Model,
): Float32Array[] {
    const out: Float32Array[] = [];
    for (const emitter of emitters) {
        const points = new Float32Array(emitter.mergedVertexIndices.length * 3);
        sampleEmitterLocalPoints(emitter, restModel, animatedModel, undefined, points, 0);
        out.push(points);
    }
    return out;
}

/** What a renderer knows about one drawn player's pose this frame. */
export interface PlayerParticleSource {
    emitters: readonly ResolvedParticleEmitter[];
    restModel: Model;
    /** GPU label pose of this frame. */
    matrices?: Float32Array;
    /** CPU-posed model-space points, one array per emitter (computeEmitterLocalPoints). */
    localPoints?: readonly Float32Array[];
}

/**
 * Per-frame emission for both renderers: samples each player's emitters into a reused scratch
 * buffer, feeds the ParticleSystem, and prunes the history of owners not seen this frame.
 */
export class PlayerParticleEmission {
    private scratch = new Float32Array(3 * 256);
    private readonly active = new Set<string>();
    private readonly ownerKeys = new Map<number, Map<number, string>>();

    emit(
        system: ParticleSystem,
        ownerId: number,
        source: PlayerParticleSource,
        placement: EmitterPlacement,
        dtSec: number,
        quality = 1,
    ): void {
        const emitters = source.emitters;
        for (let e = 0; e < emitters.length; e++) {
            const emitter = emitters[e];
            const count = emitter.mergedVertexIndices.length;
            if (count === 0) continue;
            if (this.scratch.length < count * 3) this.scratch = new Float32Array(count * 3 * 2);
            const scratch = this.scratch;
            const local = source.localPoints?.[e];
            const n = local && local.length >= count * 3
                ? placeLocalPoints(local, count, placement, scratch)
                : placeLocalPoints(
                      scratch,
                      sampleEmitterLocalPoints(emitter, source.restModel, undefined, source.matrices, scratch, 0),
                      placement,
                      scratch,
                  );
            const owner = this.ownerKey(ownerId, emitter.itemId);
            this.active.add(owner);
            system.emitFromPoints(
                owner,
                emitter.profile,
                scratch,
                n,
                dtSec,
                quality,
                placement.groundY,
                (placement.rotation & 2047) * RS_TO_RADIANS,
            );
        }
    }

    /** Forgets emitters not seen since the last call (call once per frame, after every emit). */
    finishFrame(system: ParticleSystem): void {
        system.pruneStaleOwners(this.active);
        this.active.clear();
        if (this.ownerKeys.size > 4096) this.ownerKeys.clear();
    }

    clear(): void {
        this.active.clear();
        this.ownerKeys.clear();
    }

    private ownerKey(ownerId: number, itemId: number): string {
        let byItem = this.ownerKeys.get(ownerId);
        if (!byItem) this.ownerKeys.set(ownerId, (byItem = new Map()));
        let key = byItem.get(itemId);
        if (key === undefined) byItem.set(itemId, (key = `${ownerId}:${itemId}`));
        return key;
    }
}
