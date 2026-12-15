/**
 * Runtime index of item particle profiles. Loaded from `GET /api/particles`; hot-reloaded when the
 * Particle Studio (`/?particles=1`) saves in another tab, over `BroadcastChannel("tsps:particles")`.
 *
 * Renderers and the player model loader read `getProfilesForItem` per equipped item and cache their
 * emitter bindings against `getRevision()`; `subscribe` tells them to drop those caches.
 */
import { fetchContent } from "../../network/serverConnection/contentApi";
import {
    createEmptyParticleDocument,
    type ParticleDocument,
    type ParticleProfile,
    sanitizeParticleDocument,
} from "./particleTypes";

export const PARTICLE_CHANNEL_NAME = "tsps:particles";

type Listener = (revision: number) => void;
type ChannelMessage = { type: "document"; document: unknown };
type Indexed = { male: Map<number, ParticleProfile[]>; female: Map<number, ParticleProfile[]> };

let documentState: ParticleDocument = createEmptyParticleDocument();
let revision = 0;
/** itemId -> enabled profiles with at least one emitter vertex, per player gender. */
let byItem: Indexed = { male: new Map(), female: new Map() };
const listeners = new Set<Listener>();
let channel: BroadcastChannel | null | undefined;
let loading: Promise<ParticleDocument> | undefined;

const EMPTY: readonly ParticleProfile[] = Object.freeze([]);

function index(document: ParticleDocument): Indexed {
    const indexed: Indexed = { male: new Map(), female: new Map() };
    for (const config of Object.values(document.items)) {
        const live = config.profiles.filter(
            (profile) => profile.enabled && profile.emitters.some((emitter) => emitter.vertexIndices.length > 0),
        );
        for (const gender of ["male", "female"] as const) {
            const mine = live.filter((profile) => profile.gender === "both" || profile.gender === gender);
            if (mine.length) indexed[gender].set(config.itemId, mine);
        }
    }
    return indexed;
}

function apply(document: ParticleDocument): void {
    documentState = document;
    byItem = index(document);
    revision++;
    for (const listener of [...listeners]) {
        try {
            listener(revision);
        } catch (error) {
            console.error("[particles] listener failed", error);
        }
    }
}

function ensureChannel(): void {
    if (channel !== undefined) return;
    channel = null;
    if (typeof BroadcastChannel === "undefined") return;
    try {
        channel = new BroadcastChannel(PARTICLE_CHANNEL_NAME);
        channel.onmessage = (event: MessageEvent<ChannelMessage>) => {
            if (event.data?.type === "document") apply(sanitizeParticleDocument(event.data.document));
        };
    } catch {
        channel = null;
    }
}

/**
 * Fetches the document from the connected world. Offline/404 falls back to an empty document (only if
 * nothing newer arrived meanwhile). Concurrent calls share one request.
 */
export function loadParticles(): Promise<ParticleDocument> {
    ensureChannel();
    if (loading) return loading;
    const startRevision = revision;
    loading = fetchContent("/api/particles")
        .then((raw) => sanitizeParticleDocument(raw))
        .catch((error) => {
            console.warn("[particles] /api/particles unavailable; no item particles", error);
            return createEmptyParticleDocument();
        })
        .then((document) => {
            // A Studio broadcast that landed while fetching is newer than this response.
            if (revision === startRevision) apply(document);
            return documentState;
        })
        .finally(() => {
            loading = undefined;
        });
    return loading;
}

/** Replaces the document in this tab (sanitized) without broadcasting. */
export function setParticleDocument(document: unknown): void {
    ensureChannel();
    apply(sanitizeParticleDocument(document));
}

/** For the Studio after a successful save: applies here and live-updates every open game tab. */
export function publishParticleDocument(document: ParticleDocument): void {
    const clean = sanitizeParticleDocument(document);
    ensureChannel();
    apply(clean);
    try {
        channel?.postMessage({ type: "document", document: clean } satisfies ChannelMessage);
    } catch (error) {
        console.warn("[particles] broadcast failed", error);
    }
}

export function getParticleDocument(): ParticleDocument {
    return documentState;
}

/** Bumps on every document change; use it to key cached emitter bindings. */
export function getRevision(): number {
    return revision;
}

/** Profiles that apply to `itemId` for a player of `gender` (0/"male", 1/"female"). O(1) lookup. */
export function getProfilesForItem(itemId: number, gender: "male" | "female" | 0 | 1): readonly ParticleProfile[] {
    return byItem[gender === 1 || gender === "female" ? "female" : "male"].get(itemId) ?? EMPTY;
}

export function hasAnyProfiles(): boolean {
    return byItem.male.size > 0 || byItem.female.size > 0;
}

/** True when `itemId` has a live profile for either gender. */
export function hasItemProfiles(itemId: number): boolean {
    return byItem.male.has(itemId) || byItem.female.has(itemId);
}

/** Called with the new revision after every change; returns an unsubscribe function. */
export function subscribe(listener: Listener): () => void {
    ensureChannel();
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
