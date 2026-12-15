/**
 * Particle Studio, opened at `?particles=1` (`&item=<id>` picks the item).
 *
 * Shows one worn item on the player paperdoll, lets you click its vertices to make them emit
 * particles, and previews the result with the game's own particle simulator. Reads go through the
 * world's content API; Save goes only to the local authoring service, then open game tabs update.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import type { OsrsClient } from "../../game/OsrsClient";
import { applyEditorCustomContent } from "../../game/plugins/editmode/EditorCustomContent";
import { fetchContent, getContentApiBase } from "../../network/serverConnection/contentApi";
import { authoringBase, searchPath } from "../cache-editor/CacheEditorModel";
import { readDirect, writeDirect, type DirectValues } from "./particleDirect";
import { publishParticleDocument } from "./particleRegistry";
import {
    applyParticleStylePreset,
    createDefaultProfile,
    createEmptyParticleDocument,
    createParticleProfileId,
    PARTICLE_FIELD_RANGES,
    PARTICLE_LIMITS,
    PARTICLE_MOTION_STATE_DEFAULT,
    PARTICLE_SPREAD_RANGE,
    PARTICLE_STYLE_PRESETS,
    PARTICLE_VELOCITY_RANGE,
    readRs3ParticlePresets,
    sanitizeParticleDocument,
    type ParticleBlendMode,
    type ParticleDocument,
    type ParticleGender,
    type ParticleProfile,
    type ParticleRenderMode,
    type ParticleShape,
    type Rs3ParticlePreset,
} from "./particleTypes";
import {
    buildParticleScene,
    loadSceneAnimation,
    ParticleViewport,
    type ParticleScene,
    type StudioGender,
    type StudioMotion,
    type StudioViewMode,
    type VertexRef,
    type ViewportOptions,
} from "./ParticleViewport";
import "./ParticleStudio.css";

const QUICK_PICKS: ReadonlyArray<{ id: number; name: string }> = [
    { id: 21295, name: "Infernal cape" },
    { id: 21285, name: "Infernal max cape" },
    { id: 6570, name: "Fire cape" },
    { id: 13342, name: "Max cape" },
];
const DEFAULT_ITEM = 21295;
const IDLE_SEQ = 808;
const WALK_SEQ = 819;
const RUN_SEQ = 824;
/** The pose each motion plays (the circle is run around). */
const MOTION_SEQ: Record<StudioMotion, number> = { idle: IDLE_SEQ, walk: WALK_SEQ, run: RUN_SEQ, circle: RUN_SEQ };
const MOTIONS: ReadonlyArray<{ id: StudioMotion; label: string; title: string }> = [
    { id: "idle", label: "Idle", title: "Stand still on the tile" },
    { id: "walk", label: "Walk", title: "Walk forward at game speed (1 tile per tick) so trails leave a plume" },
    { id: "run", label: "Run", title: "Run forward at game speed (2 tiles per tick)" },
    { id: "circle", label: "Circle", title: "Run a small circle so trails curve" },
];
const AUTHORING_HINT = "This needs the local authoring service; start the server with CACHE_EDITOR_ENABLED=1";

type NumericKey = keyof typeof PARTICLE_FIELD_RANGES;
const STEPS: Record<NumericKey, number> = {
    fadeStartPct: 1, opacity: 1, size: 1, sizeJitter: 1, growthPct: 1, ratePerSec: 1, trailPerTile: 1,
    lifetime: 0.05, lifetimeJitter: 1, gravity: 0.05, drag: 0.1, turbulence: 0.05,
    idleSizePct: 5, idleRatePct: 5, movingSizePct: 5, movingOpacityPct: 5, idleOpacityPct: 5, trailLifetimePct: 5,
};
/** Slider travel for fields whose stored range is wide: dragging stays fine, typing still takes the full range. */
const SLIDER_RANGES: Partial<Record<NumericKey, readonly [number, number]>> = {
    size: [1, 64],
    ratePerSec: [0, 150],
    trailPerTile: [0, 80],
    lifetime: [0.1, 4],
    gravity: [-3, 3],
    drag: [0, 4],
    turbulence: [0, 1.5],
};
/** A direct-value chip: `values` gets the current values and returns the ones to set. */
type DirectChip = { label: string; title: string; values(current: DirectValues): Partial<DirectValues> };
/** One-click standing looks; sizes follow the trail size so a chip suits small sparks and big mist alike. */
const IDLE_CHIPS: ReadonlyArray<DirectChip> = [
    { label: "Off", title: "Nothing while standing still; only the trail shows when moving", values: () => ({ idleRate: 0 }) },
    { label: "Subtle", title: "Few, faint, smaller particles while standing", values: (v) => ({ idleRate: 8, idleOpacity: 120, idleSize: Math.max(1, Math.round(v.trailSize * 0.75)) }) },
    { label: "Normal", title: "A steady glow while standing, the same size as the trail", values: (v) => ({ idleRate: 20, idleOpacity: 200, idleSize: Math.max(1, v.trailSize) }) },
    { label: "Heavy", title: "Dense, bright, larger particles while standing", values: (v) => ({ idleRate: 45, idleOpacity: 240, idleSize: Math.max(1, Math.round(v.trailSize * 1.25)) }) },
];
/** One-click walk/run trails; lengths follow the idle lifetime. */
const TRAIL_CHIPS: ReadonlyArray<DirectChip> = [
    { label: "Off", title: "No trail particles laid along the path", values: () => ({ trailPerTile: 0 }) },
    { label: "Light", title: "A thin, faint, short trail", values: (v) => ({ trailPerTile: 8, trailOpacity: 140, trailLife: v.idleLife * 0.8 }) },
    { label: "Medium", title: "A clear trail as long as the idle particles live", values: (v) => ({ trailPerTile: 18, trailOpacity: 200, trailLife: v.idleLife }) },
    { label: "Long plume", title: "A thick, bright trail that hangs behind for longer", values: (v) => ({ trailPerTile: 32, trailOpacity: 220, trailLife: v.idleLife * 1.8 }) },
];
/** One-click motion feels. Velocity and spread are [side, up/down (-Y up), back (+Z behind)] tiles/sec. */
const MOTION_CHIPS: ReadonlyArray<{ label: string; title: string; patch: Partial<ParticleProfile> }> = [
    { label: "Calm aura", title: "Hangs close to the item, barely drifting", patch: { velocity: [0, -0.04, 0.04], velocitySpread: [0.06, 0.05, 0.06], gravity: 0, drag: 2.0, turbulence: 0.08 } },
    { label: "Gentle rise", title: "Floats slowly upward", patch: { velocity: [0, -0.25, 0.05], velocitySpread: [0.08, 0.08, 0.08], gravity: -0.15, drag: 1.4, turbulence: 0.15 } },
    { label: "Floor mist", title: "Sinks and spreads low along the ground", patch: { velocity: [0, 0.06, 0.05], velocitySpread: [0.1, 0.04, 0.1], gravity: 0.2, drag: 1.8, turbulence: 0.12 } },
    { label: "Lively sparks", title: "Quick, swirling particles that shoot upward", patch: { velocity: [0, -0.45, 0.08], velocitySpread: [0.22, 0.18, 0.22], gravity: -0.25, drag: 1.1, turbulence: 0.35 } },
];
const AXES: ReadonlyArray<{ label: string; title: string }> = [
    { label: "Side", title: "X: sideways, left/right of the player" },
    { label: "Up/Dn", title: "Y: negative = up, positive = down" },
    { label: "Back", title: "Z: positive = behind the cape (follows the player's facing), negative = in front" },
];
const SHAPE_LABELS: Record<ParticleShape, string> = {
    default: "Default (Glow)", smoke: "Smoke", spark: "Spark", star: "Star", ring: "Ring", square: "Square",
    wisp: "Wisp", flame: "Flame", ember: "Ember", snowflake: "Snowflake", petal: "Petal", rune: "Rune",
    skull: "Skull", lightning: "Lightning", droplet: "Droplet", halo: "Halo",
};
/** Player animations to preview effects on; any other sequence ID can be typed in the seq box. */
const STUDIO_ANIMS: ReadonlyArray<{ id: number; label: string }> = [
    { id: 808, label: "Idle" }, { id: 819, label: "Walk" }, { id: 824, label: "Run" },
];
const STUDIO_ANIM_IDS: ReadonlySet<number> = new Set(STUDIO_ANIMS.map((anim) => anim.id));
const NO_PROFILES: readonly ParticleProfile[] = [];

type Toast = { tone: "ok" | "info" | "error"; text: string };
type Confirm = { text: string; label: string; run: () => void };
type SceneState =
    | { status: "loading" }
    | { status: "ready"; scene: ParticleScene }
    | { status: "error"; message: string };

/** The document without items that hold no profile; this is what is saved and compared. */
function pruned(document: ParticleDocument): ParticleDocument {
    return { version: 1, items: Object.fromEntries(Object.entries(document.items).filter(([, config]) => config.profiles.length > 0)) };
}
const fingerprint = (document: ParticleDocument) => JSON.stringify(pruned(document));

function itemLabel(client: OsrsClient | undefined, id: number, fallback?: string | null): string {
    try {
        const name = client?.objTypeLoader?.load(id)?.name;
        if (name && name !== "null") return name;
    } catch {
        // Not in the cache; the fallback names it.
    }
    return fallback || `Item ${id}`;
}

/** False only when the cache says the item has no worn model at all. */
function isWearable(client: OsrsClient | undefined, id: number): boolean {
    try {
        const obj = client?.objTypeLoader?.load(id);
        if (!obj) return true;
        return [obj.maleModel, obj.maleModel1, obj.maleModel2, obj.femaleModel, obj.femaleModel1, obj.femaleModel2].some((model) => model >= 0);
    } catch {
        return false;
    }
}

function initialItem(): number {
    const raw = new URLSearchParams(window.location.search).get("item");
    const id = raw === null ? NaN : Number(raw);
    return Number.isInteger(id) && id >= 0 ? id : DEFAULT_ITEM;
}

export function ParticleStudio({ client }: { client?: OsrsClient }) {
    // ---- Connection to the client and the world ----------------------------------------------
    const [contentBase, setContentBase] = useState<string | undefined>(() => getContentApiBase());
    useEffect(() => {
        if (contentBase) return;
        const timer = window.setInterval(() => {
            const base = getContentApiBase();
            if (base) {
                setContentBase(base);
                window.clearInterval(timer);
            }
        }, 500);
        return () => window.clearInterval(timer);
    }, [contentBase]);
    const authoring = useMemo(() => authoringBase(contentBase), [contentBase]);

    const [clientReady, setClientReady] = useState(false);
    useEffect(() => {
        if (clientReady) return;
        const loadersReady = () => !!client?.modelLoader && !!client?.objTypeLoader && !!client?.npcTypeLoader && !!client?.locTypeLoader;
        if (loadersReady()) { setClientReady(true); return; }
        const timer = window.setInterval(() => {
            if (!loadersReady()) return;
            window.clearInterval(timer);
            setClientReady(true);
        }, 400);
        return () => window.clearInterval(timer);
    }, [client, clientReady]);

    /**
     * This page never logs in, so the client has none of the world's custom items or models. Load
     * them the way the cache editor does. With no world after a few seconds, go on with the cache.
     */
    const [customLoaded, setCustomLoaded] = useState(false);
    const [customSkipped, setCustomSkipped] = useState(false);
    useEffect(() => {
        if (!client || !clientReady || customLoaded) return;
        if (!contentBase) {
            const timer = window.setTimeout(() => setCustomSkipped(true), 3000);
            return () => window.clearTimeout(timer);
        }
        let live = true;
        void (async () => {
            try {
                const content = await fetchContent("/api/editor-custom-content");
                if (Array.isArray(content?.definitions) && content.definitions.length) await applyEditorCustomContent(client, content);
            } catch (failure) {
                console.warn("[particle-studio] could not load custom content", failure);
            }
            if (live) setCustomLoaded(true);
        })();
        return () => { live = false; };
    }, [client, clientReady, contentBase, customLoaded]);
    const customReady = customLoaded || customSkipped;

    /** Cape looks decoded from the RS3 cache. Optional: with no world or no file the list stays empty. */
    const [rs3Presets, setRs3Presets] = useState<Rs3ParticlePreset[]>([]);
    useEffect(() => {
        if (!contentBase) return;
        let live = true;
        fetchContent("/api/rs3-particle-presets")
            .then((body) => { if (live) setRs3Presets(readRs3ParticlePresets(body)); })
            .catch(() => undefined);
        return () => { live = false; };
    }, [contentBase]);

    // ---- Messages ----------------------------------------------------------------------------
    const [toast, setToast] = useState<Toast | null>(null);
    const [confirm, setConfirm] = useState<Confirm | null>(null);
    const notify = useCallback((tone: Toast["tone"], text: string) => setToast({ tone, text }), []);
    useEffect(() => {
        if (!toast || toast.tone === "error") return;
        const timer = window.setTimeout(() => setToast(null), 3200);
        return () => window.clearTimeout(timer);
    }, [toast]);

    // ---- The document being edited -----------------------------------------------------------
    const [doc, setDoc] = useState<ParticleDocument>(createEmptyParticleDocument);
    const docRef = useRef(doc);
    const [savedPrint, setSavedPrint] = useState(() => fingerprint(doc));
    const savedPrintRef = useRef(savedPrint);
    /** "offline" = the saved profiles could not be read, so saving is refused until a Refresh works. */
    const [docStatus, setDocStatus] = useState<"loading" | "ready" | "offline">("loading");
    const [saving, setSaving] = useState(false);
    const undoRef = useRef<{ stack: ParticleDocument[]; tag: string; at: number }>({ stack: [], tag: "", at: 0 });

    /** Applies an edit. Edits with the same `tag` in quick succession (a slider drag) undo as one. */
    const commit = useCallback((next: ParticleDocument, tag = "") => {
        const undo = undoRef.current;
        const now = performance.now();
        if (!(tag && tag === undo.tag && now - undo.at < 600)) {
            undo.stack.push(docRef.current);
            if (undo.stack.length > 100) undo.stack.shift();
        }
        undo.tag = tag;
        undo.at = now;
        docRef.current = next;
        setDoc(next);
    }, []);
    const markSaved = useCallback((print: string) => {
        savedPrintRef.current = print;
        setSavedPrint(print);
    }, []);
    /** Swaps in a freshly loaded document: nothing to undo, nothing unsaved. */
    const replaceDocument = useCallback((next: ParticleDocument) => {
        undoRef.current = { stack: [], tag: "", at: 0 };
        docRef.current = next;
        setDoc(next);
        markSaved(fingerprint(next));
    }, [markSaved]);
    const isDirty = () => fingerprint(docRef.current) !== savedPrintRef.current;
    /** Bumped by each Refresh, so an older Refresh that finishes late does nothing. */
    const refreshGenRef = useRef(0);
    const dirty = useMemo(() => fingerprint(doc) !== savedPrint, [doc, savedPrint]);

    /** The saved document: from the authoring service when it runs, else from the world. */
    const fetchDocument = useCallback(async (): Promise<ParticleDocument | null> => {
        const fromWorld = async () => fetchContent("/api/particles");
        try {
            let raw: unknown;
            if (authoring) {
                try {
                    const response = await fetch(`${authoring}/particles`, { cache: "no-cache" });
                    if (!response.ok) throw new Error(String(response.status));
                    raw = await response.json();
                } catch {
                    raw = await fromWorld();
                }
            } else {
                raw = await fromWorld();
            }
            if (!raw || typeof raw !== "object" || (raw as { version?: unknown }).version !== 1) return null;
            return sanitizeParticleDocument(raw);
        } catch {
            return null;
        }
    }, [authoring]);

    useEffect(() => {
        if (!contentBase) {
            const timer = window.setTimeout(() => setDocStatus((status) => (status === "loading" ? "offline" : status)), 3000);
            return () => window.clearTimeout(timer);
        }
        let live = true;
        void (async () => {
            const loaded = await fetchDocument();
            if (!live) return;
            if (!loaded) {
                setDocStatus("offline");
                notify("error", "Could not read the saved particle profiles from the world. Press Refresh to try again; Save is off until then.");
                return;
            }
            // Edits made while the world was still connecting are kept, but the saved profiles were
            // not applied, so Save stays off until a Refresh: saving now could overwrite them.
            if (isDirty()) {
                setDocStatus("offline");
                notify("error", "The saved particle profiles loaded after you started editing, so they were not applied. Press Refresh before saving; Save is off until then.");
                return;
            }
            replaceDocument(loaded);
            setDocStatus("ready");
        })();
        return () => { live = false; };
    }, [contentBase, fetchDocument, notify, replaceDocument]);

    // ---- What is shown -----------------------------------------------------------------------
    const [itemId, setItemId] = useState(initialItem);
    const [gender, setGender] = useState<StudioGender>("male");
    const [reload, setReload] = useState(0);
    const [sceneState, setSceneState] = useState<SceneState>({ status: "loading" });
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [isolated, setIsolated] = useState<string | null>(null);
    const [options, setOptions] = useState<ViewportOptions>({ showParticles: true, showWireframe: true, showBody: true, showGrid: true, symmetryX: false });
    const [animId, setAnimId] = useState(IDLE_SEQ);
    const [playing, setPlaying] = useState(true);
    const [motion, setMotion] = useState<StudioMotion>("idle");
    const [viewMode, setViewMode] = useState<StudioViewMode>("edit");
    const [animSmooth, setAnimSmooth] = useState(false);
    const [anim, setAnim] = useState<{ status: "loading" | "ready" | "error"; frameCount: number; message?: string }>({ status: "loading", frameCount: 1 });

    useEffect(() => {
        const params = new URLSearchParams(window.location.search);
        if (params.get("item") === String(itemId)) return;
        params.set("item", String(itemId));
        window.history.replaceState(null, "", `${window.location.pathname}?${params}`);
    }, [itemId]);

    useEffect(() => {
        if (!client || !clientReady || !customReady) return;
        let live = true, tries = 0, timer = 0;
        setSceneState({ status: "loading" });
        const attempt = () => {
            if (!live) return;
            let result: ReturnType<typeof buildParticleScene>;
            try {
                result = buildParticleScene(client, itemId, gender);
            } catch (failure) {
                result = { status: "error", message: `The item could not be built: ${String((failure as Error).message ?? failure)}` };
            }
            if (result.status === "waiting") {
                if (++tries > 80) setSceneState({ status: "error", message: "The item's models did not finish loading. Press Refresh." });
                else timer = window.setTimeout(attempt, 350);
                return;
            }
            setSceneState(result);
        };
        attempt();
        return () => {
            live = false;
            window.clearTimeout(timer);
        };
    }, [client, clientReady, customReady, customLoaded, itemId, gender, reload]);

    const scene = sceneState.status === "ready" ? sceneState.scene : null;
    const itemKey = String(itemId);
    const config = doc.items[itemKey];
    const profiles = config?.profiles ?? NO_PROFILES;
    const selected = profiles.find((profile) => profile.id === selectedId) ?? profiles[0] ?? null;
    const itemName = scene?.itemName ?? (clientReady ? itemLabel(client, itemId, config?.itemName) : config?.itemName ?? QUICK_PICKS.find((pick) => pick.id === itemId)?.name ?? `Item ${itemId}`);
    const itemPieces = useMemo(() => scene?.pieces.filter((piece) => piece.kind === "item") ?? [], [scene]);
    const bodyPiece = scene?.pieces.find((piece) => piece.kind === "body") ?? null;
    const isolatedKey = itemPieces.some((piece) => piece.key === isolated) ? isolated : null;

    /** How many vertices of each piece the selected profile emits from. */
    const emitterCounts = useMemo(() => {
        const counts = new Map<string, number>();
        if (!selected) return counts;
        for (const piece of itemPieces) {
            const seen = new Set<number>();
            for (const emitter of selected.emitters) {
                if (emitter.modelId !== piece.modelId) continue;
                for (const index of emitter.vertexIndices) if (index >= 0 && index < piece.vertexCount) seen.add(index);
            }
            if (seen.size) counts.set(piece.key, seen.size);
        }
        return counts;
    }, [selected, itemPieces]);
    const emitterTotal = [...emitterCounts.values()].reduce((sum, count) => sum + count, 0);
    const shownPieces = isolatedKey ? itemPieces.filter((piece) => piece.key === isolatedKey) : itemPieces;
    const shownVertices = shownPieces.reduce((sum, piece) => sum + piece.vertexCount, 0);
    const shownFaces = shownPieces.reduce((sum, piece) => sum + piece.faceCount, 0);

    // The newest values, for handlers the viewport and the keyboard call later.
    const live = useRef({ itemId, itemName, selectedId: selected?.id ?? null, docStatus });
    live.current = { itemId, itemName, selectedId: selected?.id ?? null, docStatus };

    // ---- Editing -----------------------------------------------------------------------------
    const writeProfiles = (next: ParticleProfile[], tag = "") => {
        const state = live.current;
        const current = docRef.current;
        const key = String(state.itemId);
        commit({ ...current, items: { ...current.items, [key]: { itemId: state.itemId, itemName: state.itemName.slice(0, PARTICLE_LIMITS.nameLength), profiles: next } } }, tag);
    };
    const currentProfiles = () => docRef.current.items[String(live.current.itemId)]?.profiles ?? [];
    const currentProfile = () => {
        const list = currentProfiles();
        return list.find((profile) => profile.id === live.current.selectedId) ?? null;
    };
    const editable = () => {
        if (live.current.docStatus !== "loading") return true;
        notify("info", "Still loading the saved profiles. Try again in a moment.");
        return false;
    };
    const patchProfile = (patch: Partial<ParticleProfile>, tag = "") => {
        const target = currentProfile();
        if (!target) return;
        writeProfiles(currentProfiles().map((profile) => (profile.id === target.id ? { ...profile, ...patch } : profile)), tag ? `${target.id}:${tag}` : "");
    };
    /** Adds a profile to the item and selects it; null when the item is full. */
    const addProfile = (overrides: Partial<ParticleProfile> = {}): ParticleProfile | null => {
        if (!editable()) return null;
        const list = currentProfiles();
        if (list.length >= PARTICLE_LIMITS.profilesPerItem) {
            notify("error", `An item holds at most ${PARTICLE_LIMITS.profilesPerItem} profiles.`);
            return null;
        }
        const names = new Set(list.map((profile) => profile.name));
        let number = list.length + 1;
        while (names.has(`Effect ${number}`)) number++;
        const profile = createDefaultProfile({ name: `Effect ${number}`, ...overrides });
        writeProfiles([...list, profile]);
        setSelectedId(profile.id);
        return profile;
    };

    /** A click or box-select in the viewport: adds or removes emitter vertices of the selected profile. */
    const editVertices = (op: "add" | "remove", vertices: VertexRef[]) => {
        if (!editable() || !vertices.length) return;
        let list = currentProfiles();
        let profile = currentProfile();
        if (!profile) {
            if (op === "remove") return;
            if (list.length >= PARTICLE_LIMITS.profilesPerItem) {
                notify("error", `An item holds at most ${PARTICLE_LIMITS.profilesPerItem} profiles.`);
                return;
            }
            profile = createDefaultProfile({ name: "Effect 1" });
            list = [...list, profile];
            setSelectedId(profile.id);
        }
        const byModel = new Map<number, number[]>();
        for (const vertex of vertices) {
            const indices = byModel.get(vertex.modelId);
            if (indices) indices.push(vertex.index);
            else byModel.set(vertex.modelId, [vertex.index]);
        }
        const emitters = profile.emitters.map((emitter) => ({ modelId: emitter.modelId, vertexIndices: [...emitter.vertexIndices] }));
        let skipped = 0;
        for (const [modelId, indices] of byModel) {
            if (op === "remove") {
                const drop = new Set(indices);
                for (const emitter of emitters) {
                    if (emitter.modelId === modelId) emitter.vertexIndices = emitter.vertexIndices.filter((index) => !drop.has(index));
                }
                continue;
            }
            let target = emitters.find((emitter) => emitter.modelId === modelId);
            if (!target) {
                if (emitters.length >= PARTICLE_LIMITS.emittersPerProfile) {
                    skipped += indices.length;
                    continue;
                }
                target = { modelId, vertexIndices: [] };
                emitters.push(target);
            }
            const set = new Set(target.vertexIndices);
            for (const index of indices) {
                if (set.has(index)) continue;
                if (set.size >= PARTICLE_LIMITS.verticesPerEmitter) skipped++;
                else set.add(index);
            }
            target.vertexIndices = [...set].sort((a, b) => a - b);
        }
        const id = profile.id;
        const updated = { ...profile, emitters: emitters.filter((emitter) => emitter.vertexIndices.length > 0) };
        writeProfiles(list.map((entry) => (entry.id === id ? updated : entry)));
        if (skipped) notify("error", `${skipped} ${skipped === 1 ? "vertex was" : "vertices were"} not added: one model holds at most ${PARTICLE_LIMITS.verticesPerEmitter} emitter vertices per profile.`);
    };
    const editRef = useRef(editVertices);
    editRef.current = editVertices;

    const undo = () => {
        const previous = undoRef.current.stack.pop();
        if (!previous) return;
        undoRef.current.tag = "";
        docRef.current = previous;
        setDoc(previous);
    };

    const applyPreset = (presetId: string) => {
        if (presetId.startsWith("rs3:")) {
            applyRs3Preset(presetId.slice(4));
            return;
        }
        const preset = PARTICLE_STYLE_PRESETS.find((entry) => entry.id === presetId);
        if (!preset || !editable()) return;
        const target = currentProfile();
        if (!target) {
            addProfile({ ...applyParticleStylePreset(createDefaultProfile(), preset), id: createParticleProfileId(), name: preset.name });
            return;
        }
        writeProfiles(currentProfiles().map((profile) => (profile.id === target.id ? applyParticleStylePreset(profile, preset) : profile)));
        notify("ok", `Applied ${preset.name}.`);
    };
    /**
     * An RS3 cape: layer 1 restyles the selected profile (its emitters stay), every further layer becomes
     * a profile on the same emitter vertices. Extra RS3 layers already on those vertices are replaced.
     * One write, so one Ctrl+Z undoes all of it.
     */
    const applyRs3Preset = (presetId: string) => {
        const preset = rs3Presets.find((entry) => entry.id === presetId);
        if (!preset || !editable()) return;
        const list = currentProfiles();
        const target = currentProfile();
        if (!target && list.length >= PARTICLE_LIMITS.profilesPerItem) {
            notify("error", `An item holds at most ${PARTICLE_LIMITS.profilesPerItem} profiles.`);
            return;
        }
        const label = (text: string) => `RS3 ${text}`.slice(0, PARTICLE_LIMITS.nameLength);
        const [first, ...rest] = preset.layers;
        const head = applyParticleStylePreset(target ?? createDefaultProfile({ name: label(preset.name) }), first);
        const vertices = JSON.stringify(head.emitters);
        const replaced = (profile: ParticleProfile) =>
            profile.id !== head.id && head.emitters.length > 0 && profile.name.startsWith("RS3 ") && JSON.stringify(profile.emitters) === vertices;
        const kept = list.filter((profile) => !replaced(profile)).map((profile) => (profile.id === head.id ? head : profile));
        if (!target) kept.push(head);
        const room = Math.max(0, PARTICLE_LIMITS.profilesPerItem - kept.length);
        const extra = rest.slice(0, room).map((layer) => applyParticleStylePreset(createDefaultProfile({
            name: label(layer.name),
            enabled: head.enabled,
            gender: head.gender,
            emitters: head.emitters.map((emitter) => ({ modelId: emitter.modelId, vertexIndices: [...emitter.vertexIndices] })),
        }), layer));
        const at = kept.findIndex((profile) => profile.id === head.id) + 1;
        writeProfiles([...kept.slice(0, at), ...extra, ...kept.slice(at)]);
        setSelectedId(head.id);
        const layers = 1 + extra.length;
        const dropped = rest.length - extra.length;
        notify(dropped ? "info" : "ok", `Applied ${preset.name} (${layers} layer${layers === 1 ? "" : "s"})`
            + (dropped ? `; ${dropped} more did not fit in ${PARTICLE_LIMITS.profilesPerItem} profiles.` : ". Ctrl+Z undoes it."));
    };
    const resetProfile = () => {
        const target = currentProfile();
        if (!target) return;
        const { id, name, enabled, gender: wornBy, emitters } = target;
        writeProfiles(currentProfiles().map((profile) => (profile.id === id ? createDefaultProfile({ id, name, enabled, gender: wornBy, emitters }) : profile)));
        notify("ok", "Profile settings are back to the defaults. Ctrl+Z undoes it.");
    };
    const resetEmitters = () => {
        const target = currentProfile();
        if (!target || !target.emitters.length) return;
        patchProfile({ emitters: [] });
        notify("ok", "Emitters cleared. Ctrl+Z undoes it.");
    };
    const duplicateProfile = () => {
        const target = currentProfile();
        if (!target) return;
        addProfile({
            ...target,
            id: createParticleProfileId(),
            name: `${target.name} copy`.slice(0, PARTICLE_LIMITS.nameLength),
            emitters: target.emitters.map((emitter) => ({ modelId: emitter.modelId, vertexIndices: [...emitter.vertexIndices] })),
            velocity: [...target.velocity],
            velocitySpread: [...target.velocitySpread],
        });
    };
    const deleteProfile = () => {
        const target = currentProfile();
        if (!target) return;
        setConfirm({
            text: `Delete the profile "${target.name}"? Nothing is written until you Save.`,
            label: "Delete profile",
            run: () => {
                writeProfiles(currentProfiles().filter((profile) => profile.id !== target.id));
                setSelectedId(null);
            },
        });
    };
    const resetAll = () => {
        const count = currentProfiles().length;
        if (!count) return;
        setConfirm({
            text: `Remove ${count === 1 ? "the 1 profile" : `all ${count} profiles`} of ${live.current.itemName}? Other items are kept. Nothing is written until you Save.`,
            label: "Remove profiles",
            run: () => {
                writeProfiles([]);
                setSelectedId(null);
            },
        });
    };

    const refresh = async (force = false) => {
        if (!force && isDirty()) {
            setConfirm({ text: "Refresh reloads the saved profiles and drops your unsaved changes.", label: "Drop changes and refresh", run: () => void refresh(true) });
            return;
        }
        setReload((count) => count + 1);
        const gen = ++refreshGenRef.current;
        const before = docRef.current;
        const loaded = await fetchDocument();
        // A newer Refresh owns the result; an edit made while this one was loading is kept.
        if (gen !== refreshGenRef.current) return;
        if (docRef.current !== before) {
            notify("info", "You edited while the profiles were reloading, so your edits were kept. Press Refresh again to load the saved ones.");
            return;
        }
        if (!loaded) {
            notify("error", "Could not read the saved particle profiles from the world. The item was rebuilt; the profiles are unchanged.");
            return;
        }
        replaceDocument(loaded);
        setDocStatus("ready");
        notify("ok", "Reloaded the saved profiles.");
    };

    const save = async () => {
        if (saving) return;
        const status = live.current.docStatus;
        if (status === "loading") { notify("info", "Still loading the saved profiles. Try again in a moment."); return; }
        if (status === "offline") { notify("error", "Not saved: the saved profiles were never read, so saving now could overwrite them. Press Refresh first."); return; }
        if (!authoring) { notify("error", AUTHORING_HINT); return; }
        const sent = docRef.current;
        setSaving(true);
        try {
            let response: Response;
            try {
                response = await fetch(`${authoring}/particles`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(sanitizeParticleDocument(pruned(sent))),
                });
            } catch {
                throw new Error(`Not saved: no authoring service at ${authoring}. Start the server with CACHE_EDITOR_ENABLED=1.`);
            }
            const answer = await response.json().catch(() => null);
            if (!response.ok || answer?.error) throw new Error(`Not saved: ${answer?.error ?? `the authoring service answered ${response.status}`}`);
            if (answer?.version !== 1) throw new Error("Not saved: the authoring service gave an unexpected answer.");
            const saved = sanitizeParticleDocument(answer);
            publishParticleDocument(saved);
            markSaved(fingerprint(saved));
            if (docRef.current === sent) {
                docRef.current = saved;
                setDoc(saved);
            }
            notify("ok", "Saved. Open game tabs show it now.");
        } catch (failure) {
            notify("error", String((failure as Error).message ?? failure));
        } finally {
            setSaving(false);
        }
    };

    const actions = useRef({ save, undo });
    actions.current = { save, undo };
    useEffect(() => {
        const onKey = (event: globalThis.KeyboardEvent) => {
            if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
            const key = event.key.toLowerCase();
            if (key === "s") {
                event.preventDefault();
                void actions.current.save();
            } else if (key === "z" && !event.shiftKey) {
                const target = event.target as HTMLElement | null;
                if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) return;
                event.preventDefault();
                actions.current.undo();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);
    useEffect(() => {
        if (!dirty) return;
        const warn = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = "";
        };
        window.addEventListener("beforeunload", warn);
        return () => window.removeEventListener("beforeunload", warn);
    }, [dirty]);

    // ---- Viewport ----------------------------------------------------------------------------
    const viewRef = useRef<HTMLDivElement>(null);
    const [viewport, setViewport] = useState<ParticleViewport | null>(null);
    const lastSceneKey = useRef("");
    useEffect(() => {
        const host = viewRef.current;
        if (!host) return;
        let created: ParticleViewport;
        try {
            created = new ParticleViewport(host, { onEdit: (op, vertices) => editRef.current(op, vertices) });
        } catch (failure) {
            notify("error", String((failure as Error).message ?? failure));
            return;
        }
        lastSceneKey.current = "";
        setViewport(created);
        return () => {
            created.dispose();
            setViewport(null);
        };
    }, [notify]);

    useEffect(() => {
        if (!viewport) return;
        const key = scene ? `${scene.itemId}:${scene.gender}` : "";
        // A rebuild of the same item (Refresh) keeps the camera where it was.
        viewport.setScene(scene, key !== "" && key === lastSceneKey.current);
        if (key) lastSceneKey.current = key;
    }, [viewport, scene]);
    useEffect(() => { viewport?.setIsolated(isolatedKey); }, [viewport, isolatedKey, scene]);
    useEffect(() => { viewport?.setProfiles(profiles, selected?.id ?? null); }, [viewport, profiles, selected?.id, scene]);
    useEffect(() => { viewport?.setOptions(options); }, [viewport, options]);
    useEffect(() => { viewport?.setPlaying(playing); }, [viewport, playing]);
    useEffect(() => { viewport?.setMotion(motion); }, [viewport, motion]);
    useEffect(() => { viewport?.setViewMode(viewMode); }, [viewport, viewMode]);
    useEffect(() => { viewport?.setAnimSmooth(animSmooth); }, [viewport, animSmooth]);

    useEffect(() => {
        if (!client || !clientReady || !customReady || !viewport) return;
        let alive = true, tries = 0, timer = 0;
        setAnim({ status: "loading", frameCount: 1 });
        const attempt = () => {
            if (!alive) return;
            const result = loadSceneAnimation(client, animId);
            if (result.status === "waiting" && ++tries <= 60) {
                timer = window.setTimeout(attempt, 300);
                return;
            }
            if (result.status !== "ready") {
                viewport.setAnimation(null);
                setAnim({ status: "error", frameCount: 1, message: result.status === "error" ? result.message : `Animation ${animId} did not finish loading.` });
                return;
            }
            viewport.setAnimation(result.animation);
            setAnim({ status: "ready", frameCount: result.animation.frameCount });
        };
        attempt();
        return () => {
            alive = false;
            window.clearTimeout(timer);
        };
    }, [client, clientReady, customReady, viewport, animId, reload]);

    const pickMotion = (next: StudioMotion) => {
        setMotion(next);
        setAnimId(MOTION_SEQ[next]);
        if (next !== "idle") setPlaying(true);
    };
    const pickItem = (id: number) => {
        if (id === itemId) return;
        setItemId(id);
        setSelectedId(null);
        setIsolated(null);
    };
    const toggleOption = (key: keyof ViewportOptions) => setOptions((current) => ({ ...current, [key]: !current[key] }));

    const savedItems = useMemo(
        () => Object.values(doc.items)
            .filter((entry) => entry.profiles.length > 0)
            .map((entry) => ({ id: entry.itemId, name: entry.itemName ?? `Item ${entry.itemId}`, count: entry.profiles.length }))
            .sort((a, b) => a.id - b.id),
        [doc],
    );
    const gameHref = useMemo(() => {
        const params = new URLSearchParams(window.location.search);
        params.delete("particles");
        params.delete("item");
        const query = params.toString();
        return `${window.location.pathname}${query ? `?${query}` : ""}`;
    }, []);

    const num = (key: NumericKey, label: string, title?: string) => (
        <NumField
            label={label}
            title={title}
            value={selected ? (selected[key] ?? PARTICLE_MOTION_STATE_DEFAULT) : 0}
            min={PARTICLE_FIELD_RANGES[key][0]}
            max={PARTICLE_FIELD_RANGES[key][1]}
            sliderRange={SLIDER_RANGES[key]}
            step={STEPS[key]}
            slider
            onChange={(value) => patchProfile({ [key]: value } as Partial<ParticleProfile>, key)}
        />
    );
    const applyChip = (patch: Partial<ParticleProfile>) => {
        const next: Partial<ParticleProfile> = { ...patch };
        if (patch.velocity) next.velocity = [...patch.velocity];
        if (patch.velocitySpread) next.velocitySpread = [...patch.velocitySpread];
        patchProfile(next);
    };
    /** Writes direct idle/trail values; values not given stay exactly as shown. */
    const setDirect = (next: Partial<DirectValues>, tag = "") => {
        const target = currentProfile();
        if (target) patchProfile(writeDirect(target, next), tag);
    };
    const applyDirectChip = (chip: DirectChip) => {
        const target = currentProfile();
        if (target) setDirect(chip.values(readDirect(target)));
    };
    const direct = selected ? readDirect(selected) : null;
    const dnum = (key: keyof DirectValues, label: string, title: string, range: readonly [number, number], sliderRange: readonly [number, number], step: number) => (
        <NumField
            label={label}
            title={title}
            value={direct ? direct[key] : 0}
            min={range[0]}
            max={range[1]}
            sliderRange={sliderRange}
            step={step}
            slider
            onChange={(value) => setDirect({ [key]: value }, key)}
        />
    );
    const moving = motion !== "idle";
    const previewPill = (target: StudioMotion, label: string, on: boolean, title: string) => (
        <button type="button" className={`ps-preview ${on ? "is-on" : ""}`} aria-pressed={on} title={title} onClick={() => pickMotion(target)}>{label}</button>
    );
    const vec = (key: "velocity" | "velocitySpread", label: string, range: readonly [number, number]) => (
        <div className="ps-field is-vec">
            <span className="ps-label">{label}</span>
            <div className="ps-vec">
                {AXES.map((axis, index) => (
                    <label key={axis.label} className="ps-axis" title={axis.title}>
                        <span>{axis.label}</span>
                        <NumInput
                            label={`${label} ${axis.label}`}
                            value={selected ? selected[key][index] : 0}
                            min={range[0]}
                            max={range[1]}
                            step={0.05}
                            onChange={(value) => {
                                const target = currentProfile();
                                if (!target) return;
                                const next = [...target[key]] as [number, number, number];
                                next[index] = value;
                                patchProfile({ [key]: next } as Partial<ParticleProfile>, `${key}${index}`);
                            }}
                        />
                    </label>
                ))}
            </div>
        </div>
    );

    const stageNote = !client || !clientReady
        ? "Waiting for the game client…"
        : sceneState.status === "loading" ? `Loading ${itemName}…`
        : sceneState.status === "error" ? sceneState.message
        : null;

    return (
        <div className="ps-root">
            <aside className="ps-side">
                <header className="ps-head">
                    <div className="ps-titlebar">
                        <span className="ps-eyebrow">Particle Studio</span>
                        {dirty ? <span className="ps-unsaved">unsaved changes</span> : docStatus === "loading" ? <span className="ps-muted">loading profiles…</span> : null}
                    </div>
                    <ItemPicker client={client} clientReady={clientReady} itemId={itemId} itemName={itemName} saved={savedItems} onPick={pickItem} />
                    <div className="ps-row">
                        <button type="button" className="ps-btn" onClick={() => void refresh()} title="Reload the saved profiles and rebuild the item">Refresh</button>
                        <button type="button" className={`ps-btn ${playing ? "is-on" : ""}`} aria-pressed={playing} onClick={() => setPlaying(!playing)} title="Play or pause the animation">
                            <span className={`ps-glyph ${playing ? "is-pause" : "is-play"}`} aria-hidden="true" />Pose
                        </button>
                        <div className="ps-seg" role="group" aria-label="Body">
                            <button type="button" className={gender === "male" ? "is-on" : ""} aria-pressed={gender === "male"} onClick={() => setGender("male")}>Male</button>
                            <button type="button" className={gender === "female" ? "is-on" : ""} aria-pressed={gender === "female"} onClick={() => setGender("female")}>Female</button>
                        </div>
                    </div>
                    <div className="ps-seg ps-motion" role="group" aria-label="Motion">
                        {MOTIONS.map((entry) => (
                            <button key={entry.id} type="button" className={motion === entry.id ? "is-on" : ""} aria-pressed={motion === entry.id} onClick={() => pickMotion(entry.id)} title={entry.title}>{entry.label}</button>
                        ))}
                    </div>
                    <div className="ps-row">
                        <button type="button" className={`ps-btn ps-save ${dirty ? "is-dirty" : ""}`} disabled={saving || !dirty} onClick={() => void save()} title="Save every item's profiles (Ctrl+S)">
                            {saving ? "Saving…" : dirty ? "Save" : "Saved"}
                        </button>
                        <button type="button" className="ps-btn ps-quiet-danger" disabled={!profiles.length} onClick={resetAll}>Reset all profiles…</button>
                    </div>
                    {confirm ? (
                        <div className="ps-confirm" role="alertdialog" aria-label="Confirm">
                            <p>{confirm.text}</p>
                            <div className="ps-row">
                                <button type="button" className="ps-btn is-danger" onClick={() => { const run = confirm.run; setConfirm(null); run(); }}>{confirm.label}</button>
                                <button type="button" className="ps-btn" onClick={() => setConfirm(null)}>Cancel</button>
                            </div>
                        </div>
                    ) : null}
                    {toast ? (
                        <div className={`ps-toast is-${toast.tone}`} role={toast.tone === "error" ? "alert" : "status"}>
                            <span>{toast.text}</span>
                            <button type="button" aria-label="Dismiss" onClick={() => setToast(null)}>×</button>
                        </div>
                    ) : null}
                </header>

                <div className="ps-scroll">
                    <div className="ps-pieces" role="listbox" aria-label="Pieces">
                        <button type="button" role="option" aria-selected={!isolatedKey} className={`ps-piece ${!isolatedKey ? "is-on" : ""}`} onClick={() => setIsolated(null)}>
                            <span className="ps-piece-name">All pieces</span>
                            <span className="ps-piece-meta">({itemPieces.reduce((sum, piece) => sum + piece.vertexCount, 0)}v)</span>
                            {emitterTotal ? <span className="ps-pill">{emitterTotal}</span> : null}
                        </button>
                        {itemPieces.map((piece) => (
                            <button key={piece.key} type="button" role="option" aria-selected={isolatedKey === piece.key} className={`ps-piece ${isolatedKey === piece.key ? "is-on" : ""}`} onClick={() => setIsolated(piece.key)}>
                                <span className="ps-piece-name">{itemName} <span className="ps-mono">(m{piece.modelId})</span></span>
                                <span className="ps-piece-meta">({piece.vertexCount}v, {piece.faceCount}f)</span>
                                {emitterCounts.get(piece.key) ? <span className="ps-pill">{emitterCounts.get(piece.key)}</span> : null}
                            </button>
                        ))}
                        {bodyPiece ? (
                            <button type="button" className="ps-piece is-body" onClick={() => toggleOption("showBody")} title="The body only shows where the item sits; its vertices cannot be picked">
                                <span className="ps-piece-name">Player body</span>
                                <span className="ps-piece-meta">({bodyPiece.vertexCount}v, {bodyPiece.faceCount}f) {options.showBody ? "shown" : "hidden"}</span>
                            </button>
                        ) : null}
                    </div>

                    <div className="ps-inspector">
                        <div className="ps-insp-top">
                            <span className="ps-hint">Click a vertex to create emitters</span>
                            <select className="ps-select" aria-label="Apply preset" value="" onChange={(event) => applyPreset(event.target.value)}>
                                <option value="">Apply preset…</option>
                                <optgroup label="Built-in">
                                    {PARTICLE_STYLE_PRESETS.map((preset) => <option key={preset.id} value={preset.id} title={preset.description}>{preset.name}</option>)}
                                </optgroup>
                                {rs3Presets.length ? (
                                    <optgroup label="RS3 Cache Capes">
                                        {rs3Presets.map((preset) => (
                                            <option key={preset.id} value={`rs3:${preset.id}`} title={`RS3 item ${preset.rs3ItemId}, emitters ${preset.rs3EmitterIds.join(", ")}: ${preset.layers.length} layer${preset.layers.length === 1 ? "" : "s"}`}>
                                                {preset.name}{preset.layers.length > 1 ? ` (${preset.layers.length} layers)` : ""}
                                            </option>
                                        ))}
                                    </optgroup>
                                ) : null}
                            </select>
                        </div>
                        {selected ? (
                            <div key={selected.id}>
                                <div className="ps-prof-head">
                                    <TextInput label="Name" value={selected.name} maxLength={PARTICLE_LIMITS.nameLength} onChange={(name) => patchProfile({ name }, "name")} />
                                    <label className="ps-checkline">
                                        <input type="checkbox" className="ps-check" checked={selected.enabled} onChange={(event) => patchProfile({ enabled: event.target.checked })} />
                                        Enabled
                                    </label>
                                    <select className="ps-select" aria-label="Gender" value={selected.gender} onChange={(event) => patchProfile({ gender: event.target.value as ParticleGender })}>
                                        <option value="both">Both</option>
                                        <option value="male">Male</option>
                                        <option value="female">Female</option>
                                    </select>
                                </div>
                                {selected.gender !== "both" && selected.gender !== gender ? (
                                    <p className="ps-note">This profile is {selected.gender} only, so it does not play on the {gender} body shown.</p>
                                ) : null}

                                <Section title="Look" defaultOpen>
                                    <ColorField label="Color" value={selected.color} onChange={(color) => patchProfile({ color }, "color")} />
                                    <div className="ps-field is-plain">
                                        <span className="ps-label">Color over life</span>
                                        <input type="checkbox" className="ps-check" aria-label="Color over life" checked={selected.colorOverLife} onChange={(event) => patchProfile({ colorOverLife: event.target.checked })} />
                                    </div>
                                    <ColorField label="End color" value={selected.endColor} dim={!selected.colorOverLife} onChange={(endColor) => patchProfile({ endColor }, "endColor")} />
                                    <SelectField label="Render" value={selected.renderMode} onChange={(value) => patchProfile({ renderMode: value as ParticleRenderMode })}>
                                        <option value="billboard">Billboard</option>
                                        <option value="model3d">3D model</option>
                                    </SelectField>
                                    <SelectField label="Shape" value={selected.shape} dim={selected.renderMode === "model3d"} onChange={(value) => patchProfile({ shape: value as ParticleShape })}>
                                        {(Object.keys(SHAPE_LABELS) as ParticleShape[]).map((shape) => <option key={shape} value={shape}>{SHAPE_LABELS[shape]}</option>)}
                                    </SelectField>
                                    <SelectField label="Blend" value={selected.blendMode} onChange={(value) => patchProfile({ blendMode: value as ParticleBlendMode })}>
                                        <option value="additive">Additive</option>
                                        <option value="alpha">Alpha</option>
                                    </SelectField>
                                    {num("growthPct", "Growth %", "Size at the end of each particle's life, as % of its start size.")}
                                    {num("fadeStartPct", "Fade start %", "How far through its life a particle starts fading out.")}
                                    {num("sizeJitter", "Size jitter", "Random variation of each particle's start size, in %.")}
                                </Section>
                                <Section
                                    title="Idle (Standing)"
                                    defaultOpen
                                    right={previewPill("idle", motion === "idle" ? "LIVE" : "Preview", motion === "idle", "Stand still in the view to see the idle look")}
                                >
                                    <Chips label="Idle look" chips={IDLE_CHIPS} onPick={applyDirectChip} />
                                    {dnum("idleSize", "Idle size", "Start size while standing still. 128 = one tile. Type up to 128; the slider covers 1-64.", [0, 128], [1, 64], 1)}
                                    {dnum("idleRate", "Idle amount /s", "Particles per second while standing still. 0 = nothing while standing (the same rate still runs while moving, on top of the trail).", PARTICLE_FIELD_RANGES.ratePerSec, [0, 150], 1)}
                                    {dnum("idleOpacity", "Idle opacity", "Opacity while standing still, 0-255. 0 = invisible when standing.", PARTICLE_FIELD_RANGES.opacity, PARTICLE_FIELD_RANGES.opacity, 1)}
                                    {dnum("idleLife", "Idle lifetime (s)", "How long each particle lives while standing. Type up to 8 s; the slider covers 0.1-4 s.", PARTICLE_FIELD_RANGES.lifetime, [0.1, 4], 0.05)}
                                </Section>
                                <Section
                                    title="Walk / Run Trail"
                                    defaultOpen
                                    right={(
                                        <>
                                            {moving ? <span className="ps-live">LIVE</span> : null}
                                            {previewPill("walk", "Walk", motion === "walk", "Walk forward in the view to see the trail")}
                                            {previewPill("run", "Run", motion === "run" || motion === "circle", "Run forward in the view to see the trail")}
                                        </>
                                    )}
                                >
                                    <Chips label="Trail look" chips={TRAIL_CHIPS} onPick={applyDirectChip} />
                                    {dnum("trailSize", "Trail size", "Start size while walking or running, and of every trail particle. 128 = one tile. Type up to 128; the slider covers 1-64.", [0, 128], [1, 64], 1)}
                                    {dnum("trailPerTile", "Trail / tile", "Trail thickness: particles laid along the path for every tile moved. Type up to 200; the slider covers 0-80.", PARTICLE_FIELD_RANGES.trailPerTile, [0, 80], 1)}
                                    {dnum("trailOpacity", "Trail opacity", "Opacity while walking or running, and of every trail particle, 0-255.", PARTICLE_FIELD_RANGES.opacity, PARTICLE_FIELD_RANGES.opacity, 1)}
                                    {dnum("trailLife", "Trail length (s)", "How long trail particles live, so how far the trail reaches behind. Between 0.1x and 2.5x the idle lifetime. Type up to 8 s; the slider covers 0.1-4 s.", PARTICLE_FIELD_RANGES.lifetime, [0.1, 4], 0.05)}
                                    <p className="ps-note">Idle and trail blend smoothly as the player starts or stops.</p>
                                </Section>
                                <Section title="Motion & Physics">
                                    <Chips label="Motion feel" chips={MOTION_CHIPS} onPick={(chip) => applyChip(chip.patch)} />
                                    {vec("velocity", "Velocity", PARTICLE_VELOCITY_RANGE)}
                                    {vec("velocitySpread", "Spread", PARTICLE_SPREAD_RANGE)}
                                    {num("gravity", "Gravity", "Negative rises, positive falls. Type -50 to 50; the slider covers -3 to 3.")}
                                    {num("drag", "Drag", "How quickly particles slow down. Higher = they hang in place.")}
                                    {num("turbulence", "Turbulence", "Swirl strength. Type up to 5; the slider covers 0-1.5.")}
                                    {num("lifetimeJitter", "Lifetime jitter %", "Random variation of each particle's lifetime.")}
                                </Section>
                            </div>
                        ) : (
                            <p className="ps-empty">
                                {itemName} has no particle profile yet. Click a vertex of the item in the view, or pick a preset above, to make the first one.
                            </p>
                        )}
                    </div>
                </div>

                <footer className="ps-foot">
                    <div className="ps-row">
                        <select className="ps-select ps-grow" aria-label="Profile" value={selected?.id ?? ""} disabled={!profiles.length} onChange={(event) => setSelectedId(event.target.value)}>
                            {profiles.length
                                ? profiles.map((profile) => <option key={profile.id} value={profile.id}>{itemId} - {itemName} — {profile.name}</option>)
                                : <option value="">{itemId} - {itemName} — no profile</option>}
                        </select>
                        <button type="button" className="ps-btn ps-square" title="New profile" aria-label="New profile" onClick={() => addProfile()}>+</button>
                    </div>
                    <div className="ps-grid2">
                        <button type="button" className="ps-btn" disabled={!selected} onClick={resetProfile}>Reset profile</button>
                        <button type="button" className="ps-btn" disabled={!selected || !selected.emitters.length} onClick={resetEmitters}>Reset emitters</button>
                        <button type="button" className="ps-btn" disabled={!selected} onClick={duplicateProfile}>Duplicate profile</button>
                        <button type="button" className="ps-btn ps-quiet-danger" disabled={!selected} onClick={deleteProfile}>Delete profile</button>
                    </div>
                </footer>
            </aside>

            <main className="ps-stage">
                <div ref={viewRef} className={`ps-view ${viewMode === "ingame" ? "is-ingame" : ""}`}>
                    {stageNote ? <div className={`ps-stage-note ${sceneState.status === "error" && clientReady ? "is-error" : ""}`}>{stageNote}</div> : null}
                    <div className="ps-tools" role="toolbar" aria-label="View">
                        <div className={`ps-tool-seg ${viewMode === "ingame" ? "is-ingame" : ""}`} role="group" aria-label="View mode">
                            <button type="button" className={viewMode === "edit" ? "is-on" : ""} aria-pressed={viewMode === "edit"} onClick={() => setViewMode("edit")} title="Wireframe, vertex picking and emitter targets">Edit</button>
                            <button type="button" className={viewMode === "ingame" ? "is-on" : ""} aria-pressed={viewMode === "ingame"} onClick={() => setViewMode("ingame")} title="Exactly what players see: no overlays, game camera and lens">In-Game 1:1</button>
                        </div>
                        <button type="button" className="ps-tool" onClick={() => viewport?.setInGameCamera()} title="The game's overhead camera, behind and beside the player">In-Game Cam</button>
                        <ToolToggle on={animSmooth} onClick={() => setAnimSmooth(!animSmooth)}>Anim Smooth</ToolToggle>
                        <ToolToggle on={options.showParticles} onClick={() => toggleOption("showParticles")}>Particles</ToolToggle>
                        <ToolToggle on={options.showWireframe} onClick={() => toggleOption("showWireframe")}>Wireframe</ToolToggle>
                        <ToolToggle on={options.showBody} onClick={() => toggleOption("showBody")}>Body</ToolToggle>
                        <ToolToggle on={options.showGrid} onClick={() => toggleOption("showGrid")}>Grid</ToolToggle>
                        <ToolToggle on={options.symmetryX} onClick={() => toggleOption("symmetryX")}>Symmetry X</ToolToggle>
                        <button type="button" className="ps-tool" onClick={() => viewport?.resetCamera()}>Reset cam</button>
                        <a className="ps-tool is-link" href={gameHref} target="_blank" rel="noreferrer">Open game</a>
                    </div>
                </div>
                <StatusBar viewport={viewport} vertices={shownVertices} faces={shownFaces} emitters={emitterTotal} />
                <AnimationBar
                    viewport={viewport}
                    animId={animId}
                    onAnimId={setAnimId}
                    playing={playing}
                    onPlaying={setPlaying}
                    frameCount={anim.frameCount}
                    note={anim.status === "error" ? anim.message ?? "" : anim.status === "loading" ? "loading…" : ""}
                />
            </main>
        </div>
    );
}

// ---- Item picker -----------------------------------------------------------------------------

type PickRow = { id: number; name: string; group?: string; badge?: string };

function ItemPicker({ client, clientReady, itemId, itemName, saved, onPick }: {
    client?: OsrsClient;
    clientReady: boolean;
    itemId: number;
    itemName: string;
    saved: ReadonlyArray<{ id: number; name: string; count: number }>;
    onPick(id: number): void;
}) {
    const [text, setText] = useState("");
    const [open, setOpen] = useState(false);
    const [hits, setHits] = useState<PickRow[]>([]);
    const [busy, setBusy] = useState(false);
    const [active, setActive] = useState(0);
    const rootRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const needle = text.trim();

    useEffect(() => {
        if (!needle) {
            setHits([]);
            setBusy(false);
            return;
        }
        let live = true;
        setBusy(true);
        const timer = window.setTimeout(async () => {
            let rows: PickRow[] = [];
            try {
                const body = await fetchContent(searchPath(needle, "item", 60));
                const found: Array<{ kind?: string; id?: number; name?: string | null; shown?: string | null }> = Array.isArray(body?.hits) ? body.hits : [];
                rows = found
                    .filter((hit) => hit?.kind === "item" && Number.isInteger(hit.id))
                    .map((hit) => ({ id: hit.id as number, name: clientReady ? itemLabel(client, hit.id as number, hit.shown || hit.name) : hit.shown || hit.name || `Item ${hit.id}` }));
            } catch {
                rows = [];
            }
            if (!live) return;
            // Only items with a worn model can carry particles.
            setHits((clientReady ? rows.filter((row) => isWearable(client, row.id)) : rows).slice(0, 16));
            setBusy(false);
            setActive(0);
        }, 220);
        return () => {
            live = false;
            window.clearTimeout(timer);
        };
    }, [needle, client, clientReady]);

    useEffect(() => {
        if (!open) return;
        const close = (event: PointerEvent) => {
            if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
        };
        document.addEventListener("pointerdown", close);
        return () => document.removeEventListener("pointerdown", close);
    }, [open]);

    const rows = useMemo<PickRow[]>(() => {
        if (!needle) {
            return [
                ...QUICK_PICKS.map((pick) => ({ ...pick, group: "Quick picks" })),
                ...saved.map((entry) => ({ id: entry.id, name: entry.name, group: "Items with saved profiles", badge: `${entry.count} ${entry.count === 1 ? "profile" : "profiles"}` })),
            ];
        }
        const direct = /^\d{1,8}$/.test(needle) ? Number(needle) : -1;
        if (direct < 0 || hits.some((hit) => hit.id === direct)) return hits;
        return [{ id: direct, name: clientReady ? itemLabel(client, direct) : `Item ${direct}`, badge: "by ID" }, ...hits];
    }, [needle, hits, saved, client, clientReady]);

    const pick = (row: PickRow | undefined) => {
        if (!row) return;
        onPick(row.id);
        setText("");
        setOpen(false);
        inputRef.current?.blur();
    };
    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
            if (rows.length) setActive((current) => (current + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
        } else if (event.key === "Enter") {
            event.preventDefault();
            pick(rows[Math.min(active, rows.length - 1)]);
        } else if (event.key === "Escape") {
            setOpen(false);
            inputRef.current?.blur();
        }
    };

    return (
        <div className="ps-picker" ref={rootRef}>
            <div className="ps-current" title={`${itemId} - ${itemName}`}>
                <span className="ps-id">{itemId}</span>
                <strong>{itemName}</strong>
            </div>
            <input
                ref={inputRef}
                className="ps-input ps-search"
                type="text"
                value={text}
                placeholder="Search items by name or ID"
                aria-label="Search items"
                aria-expanded={open}
                role="combobox"
                aria-controls="ps-picker-list"
                spellCheck={false}
                autoComplete="off"
                onFocus={() => setOpen(true)}
                onChange={(event) => { setText(event.target.value); setOpen(true); setActive(0); }}
                onKeyDown={onKeyDown}
            />
            {open ? (
                <div className="ps-pop" id="ps-picker-list" role="listbox">
                    {rows.map((row, index) => (
                        <div key={`${row.group ?? ""}:${row.id}`}>
                            {row.group && row.group !== rows[index - 1]?.group ? <div className="ps-pop-group">{row.group}</div> : null}
                            <button
                                type="button"
                                role="option"
                                aria-selected={index === active}
                                className={`ps-pop-row ${index === active ? "is-active" : ""} ${row.id === itemId ? "is-current" : ""}`}
                                onPointerEnter={() => setActive(index)}
                                onClick={() => pick(row)}
                            >
                                <span className="ps-id">{row.id}</span>
                                <span className="ps-pop-name">{row.name}</span>
                                {row.badge ? <span className="ps-pop-badge">{row.badge}</span> : null}
                            </button>
                        </div>
                    ))}
                    {needle && !rows.length ? <div className="ps-pop-empty">{busy ? "Searching…" : "No wearable item matches. Type an item ID to load it directly."}</div> : null}
                </div>
            ) : null}
        </div>
    );
}

// ---- Small controls --------------------------------------------------------------------------

/** A collapsible inspector group. `right` sits in the header beside the title; clicks there never collapse it. */
function Section({ title, defaultOpen = false, right, children }: { title: string; defaultOpen?: boolean; right?: ReactNode; children: ReactNode }) {
    const [open, setOpen] = useState(defaultOpen);
    return (
        <section className={`ps-sec ${open ? "is-open" : ""}`}>
            <div className="ps-sec-head">
                <button type="button" className="ps-sec-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
                    <span className="ps-chev" aria-hidden="true" />
                    {title}
                </button>
                {right ? <div className="ps-sec-right" onClick={(event) => event.stopPropagation()}>{right}</div> : null}
            </div>
            {open ? <div className="ps-sec-body">{children}</div> : null}
        </section>
    );
}

function ToolToggle({ on, onClick, children }: { on: boolean; onClick(): void; children: ReactNode }) {
    return (
        <button type="button" className={`ps-tool ${on ? "is-on" : ""}`} aria-pressed={on} onClick={onClick}>
            <span className="ps-led" aria-hidden="true" />
            {children}
        </button>
    );
}

/** A number box: type a value, or nudge it with the arrow keys (Shift = ten steps). */
function NumInput({ label, value, min, max, step, onChange }: {
    label: string;
    value: number;
    min: number;
    max: number;
    step: number;
    onChange(value: number): void;
}) {
    const whole = step >= 1;
    const tidy = (raw: number) => {
        const clamped = Math.min(max, Math.max(min, raw));
        return whole ? Math.round(clamped) : Number(clamped.toFixed(2));
    };
    const [text, setText] = useState(() => String(tidy(value)));
    const [focused, setFocused] = useState(false);
    useEffect(() => {
        if (!focused) setText(String(whole ? Math.round(value) : Number(value.toFixed(2))));
    }, [value, focused, whole]);
    return (
        <input
            className="ps-input ps-num"
            type="text"
            inputMode="decimal"
            aria-label={label}
            value={text}
            spellCheck={false}
            autoComplete="off"
            onFocus={(event) => { setFocused(true); event.target.select(); }}
            onBlur={() => setFocused(false)}
            onChange={(event) => {
                const raw = event.target.value;
                setText(raw);
                const parsed = Number(raw);
                if (raw.trim() !== "" && Number.isFinite(parsed)) onChange(tidy(parsed));
            }}
            onKeyDown={(event) => {
                if (event.key === "Enter") {
                    event.currentTarget.blur();
                } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                    event.preventDefault();
                    const next = tidy(value + (event.key === "ArrowUp" ? 1 : -1) * step * (event.shiftKey ? 10 : 1));
                    setText(String(next));
                    onChange(next);
                }
            }}
        />
    );
}

/**
 * A labelled number with an optional slider. `sliderRange` narrows the slider's travel for fine
 * control while the number box still accepts the full [min, max].
 */
function NumField({ label, title, value, min, max, sliderRange, step, slider, onChange }: {
    label: string;
    title?: string;
    value: number;
    min: number;
    max: number;
    sliderRange?: readonly [number, number];
    step: number;
    slider: boolean;
    onChange(value: number): void;
}) {
    const [lo, hi] = sliderRange ?? [min, max];
    const shown = Math.min(hi, Math.max(lo, value));
    const fill = hi > lo ? ((shown - lo) / (hi - lo)) * 100 : 0;
    return (
        <div className={`ps-field ${slider ? "" : "is-plain"}`} title={title}>
            <span className="ps-label">{label}</span>
            {slider ? (
                <input
                    type="range"
                    className="ps-range"
                    aria-label={`${label} slider`}
                    min={lo}
                    max={hi}
                    step={step}
                    value={shown}
                    style={{ "--fill": `${fill}%` } as CSSProperties}
                    onChange={(event) => onChange(step >= 1 ? Math.round(Number(event.target.value)) : Number(Number(event.target.value).toFixed(2)))}
                />
            ) : null}
            <NumInput label={label} value={value} min={min} max={max} step={step} onChange={onChange} />
        </div>
    );
}

function Chips<T extends { label: string; title: string }>({ label, chips, onPick }: { label: string; chips: ReadonlyArray<T>; onPick(chip: T): void }) {
    return (
        <div className="ps-chips" role="group" aria-label={label}>
            {chips.map((chip) => (
                <button key={chip.label} type="button" className="ps-chip" title={chip.title} onClick={() => onPick(chip)}>{chip.label}</button>
            ))}
        </div>
    );
}

function TextInput({ label, value, maxLength, onChange }: { label: string; value: string; maxLength: number; onChange(value: string): void }) {
    const [text, setText] = useState(value);
    const [focused, setFocused] = useState(false);
    useEffect(() => {
        if (!focused) setText(value);
    }, [value, focused]);
    return (
        <input
            className="ps-input ps-grow"
            type="text"
            aria-label={label}
            placeholder={label}
            value={text}
            maxLength={maxLength}
            spellCheck={false}
            autoComplete="off"
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
            onChange={(event) => {
                setText(event.target.value);
                // A profile always has a name; an emptied box keeps the last one until text is typed.
                if (event.target.value.trim()) onChange(event.target.value.trim());
            }}
        />
    );
}

function ColorField({ label, value, dim, onChange }: { label: string; value: string; dim?: boolean; onChange(value: string): void }) {
    const [text, setText] = useState(value);
    const [focused, setFocused] = useState(false);
    useEffect(() => {
        if (!focused) setText(value);
    }, [value, focused]);
    return (
        <div className={`ps-field is-color ${dim ? "is-dim" : ""}`}>
            <span className="ps-label">{label}</span>
            <input type="color" className="ps-swatch" aria-label={`${label} picker`} value={value} onChange={(event) => onChange(event.target.value.toLowerCase())} />
            <input
                className="ps-input ps-hex"
                type="text"
                aria-label={`${label} hex`}
                value={text}
                maxLength={7}
                spellCheck={false}
                autoComplete="off"
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
                onChange={(event) => {
                    const raw = event.target.value.trim();
                    setText(raw);
                    const hex = raw.startsWith("#") ? raw : `#${raw}`;
                    if (/^#[0-9a-fA-F]{6}$/.test(hex)) onChange(hex.toLowerCase());
                }}
            />
        </div>
    );
}

function SelectField({ label, value, dim, onChange, children }: { label: string; value: string; dim?: boolean; onChange(value: string): void; children: ReactNode }) {
    return (
        <div className={`ps-field is-plain ${dim ? "is-dim" : ""}`}>
            <span className="ps-label">{label}</span>
            <select className="ps-select" aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>{children}</select>
        </div>
    );
}

// ---- Bars under the viewport -----------------------------------------------------------------

function StatusBar({ viewport, vertices, faces, emitters }: { viewport: ParticleViewport | null; vertices: number; faces: number; emitters: number }) {
    const [particles, setParticles] = useState(0);
    useEffect(() => {
        if (!viewport) return;
        viewport.onParticleCount = setParticles;
        return () => { viewport.onParticleCount = null; };
    }, [viewport]);
    return (
        <div className="ps-status">
            <span>{vertices} vertices, {faces} faces</span>
            <i>|</i>
            <span className={emitters ? "is-accent" : ""}>emitters: {emitters}</span>
            <i>|</i>
            <span className="ps-status-help">drag orbits, click toggles, shift+drag box-adds, ctrl+drag box-removes</span>
            <span className="ps-status-end">particles: {particles}</span>
        </div>
    );
}

function AnimationBar({ viewport, animId, onAnimId, playing, onPlaying, frameCount, note }: {
    viewport: ParticleViewport | null;
    animId: number;
    onAnimId(id: number): void;
    playing: boolean;
    onPlaying(playing: boolean): void;
    frameCount: number;
    note: string;
}) {
    const [frame, setFrame] = useState(0);
    const [custom, setCustom] = useState("");
    useEffect(() => {
        if (!viewport) return;
        viewport.onFrame = setFrame;
        return () => { viewport.onFrame = null; };
    }, [viewport]);
    const known = STUDIO_ANIM_IDS.has(animId);
    const last = Math.max(0, frameCount - 1);
    const shown = Math.min(frame, last);
    const loadCustom = () => {
        const id = Number(custom);
        if (custom.trim() !== "" && Number.isInteger(id) && id >= 0) onAnimId(id);
    };
    return (
        <div className="ps-anim">
            <button type="button" className={`ps-btn ps-play ${playing ? "is-on" : ""}`} aria-pressed={playing} onClick={() => onPlaying(!playing)}>
                <span className={`ps-glyph ${playing ? "is-pause" : "is-play"}`} aria-hidden="true" />
                {playing ? "Pause" : "Play"}
            </button>
            <select className="ps-select ps-anim-select" aria-label="Animation" value={known ? String(animId) : "custom"} onChange={(event) => { if (event.target.value !== "custom") onAnimId(Number(event.target.value)); }}>
                {STUDIO_ANIMS.map((entry) => <option key={entry.id} value={entry.id}>{entry.id} {entry.label}</option>)}
                {known ? null : <option value="custom">Custom ({animId})</option>}
            </select>
            <input
                className="ps-input ps-num ps-seq"
                type="text"
                inputMode="numeric"
                aria-label="Custom animation ID"
                placeholder="seq ID"
                value={custom}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setCustom(event.target.value.replace(/[^\d]/g, "").slice(0, 6))}
                onKeyDown={(event) => { if (event.key === "Enter") loadCustom(); }}
                onBlur={loadCustom}
            />
            <input
                type="range"
                className="ps-range is-scrub"
                aria-label="Animation frame"
                min={0}
                max={last}
                step={1}
                value={shown}
                disabled={last === 0}
                style={{ "--fill": `${last ? (shown / last) * 100 : 0}%` } as CSSProperties}
                onChange={(event) => {
                    onPlaying(false);
                    viewport?.setFrame(Number(event.target.value));
                }}
            />
            <span className="ps-sample">{note || `sample ${shown}/${last}`}</span>
        </div>
    );
}
