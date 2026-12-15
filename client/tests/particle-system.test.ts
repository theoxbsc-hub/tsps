import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createDefaultProfile,
    hexToRgb01,
    PARTICLE_SHAPES,
    PARTICLE_STYLE_PRESETS,
    applyParticleStylePreset,
    readRs3ParticlePresets,
    type ParticleProfile,
    sanitizeParticleDocument,
} from "../custom/particles/particleTypes";
import {
    buildParticleAtlasRgba,
    PARTICLE_ATLAS_CELL,
    PARTICLE_ATLAS_COLS,
    PARTICLE_ATLAS_HEIGHT,
    PARTICLE_ATLAS_ROWS,
    PARTICLE_ATLAS_WIDTH,
    particleCellUv,
    SHAPE_TO_CELL,
} from "../render/particles/ParticleAtlas";
import {
    PARTICLE_BLEND_ADDITIVE,
    PARTICLE_BLEND_ALPHA,
    PARTICLE_FADE_IN,
    PARTICLE_FLOOR_OFFSET,
    PARTICLE_INSTANCE_STRIDE,
    PARTICLE_RENDER_BILLBOARD,
    ParticleSystem,
} from "../render/particles/ParticleSystem";
import { placeLocalPoints } from "../render/particles/ParticleEmitterSampler";
import { readDirect, writeDirect } from "../custom/particles/particleDirect";

/** A profile with no randomness, so positions and counts are exact. */
function still(overrides: Partial<ParticleProfile> = {}): ParticleProfile {
    return createDefaultProfile({
        id: "test",
        ratePerSec: 0,
        trailPerTile: 0,
        lifetime: 1,
        lifetimeJitter: 0,
        sizeJitter: 0,
        velocity: [0, 0, 0],
        velocitySpread: [0, 0, 0],
        gravity: 0,
        drag: 0,
        turbulence: 0,
        ...overrides,
    });
}

const points = (...xyz: number[]) => new Float32Array(xyz);

test("time emission spawns ratePerSec * dt * quality, carrying the fraction across frames", () => {
    const system = new ParticleSystem({ seed: 1 });
    const profile = still({ ratePerSec: 100, lifetime: 8 });
    const pts = points(0, 0, 0, 1, 0, 0);
    for (let frame = 0; frame < 60; frame++) system.emitFromPoints("p1", profile, pts, 2, 1 / 60);
    assert.ok(Math.abs(system.count - 100) <= 1, `~100 in one second, got ${system.count}`);
    // Round-robin: both points get half.
    let atOrigin = 0;
    for (let i = 0; i < system.count; i++) if (system.posX[i] === 0) atOrigin++;
    assert.ok(Math.abs(atOrigin - system.count / 2) <= 1);

    const half = new ParticleSystem({ seed: 1 });
    for (let frame = 0; frame < 60; frame++) half.emitFromPoints("p1", profile, pts, 2, 1 / 60, 0.5);
    assert.ok(Math.abs(half.count - 50) <= 1, `quality 0.5 halves it, got ${half.count}`);
});

test("trail emission interpolates evenly along the path with staggered sub-frame ages", () => {
    const system = new ParticleSystem({ seed: 2 });
    const profile = still({ trailPerTile: 10, lifetime: 8 });
    const dt = 0.1;
    system.emitFromPoints("p1", profile, points(0, 0, 0), 1, dt);
    assert.equal(system.count, 0, "first call only records the previous point");
    system.emitFromPoints("p1", profile, points(1, 0, 0), 1, dt);
    assert.equal(system.count, 10, "1 tile at 10 per tile");
    const xs = Array.from(system.posX.subarray(0, system.count)).sort((a, b) => a - b);
    xs.forEach((x, k) => assert.ok(Math.abs(x - (k + 1) / 10) < 1e-5, `particle ${k} at ${x}`));
    for (let i = 0; i < system.count; i++) {
        // The particle at the start of the path is the oldest: born (1 - t) * dt ago.
        assert.ok(Math.abs(system.age[i] - (1 - system.posX[i]) * dt) < 1e-5);
    }
    // Spacing continues across frames: 0.25 tiles more spawns 2 (at 1.1 and 1.2), carrying 0.5.
    system.emitFromPoints("p1", profile, points(1.25, 0, 0), 1, dt);
    assert.equal(system.count, 12);
    // The carried half plus 2.5 spawns 3, still 0.1 tiles apart: 1.3, 1.4, 1.5.
    system.emitFromPoints("p1", profile, points(1.5, 0, 0), 1, dt);
    assert.equal(system.count, 15);
    const tail = Array.from(system.posX.subarray(10, 15)).sort((a, b) => a - b);
    tail.forEach((x, k) => assert.ok(Math.abs(x - (1.1 + k * 0.1)) < 1e-5, `tail ${k} at ${x}`));
});

test("a jump over 3 tiles (teleport) snaps without drawing a streak", () => {
    const system = new ParticleSystem({ seed: 3 });
    const profile = still({ trailPerTile: 50, lifetime: 8 });
    system.emitFromPoints("p1", profile, points(0, 0, 0), 1, 0.1);
    system.emitFromPoints("p1", profile, points(10, 0, 0), 1, 0.1);
    assert.equal(system.count, 0);
    system.emitFromPoints("p1", profile, points(10.1, 0, 0), 1, 0.1);
    assert.equal(system.count, 5, "trail resumes from the new position");
    for (let i = 0; i < system.count; i++) assert.ok(system.posX[i] >= 10 && system.posX[i] <= 10.1 + 1e-5);
});

test("colour over life and fadeStartPct shape colour and alpha", () => {
    const system = new ParticleSystem({ seed: 4 });
    const profile = still({ color: "#ff0000", endColor: "#0000ff", colorOverLife: true, opacity: 255, fadeStartPct: 50, lifetime: 1 });
    system.emitFromPoints("p1", profile, points(0, 0, 0), 1, 0);
    (system as any).spawn(profile, (system as any).emitterFor("p1", profile, 1), 0, 0, 0, 0);
    assert.equal(system.count, 1);
    assert.equal(system.a[0], 0, "fades in from 0");
    system.step(0.25);
    assert.ok(Math.abs(system.r[0] - 0.75) < 1e-5 && Math.abs(system.b[0] - 0.25) < 1e-5, "quarter of the way to blue");
    assert.ok(Math.abs(system.a[0] - 1) < 1e-5, "full opacity before fadeStart");
    system.step(0.25);
    system.step(0.25);
    assert.ok(Math.abs(system.a[0] - 0.5) < 1e-5, `smoothstep is 0.5 halfway through the fade at 75% life, got ${system.a[0]}`);
    assert.ok(Math.abs(system.b[0] - 0.75) < 1e-5);
    system.step(0.125);
    // Hermite: at 1/4 of the fade-out window 1 - (3u² - 2u³) = 1 - 0.15625, softer than linear 0.75.
    assert.ok(Math.abs(system.a[0] - 0.15625) < 1e-5, `smoothstep three quarters into the fade, got ${system.a[0]}`);

    const plain = new ParticleSystem({ seed: 4 });
    const fixed = still({ color: "#ff0000", endColor: "#0000ff", colorOverLife: false, opacity: 128, fadeStartPct: 100 });
    (plain as any).spawn(fixed, (plain as any).emitterFor("p", fixed, 1), 0, 0, 0, 0);
    for (let k = 0; k < 9; k++) plain.step(0.1);
    assert.equal(plain.r[0], 1);
    assert.equal(plain.b[0], 0);
    assert.ok(Math.abs(plain.a[0] - 128 / 255) < 1e-5, "fadeStart 100 keeps opacity to the end");
    assert.ok(PARTICLE_FADE_IN < 0.25);
});

test("expired particles are swap-removed and the survivors keep their state", () => {
    const system = new ParticleSystem({ seed: 5 });
    const short = still({ id: "short", lifetime: 0.1 });
    const long = still({ id: "long", lifetime: 2 });
    const spawn = (profile: ParticleProfile, x: number) =>
        (system as any).spawn(profile, (system as any).emitterFor("o", profile, 1), x, 0, 0, 0);
    spawn(short, 1);
    spawn(long, 2);
    spawn(short, 3);
    spawn(long, 4);
    assert.equal(system.count, 4);
    system.step(0.15);
    assert.equal(system.count, 2);
    const xs = Array.from(system.posX.subarray(0, 2)).sort();
    assert.deepEqual(xs, [2, 4]);
    for (let i = 0; i < 2; i++) assert.ok(Math.abs(system.life[i] - 2) < 1e-6);
    system.step(5);
    assert.equal(system.count, 2, "one huge frame is capped at 0.25s, so nothing jumps to the end");
    for (let k = 0; k < 8; k++) system.step(0.25);
    assert.equal(system.count, 0, "long particles expire over normal steps");
});

test("motion: gravity, drag and Y-down convention", () => {
    const system = new ParticleSystem({ seed: 6 });
    const rising = still({ gravity: -2, lifetime: 4 });
    (system as any).spawn(rising, (system as any).emitterFor("o", rising, 1), 0, 0, 0, 0);
    for (let k = 0; k < 10; k++) system.step(0.1);
    assert.ok(system.posY[0] < -0.9, `negative gravity rises (Y up is negative), y=${system.posY[0]}`);
    const dragged = new ParticleSystem({ seed: 6 });
    const fast = still({ velocity: [4, 0, 0], drag: 5, lifetime: 4 });
    (dragged as any).spawn(fast, (dragged as any).emitterFor("o", fast, 1), 0, 0, 0, 0);
    for (let k = 0; k < 20; k++) dragged.step(0.1);
    assert.ok(dragged.velX[0] < 4 * Math.exp(-5 * 2) * 1.01);
});

test("floorY: particles rest on the ground instead of sinking; no floor keeps old behaviour", () => {
    const heavy = still({ gravity: 2, velocity: [1, 0.5, 0], lifetime: 4, ratePerSec: 10 });
    const floored = new ParticleSystem({ seed: 7 });
    const free = new ParticleSystem({ seed: 7 });
    // Emitter sits 0.2 tiles above a ground at y = 1 (Y down).
    for (let frame = 0; frame < 30; frame++) {
        floored.step(0.05);
        free.step(0.05);
        floored.emitFromPoints("p1", heavy, points(0, 0.8, 0), 1, 0.05, 1, 1);
        free.emitFromPoints("p1", heavy, points(0, 0.8, 0), 1, 0.05);
    }
    assert.ok(floored.count > 0 && floored.count === free.count);
    let resting = 0;
    for (let i = 0; i < floored.count; i++) {
        assert.ok(floored.posY[i] <= 1 - PARTICLE_FLOOR_OFFSET + 1e-6, `above ground, y=${floored.posY[i]}`);
        if (floored.posY[i] >= 1 - PARTICLE_FLOOR_OFFSET - 1e-6) {
            resting++;
            assert.ok(floored.velY[i] <= 0, "no downward speed on the floor");
            assert.ok(floored.velX[i] > 0 && floored.velX[i] < 1, "still slides, a little slower");
        }
    }
    assert.ok(resting > 0, "some particles reached the floor");
    let sunk = 0;
    for (let i = 0; i < free.count; i++) if (free.posY[i] > 1) sunk++;
    assert.ok(sunk > 0, "without floorY particles fall freely (unchanged)");
    assert.ok(Array.from(free.floorY.subarray(0, free.count)).every((f) => f === Infinity));

    // A point spawned below the floor is lifted onto it; swap-remove carries floorY.
    const lifted = new ParticleSystem({ seed: 8 });
    const one = still({ lifetime: 1 });
    (lifted as any).spawn(still({ lifetime: 0.05 }), (lifted as any).emitterFor("o2", one, 1), 0, 0, 0, 0);
    (lifted as any).spawn(one, (lifted as any).emitterFor("o", one, 1), 0, 5, 0, 0, 2);
    assert.equal(lifted.floorY[0], Infinity);
    assert.equal(lifted.posY[1], Math.fround(2 - PARTICLE_FLOOR_OFFSET));
    lifted.step(0.1); // index 0 expires; the floored particle is swapped into it
    assert.equal(lifted.count, 1);
    assert.equal(lifted.floorY[0], 2);
    assert.equal(lifted.posY[0], Math.fround(2 - PARTICLE_FLOOR_OFFSET));
});

test("capacity, packing by pass, pruning and clear", () => {
    const system = new ParticleSystem({ maxParticles: 8, seed: 7 });
    const add = still({ id: "add", ratePerSec: 400, lifetime: 8, blendMode: "additive", shape: "spark" });
    const alpha = still({ id: "alpha", ratePerSec: 400, lifetime: 8, blendMode: "alpha", shape: "smoke" });
    system.emitFromPoints("p1", add, points(0, 0, 0), 1, 0.01);
    system.emitFromPoints("p2", alpha, points(5, 0, 0), 1, 0.01);
    system.emitFromPoints("p2", alpha, points(5, 0, 0), 1, 0.1);
    assert.equal(system.count, 8, "pool never exceeds capacity");
    system.step(0.1); // past the fade-in so every particle is visible
    const out = new Float32Array(8 * PARTICLE_INSTANCE_STRIDE);
    const adds = system.packInstances(out, PARTICLE_RENDER_BILLBOARD, PARTICLE_BLEND_ADDITIVE);
    assert.equal(adds, 4);
    for (let k = 0; k < adds; k++) assert.equal(out[k * PARTICLE_INSTANCE_STRIDE + 8], SHAPE_TO_CELL.spark);
    const alphas = system.packInstances(out, PARTICLE_RENDER_BILLBOARD, PARTICLE_BLEND_ALPHA);
    assert.equal(alphas, 4);
    assert.equal(out[8], SHAPE_TO_CELL.smoke);
    assert.equal(system.packInstances(new Float32Array(PARTICLE_INSTANCE_STRIDE * 3)), 3, "bounded by the output size");

    assert.equal(system.emitterCount, 2);
    system.pruneStaleOwners(new Set(["p1"]));
    assert.equal(system.emitterCount, 1);
    system.clear();
    assert.equal(system.count, 0);
    assert.equal(system.emitterCount, 0);
});

test("a changed emitter point count restarts the trail without a bogus streak", () => {
    const system = new ParticleSystem({ seed: 8 });
    const profile = still({ trailPerTile: 10, lifetime: 8 });
    system.emitFromPoints("p1", profile, points(0, 0, 0), 1, 0.1);
    system.emitFromPoints("p1", profile, points(2, 0, 0, 0, 0, 0), 2, 0.1);
    assert.equal(system.count, 0);
});

test("fade: Hermite smoothstep in and out, monotonic, zero at both ends of life", () => {
    const system = new ParticleSystem({ seed: 9 });
    const profile = still({ opacity: 255, fadeStartPct: 40, lifetime: 1, colorOverLife: false });
    (system as any).spawn(profile, (system as any).emitterFor("p", profile, 1), 0, 0, 0, 0);
    assert.equal(system.a[0], 0);
    system.step(PARTICLE_FADE_IN / 2);
    assert.ok(Math.abs(system.a[0] - 0.5) < 1e-5, `fade-in is 0.5 halfway, got ${system.a[0]}`);
    system.step(PARTICLE_FADE_IN / 4);
    assert.ok(Math.abs(system.a[0] - 0.84375) < 1e-5, `fade-in eases out (3u² - 2u³ at 0.75), got ${system.a[0]}`);
    let previous = Infinity;
    const steps = Math.round((0.99 - 0.75 * PARTICLE_FADE_IN) / 0.01);
    for (let k = 0; k < steps; k++) {
        system.step(0.01);
        if (system.count === 0) break;
        const age = system.age[0];
        if (age > 0.4) {
            assert.ok(system.a[0] <= previous + 1e-6, `fade-out never brightens (age ${age})`);
            previous = system.a[0];
        } else if (age >= PARTICLE_FADE_IN) {
            assert.ok(Math.abs(system.a[0] - 1) < 1e-5, "full between fade-in and fadeStart");
        }
    }
    assert.equal(system.count, 1);
    assert.ok(system.a[0] < 0.002, `nearly gone at 99% life, got ${system.a[0]}`);
    assert.ok(PARTICLE_FADE_IN === 0.1);
});

test("atlas grid: COLS and ROWS × CELL both span the texture (no stacked-cell sampling)", () => {
    // The shaders divide UVs by COLS and ROWS; a 4×2 grid in a 256-high texture stitched half a smoke
    // puff onto half a square. Both axes must tile the texture exactly.
    assert.equal(PARTICLE_ATLAS_ROWS, 4);
    assert.equal(PARTICLE_ATLAS_COLS * PARTICLE_ATLAS_CELL, PARTICLE_ATLAS_WIDTH);
    assert.equal(PARTICLE_ATLAS_ROWS * PARTICLE_ATLAS_CELL, PARTICLE_ATLAS_HEIGHT);
    const cells = Object.values(SHAPE_TO_CELL).sort((a, b) => a - b);
    assert.deepEqual(cells, Array.from({ length: 16 }, (_, k) => k), "16 shapes fill the 16 cells once each");
    assert.deepEqual([...PARTICLE_SHAPES].sort(), Object.keys(SHAPE_TO_CELL).sort(), "every shape has a cell");
    for (const cell of cells) {
        const [u0, v0, u1, v1] = particleCellUv(cell);
        assert.equal((u1 - u0) * PARTICLE_ATLAS_WIDTH, PARTICLE_ATLAS_CELL);
        assert.equal((v1 - v0) * PARTICLE_ATLAS_HEIGHT, PARTICLE_ATLAS_CELL, `cell ${cell} is one cell tall`);
    }
});

test("atlas: 256x256 RGBA, transparent cell borders, visible centres, deterministic", () => {
    const atlas = buildParticleAtlasRgba();
    assert.equal(atlas.length, PARTICLE_ATLAS_WIDTH * PARTICLE_ATLAS_HEIGHT * 4);
    const alphaAt = (x: number, y: number) => atlas[(y * PARTICLE_ATLAS_WIDTH + x) * 4 + 3];
    for (const [shape, cell] of Object.entries(SHAPE_TO_CELL)) {
        const x0 = (cell % PARTICLE_ATLAS_COLS) * PARTICLE_ATLAS_CELL;
        const y0 = Math.floor(cell / PARTICLE_ATLAS_COLS) * PARTICLE_ATLAS_CELL;
        for (let k = 0; k < PARTICLE_ATLAS_CELL; k++) {
            for (const [x, y] of [[x0 + k, y0], [x0 + k, y0 + 63], [x0, y0 + k], [x0 + 63, y0 + k], [x0 + k, y0 + 1], [x0 + 1, y0 + k]]) {
                assert.equal(alphaAt(x, y), 0, `${shape} edge (${x}, ${y}) must be transparent`);
            }
        }
        if (shape !== "ring") assert.ok(alphaAt(x0 + 32, y0 + 32) > 128, `${shape} has a visible centre`);
        else assert.ok(alphaAt(x0 + 32 + 19, y0 + 32) > 200, "ring band is bright");
        // Nothing reaches the cell's corners, so no sprite ever shows a box edge.
        for (const [x, y] of [[x0 + 4, y0 + 4], [x0 + 59, y0 + 4], [x0 + 4, y0 + 59], [x0 + 59, y0 + 59]]) {
            assert.equal(alphaAt(x, y), 0, `${shape} corner (${x}, ${y}) is empty`);
        }
        let max = 0;
        for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) max = Math.max(max, alphaAt(x0 + x, y0 + y));
        assert.ok(max >= 200, `${shape} reaches near-full alpha`);
    }
    // Smoke fades out well before its cell box: the 6-pixel frame is near-transparent.
    const smoke = SHAPE_TO_CELL.smoke * PARTICLE_ATLAS_CELL;
    for (let k = 0; k < 64; k++) assert.ok(alphaAt(smoke + k, 4) < 8 && alphaAt(smoke + 4, k) < 8);
    assert.equal(buildParticleAtlasRgba(), atlas, "cached");
});

test("types: hex parsing, sanitizer clamps and drops bad rows, presets are valid styles", () => {
    assert.deepEqual(hexToRgb01("#ff8000"), [1, 128 / 255, 0]);
    assert.deepEqual(hexToRgb01("nope"), [1, 1, 1]);
    const doc = sanitizeParticleDocument({
        version: 1,
        items: {
            "21295": {
                itemId: 21295,
                profiles: [
                    { id: "a", name: "A", size: 999, opacity: -5, shape: "bogus", emitters: [{ modelId: 5, vertexIndices: [1, 1, -2, 3.5, 7] }, { modelId: -1 }] },
                    { id: "a", name: "duplicate" },
                    { id: "bad id" },
                ],
            },
            nope: { itemId: 1, profiles: [] },
        },
    });
    const profiles = doc.items["21295"].profiles;
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0].size, 128);
    assert.equal(profiles[0].opacity, 0);
    assert.equal(profiles[0].shape, "default");
    assert.deepEqual(profiles[0].emitters, [{ modelId: 5, vertexIndices: [1, 7] }]);
    assert.equal(doc.items.nope, undefined);
    assert.deepEqual(sanitizeParticleDocument({ version: 2, items: {} }), { version: 1, items: {} });

    const names = PARTICLE_STYLE_PRESETS.map((preset) => preset.name);
    assert.equal(PARTICLE_STYLE_PRESETS.length, 22);
    assert.equal(new Set(PARTICLE_STYLE_PRESETS.map((preset) => preset.id)).size, 22, "unique preset ids");
    for (const name of ["Infernal Smoke", "Infernal Embers", "Vorkath Frost", "Slayer Skulls", "Storm Lightning", "Divine Ring Pulse"]) {
        assert.ok(names.includes(name), name);
    }
    const base = createDefaultProfile({ id: "keep", emitters: [{ modelId: 1, vertexIndices: [2] }] });
    for (const preset of PARTICLE_STYLE_PRESETS) {
        const styled = applyParticleStylePreset(base, preset);
        assert.equal(styled.id, "keep");
        assert.deepEqual(styled.emitters, base.emitters);
        const roundTrip = sanitizeParticleDocument({ version: 1, items: { 1: { itemId: 1, profiles: [styled] } } });
        assert.deepEqual(roundTrip.items["1"].profiles[0], styled, `${preset.name} is already in range`);
    }
});

test("presets and every shape pass the server store's validation", async () => {
    const { createRequire } = await import("node:module");
    const store = createRequire(import.meta.url)("../../server/plugins/tools/particles/Particles.Store.cjs");
    const profiles = PARTICLE_STYLE_PRESETS.map((preset, k) =>
        applyParticleStylePreset(createDefaultProfile({ id: `preset${k}`, name: preset.name }), preset));
    for (const shape of PARTICLE_SHAPES) profiles.push(createDefaultProfile({ id: `shape-${shape}`, shape }));
    const items: Record<string, unknown> = {};
    for (let k = 0; k < profiles.length; k += 16) items[String(k + 1)] = { itemId: k + 1, profiles: profiles.slice(k, k + 16) };
    assert.doesNotThrow(() => store.validate({ version: 1, items }));
});

test("RS3 cape presets from the server read as clamped style layers", async () => {
    const { readFileSync } = await import("node:fs");
    const file = JSON.parse(readFileSync(new URL("../../server/data/definitions/rs3-particle-presets.json", import.meta.url), "utf8"));
    const presets = readRs3ParticlePresets(file);
    assert.equal(presets.length, file.presets.length);
    const comp = presets.find((preset) => preset.rs3ItemId === 20769);
    assert.ok(comp);
    assert.deepEqual(comp.rs3EmitterIds, [403]);
    const applied = applyParticleStylePreset(createDefaultProfile({ emitters: [{ modelId: 1, vertexIndices: [2] }] }), comp.layers[0]);
    assert.equal(applied.color, file.presets.find((preset: { rs3ItemId: number }) => preset.rs3ItemId === 20769).layers[0].color);
    assert.deepEqual(applied.emitters, [{ modelId: 1, vertexIndices: [2] }]);

    const loose = readRs3ParticlePresets({ presets: [{ id: "x", name: "X", layers: [{ size: 9999, color: "nope", velocity: [99, 0, 0] }] }, { id: "y" }] });
    assert.equal(loose.length, 1);
    const [bad] = loose;
    assert.equal(bad.layers[0].style.size, 128);
    assert.equal(bad.layers[0].style.velocity[0], 20);
    assert.match(bad.layers[0].style.color, /^#[0-9a-f]{6}$/);
    assert.deepEqual(readRs3ParticlePresets(null), []);
});

test("facingRad turns horizontal velocity exactly like placeLocalPoints turns model points", () => {
    const profile = still({ ratePerSec: 1000, velocity: [0, 0, 1] });
    const facing = new ParticleSystem({ seed: 3 });
    facing.emitFromPoints("p1", profile, points(0, 0, 0), 1, 0.01, 1, Infinity, Math.PI / 2);
    assert.ok(facing.count > 0);
    for (let i = 0; i < facing.count; i++) {
        assert.ok(Math.abs(facing.velX[i] - 1) < 1e-6, `+Z at PI/2 drifts along +X, got ${facing.velX[i]}`);
        assert.ok(Math.abs(facing.velZ[i]) < 1e-6);
    }
    // The same quarter turn as an OSRS rotation (512 / 2048) on a +Z model point.
    const placed = new Float32Array(3);
    placeLocalPoints(new Float32Array([0, 0, 128]), 1, { x: 0, z: 0, rotation: 512, groundY: 0, modelYOffset: 0, elevation: 0 }, placed);
    assert.ok(Math.abs(placed[0] - 1) < 1e-6 && Math.abs(placed[2]) < 1e-6);

    // facingRad = 0 (the default) leaves world axes alone.
    const plain = new ParticleSystem({ seed: 3 });
    plain.emitFromPoints("p1", profile, points(0, 0, 0), 1, 0.01);
    for (let i = 0; i < plain.count; i++) {
        assert.equal(plain.velX[i], 0);
        assert.ok(Math.abs(plain.velZ[i] - 1) < 1e-6);
    }
});

test("directional shapes spawn near upright; soft clouds may start at any angle", () => {
    for (const shape of ["flame", "skull", "droplet", "lightning"] as const) {
        const system = new ParticleSystem({ seed: 7 });
        system.emitFromPoints("p1", still({ ratePerSec: 2000, shape }), points(0, 0, 0), 1, 0.05);
        assert.ok(system.count > 50, shape);
        for (let i = 0; i < system.count; i++) {
            assert.ok(Math.abs(system.rotation[i]) <= 0.35, `${shape} rotation ${system.rotation[i]}`);
        }
    }
    const smoke = new ParticleSystem({ seed: 7 });
    smoke.emitFromPoints("p1", still({ ratePerSec: 2000, shape: "smoke" }), points(0, 0, 0), 1, 0.05);
    let wide = 0;
    for (let i = 0; i < smoke.count; i++) if (Math.abs(smoke.rotation[i]) > 0.35) wide++;
    assert.ok(wide > smoke.count / 2, "smoke starts at random angles");
});

/** Feeds one point moving along +X at `speed` tiles/sec for `frames` frames of `dt`; returns its final x. */
function walk(system: ParticleSystem, profile: ParticleProfile, frames: number, speed: number, dt = 1 / 60, startX = 0): number {
    let x = startX;
    for (let frame = 0; frame < frames; frame++) {
        system.emitFromPoints("p1", profile, points(x, 0, 0), 1, dt);
        x += speed * dt;
    }
    return x;
}

test("idleRatePct 0: nothing while standing still, a trail once moving", () => {
    const profile = still({ ratePerSec: 120, trailPerTile: 10, lifetime: 8, idleRatePct: 0 });
    const system = new ParticleSystem({ seed: 11 });
    walk(system, profile, 120, 0);
    assert.equal(system.count, 0, "standing still for 2 s emits nothing");
    walk(system, profile, 60, 3.33);
    assert.ok(system.count > 0, `running emits trail and time particles, got ${system.count}`);

    const trailOnly = new ParticleSystem({ seed: 11 });
    const noRate = still({ trailPerTile: 10, lifetime: 8, idleRatePct: 0 });
    walk(trailOnly, noRate, 60, 0);
    assert.equal(trailOnly.count, 0);
    walk(trailOnly, noRate, 31, 1.67);
    assert.ok(Math.abs(trailOnly.count - 8) <= 1, `~0.83 tile walked at 10 per tile, got ${trailOnly.count}`);
});

test("idle and moving size: smaller standing still, bigger walking; all 100% is unchanged", () => {
    const profile = still({ ratePerSec: 60, lifetime: 8, size: 64, growthPct: 100, idleSizePct: 50, movingSizePct: 150 });
    const idle = new ParticleSystem({ seed: 12 });
    walk(idle, profile, 60, 0);
    assert.ok(idle.count > 0);
    for (let i = 0; i < idle.count; i++) assert.ok(Math.abs(idle.size[i] - 0.25) < 1e-6, `idle size 50% of 0.5, got ${idle.size[i]}`);

    const moving = new ParticleSystem({ seed: 12 });
    walk(moving, profile, 90, 3.33); // 1.5 s: the eased blend has settled at 1
    const before = moving.count;
    walk(moving, profile, 30, 3.33, 1 / 60, 3.33 * 1.5);
    assert.ok(moving.count > before);
    for (let i = before; i < moving.count; i++) {
        assert.ok(Math.abs(moving.size[i] - 0.75) < 1e-3, `moving size 150% of 0.5, got ${moving.size[i]}`);
    }

    const same = new ParticleSystem({ seed: 12 });
    walk(same, still({ ratePerSec: 60, lifetime: 8, size: 64, growthPct: 100 }), 60, 3.33);
    for (let i = 0; i < same.count; i++) assert.equal(same.size[i], 0.5, "defaults keep the exact size");
});

test("movingOpacityPct scales opacity while moving, capped at full", () => {
    const profile = still({ ratePerSec: 60, lifetime: 8, opacity: 200, fadeStartPct: 100, movingOpacityPct: 50 });
    const system = new ParticleSystem({ seed: 13 });
    walk(system, profile, 90, 3.33);
    const before = system.count;
    walk(system, profile, 30, 3.33, 1 / 60, 3.33 * 1.5);
    for (let k = 0; k < 4; k++) system.step(0.25); // past the fade-in (steps cap at 0.25 s)
    for (let i = before; i < system.count; i++) {
        assert.ok(Math.abs(system.a[i] - (200 / 255) * 0.5) < 1e-3, `half opacity when moving, got ${system.a[i]}`);
    }
    const idle = new ParticleSystem({ seed: 13 });
    walk(idle, profile, 60, 0);
    for (let k = 0; k < 4; k++) idle.step(0.25);
    for (let i = 0; i < idle.count; i++) assert.ok(Math.abs(idle.a[i] - 200 / 255) < 1e-6, "idle keeps full opacity");

    const bright = new ParticleSystem({ seed: 13 });
    const trail = still({ trailPerTile: 10, lifetime: 8, opacity: 200, fadeStartPct: 100, movingOpacityPct: 250 });
    walk(bright, trail, 30, 1.67);
    for (let k = 0; k < 4; k++) bright.step(0.25);
    assert.ok(bright.count > 0);
    for (let i = 0; i < bright.count; i++) assert.ok(Math.abs(bright.a[i] - 1) < 1e-6, "trail opacity clamps at 1");
});

test("idle sway of the points does not count as moving", () => {
    // Two points swaying in opposite directions: the centre stays put, so idle settings hold.
    const profile = still({ ratePerSec: 60, lifetime: 8, idleRatePct: 0 });
    const system = new ParticleSystem({ seed: 14 });
    for (let frame = 0; frame < 120; frame++) {
        const sway = Math.sin(frame / 6) * 0.3;
        system.emitFromPoints("p1", profile, points(sway, 0, 0, -sway, 0, 0), 2, 1 / 60);
    }
    assert.equal(system.count, 0);
});

test("old profiles without idle/moving fields sanitize to 100%", () => {
    const doc = sanitizeParticleDocument({ version: 1, items: { 5: { itemId: 5, profiles: [{ id: "old", name: "Old" }, { id: "big", idleSizePct: 999, movingOpacityPct: 40 }] } } });
    const [old, big] = doc.items["5"].profiles;
    assert.equal(old.idleSizePct, 100);
    assert.equal(old.idleRatePct, 100);
    assert.equal(old.movingSizePct, 100);
    assert.equal(old.movingOpacityPct, 100);
    assert.equal(big.idleSizePct, 250, "clamped");
    assert.equal(big.movingOpacityPct, 40);
});

test("idleOpacityPct 0: invisible standing still, full trail opacity while moving", () => {
    const profile = still({ ratePerSec: 60, trailPerTile: 10, lifetime: 8, opacity: 200, fadeStartPct: 100, idleOpacityPct: 0 });
    const idle = new ParticleSystem({ seed: 15 });
    walk(idle, profile, 60, 0);
    for (let k = 0; k < 4; k++) idle.step(0.25);
    assert.ok(idle.count > 0);
    for (let i = 0; i < idle.count; i++) assert.equal(idle.a[i], 0, "idle opacity 0");

    const moving = new ParticleSystem({ seed: 15 });
    walk(moving, profile, 90, 3.33);
    const before = moving.count;
    walk(moving, profile, 30, 3.33, 1 / 60, 3.33 * 1.5);
    for (let k = 0; k < 4; k++) moving.step(0.25);
    assert.ok(moving.count > before);
    for (let i = before; i < moving.count; i++) {
        assert.ok(Math.abs(moving.a[i] - 200 / 255) < 1e-3, `full opacity when moving, got ${moving.a[i]}`);
    }
});

test("trailLifetimePct: trail particles live longer or shorter than idle ones; 100% is unchanged", () => {
    const life = (overrides: Partial<ParticleProfile>, speed: number) => {
        const system = new ParticleSystem({ seed: 16 });
        walk(system, still({ lifetime: 1, ...overrides }), 90, speed);
        const before = system.count;
        walk(system, still({ lifetime: 1, ...overrides }), 30, speed, 1 / 60, speed * 1.5);
        assert.ok(system.count > before);
        return Array.from(system.life.subarray(before, system.count));
    };
    for (const value of life({ trailPerTile: 10, trailLifetimePct: 200 }, 3.33)) assert.ok(Math.abs(value - 2) < 1e-6, `trail 2x, got ${value}`);
    for (const value of life({ trailPerTile: 10, trailLifetimePct: 50 }, 3.33)) assert.ok(Math.abs(value - 0.5) < 1e-6, `trail 0.5x, got ${value}`);
    for (const value of life({ ratePerSec: 60, trailLifetimePct: 200 }, 3.33)) assert.ok(Math.abs(value - 2) < 1e-3, `moving time spawns 2x, got ${value}`);
    for (const value of life({ ratePerSec: 60, trailLifetimePct: 200 }, 0)) assert.ok(Math.abs(value - 1) < 1e-6, `idle keeps lifetime, got ${value}`);
    for (const value of life({ ratePerSec: 60, trailPerTile: 10 }, 3.33)) assert.equal(value, 1, "default keeps the exact lifetime");
});

test("direct values: idle and trail edit independently and round-trip exactly", () => {
    const apply = (profile: ParticleProfile, next: Parameters<typeof writeDirect>[1]) => ({ ...profile, ...writeDirect(profile, next) });
    let profile = still({ size: 9, idleSizePct: 85, movingSizePct: 110, opacity: 200, ratePerSec: 40, idleRatePct: 75, lifetime: 0.9 });
    const start = readDirect(profile);
    assert.deepEqual([start.idleSize, start.trailSize, start.idleRate, start.trailLife], [8, 10, 30, 0.9]);

    for (const idleSize of [1, 3, 12, 40, 128]) {
        profile = apply(profile, { idleSize });
        assert.deepEqual([readDirect(profile).idleSize, readDirect(profile).trailSize], [idleSize, 10]);
    }
    for (const trailSize of [0, 22, 64]) {
        profile = apply(profile, { trailSize });
        assert.deepEqual([readDirect(profile).idleSize, readDirect(profile).trailSize], [128, trailSize]);
    }
    for (const idleOpacity of [0, 1, 99, 200, 255]) {
        profile = apply(profile, { idleOpacity, trailOpacity: 199 });
        assert.deepEqual([readDirect(profile).idleOpacity, readDirect(profile).trailOpacity], [idleOpacity, 199]);
    }
    profile = apply(profile, { idleRate: 0 });
    assert.equal(readDirect(profile).idleRate, 0);
    assert.equal(profile.ratePerSec, 40, "idle off keeps the moving rate");
    profile = apply(profile, { idleRate: 25 });
    assert.deepEqual([profile.ratePerSec, profile.idleRatePct, readDirect(profile).idleRate], [25, 100, 25]);

    profile = apply(profile, { trailLife: 1.5 });
    assert.deepEqual([readDirect(profile).idleLife, readDirect(profile).trailLife], [0.9, 1.5]);
    profile = apply(profile, { idleLife: 1.2 });
    assert.deepEqual([readDirect(profile).idleLife, readDirect(profile).trailLife], [1.2, 1.5]);
    profile = apply(profile, { trailLife: 8 });
    assert.equal(readDirect(profile).trailLife, 3, "trail length is capped at 2.5x the idle lifetime");

    const untouched = writeDirect(profile, { trailPerTile: 12 });
    assert.deepEqual(untouched, { trailPerTile: 12 }, "only the edited field is written");
    const doc = sanitizeParticleDocument({ version: 1, items: { 5: { itemId: 5, profiles: [{ id: "old", name: "Old" }] } } });
    assert.equal(doc.items["5"].profiles[0].idleOpacityPct, 100);
    assert.equal(doc.items["5"].profiles[0].trailLifetimePct, 100);
});
