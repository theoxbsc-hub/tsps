// node --test tests/particles-store.test.cjs
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Store = require("../plugins/tools/particles/Particles.Store.cjs");

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "tsps-particles-"));

function profile(overrides = {}) {
  return {
    id: "smoke-1",
    name: "Cape smoke",
    enabled: true,
    gender: "both",
    emitters: [{ modelId: 9631, vertexIndices: [4, 12, 12, 40] }],
    color: "#FF6A00",
    colorOverLife: true,
    endColor: "#220800",
    fadeStartPct: 50,
    renderMode: "billboard",
    shape: "smoke",
    blendMode: "alpha",
    opacity: 180,
    size: 20,
    sizeJitter: 30,
    growthPct: 200,
    ratePerSec: 30,
    trailPerTile: 15,
    lifetime: 1.5,
    lifetimeJitter: 30,
    velocity: [0, -0.5, 0],
    velocitySpread: [0.1, 0.1, 0.1],
    gravity: -0.3,
    drag: 1,
    turbulence: 0.4,
    ...overrides,
  };
}

const documentWith = (profiles, extra = {}) => ({ version: 1, items: { 21295: { itemId: 21295, itemName: "Infernal cape", profiles, ...extra } } });

test("read creates an empty document when the file is missing", () => {
  const root = tempRoot();
  assert.deepEqual(Store.read(root), { version: 1, items: {} });
  const file = path.join(root, Store.DOCUMENT_PATH);
  assert.ok(fs.existsSync(file), "empty document written to disk");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { version: 1, items: {} });
  assert.deepEqual(Store.snapshot(root), { version: 1, items: {} });
});

test("write validates, normalizes and round-trips through read", () => {
  const root = tempRoot();
  const written = Store.write(root, { ...documentWith([profile({ extra: "dropped" })]), revision: "ignored" });
  const item = written.items["21295"];
  assert.equal(item.itemName, "Infernal cape");
  assert.equal(item.profiles[0].color, "#ff6a00", "hex lower-cased");
  assert.deepEqual(item.profiles[0].emitters[0].vertexIndices, [4, 12, 40], "duplicate vertices removed");
  assert.equal("extra" in item.profiles[0], false, "unknown fields dropped");
  assert.equal("revision" in written, false);
  assert.deepEqual(Store.read(root), written);
  assert.deepEqual(Store.snapshot(root), written);
});

test("write is atomic: no temp files remain and a failed validation leaves the old file", () => {
  const root = tempRoot();
  const good = Store.write(root, documentWith([profile()]));
  assert.throws(() => Store.write(root, documentWith([profile({ size: 999 })])), /size: must be between 1 and 128/);
  assert.deepEqual(Store.read(root), good);
  const dir = path.dirname(path.join(root, Store.DOCUMENT_PATH));
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
});

test("read picks up changes made to the file on disk", () => {
  const root = tempRoot();
  Store.write(root, documentWith([profile()]));
  const file = path.join(root, Store.DOCUMENT_PATH);
  const edited = documentWith([profile({ name: "Edited" })]);
  fs.writeFileSync(file, JSON.stringify(edited));
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(file, future, future);
  assert.equal(Store.read(root).items["21295"].profiles[0].name, "Edited");
});

test("read refuses a corrupt file instead of serving it", () => {
  const root = tempRoot();
  const file = path.join(root, Store.DOCUMENT_PATH);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{ not json");
  assert.throws(() => Store.read(root), /not valid JSON/);
});

test("validate rejects malformed payloads with the failing field", () => {
  const cases = [
    [null, /document/],
    [{ version: 2, items: {} }, /version: must be 1/],
    [{ version: 1, items: [] }, /items: must be an object/],
    [{ version: 1, items: { abc: { itemId: 1, profiles: [] } } }, /numeric item ids/],
    [{ version: 1, items: { 5: { itemId: 6, profiles: [] } } }, /must equal its key/],
    [{ version: 1, items: { 5: { itemId: -5, profiles: [] } } }, /itemId: must be an integer/],
    [documentWith([profile({ emitters: [{ modelId: -1, vertexIndices: [] }] })]), /modelId: must be an integer/],
    [documentWith([profile({ emitters: [{ modelId: 1, vertexIndices: [1.5] }] })]), /vertexIndices\[0\]: must be an integer/],
    [documentWith([profile({ emitters: [{ modelId: 1, vertexIndices: new Array(2000).fill(1) }] })]), /at most 1024 vertices/],
    [documentWith([profile({ color: "red" })]), /color: must be a hex colour/],
    [documentWith([profile({ gender: "other" })]), /gender: must be one of/],
    [documentWith([profile({ shape: "cube" })]), /shape: must be one of/],
    [documentWith([profile({ opacity: 300 })]), /opacity: must be between 0 and 255/],
    [documentWith([profile({ lifetime: 0 })]), /lifetime: must be between 0.05 and 8/],
    [documentWith([profile({ ratePerSec: Number.NaN })]), /ratePerSec: must be a finite number/],
    [documentWith([profile({ velocity: [0, 1] })]), /velocity: must be \[x, y, z\]/],
    [documentWith([profile({ velocitySpread: [0, -1, 0] })]), /velocitySpread\[1\]: must be between 0 and 20/],
    [documentWith([profile({ enabled: "yes" })]), /enabled: must be true or false/],
    [documentWith([profile({ id: "bad id!" })]), /id: may only use/],
    [documentWith([profile(), profile()]), /used twice/],
    [documentWith(new Array(17).fill(0).map((_, i) => profile({ id: `p${i}` }))), /at most 16 profiles/],
  ];
  for (const [payload, pattern] of cases) {
    assert.throws(() => Store.validate(payload), pattern, JSON.stringify(payload)?.slice(0, 80));
  }
});

test("old profiles without the idle/moving fields load with 100%; bad values are refused", () => {
  const valid = Store.validate(documentWith([profile()]));
  const loaded = valid.items["21295"].profiles[0];
  for (const field of ["idleSizePct", "idleRatePct", "movingSizePct", "movingOpacityPct"]) assert.equal(loaded[field], 100, field);
  const tuned = Store.validate(documentWith([profile({ idleSizePct: 60, idleRatePct: 0, movingSizePct: 115, movingOpacityPct: 250 })]));
  assert.deepEqual(
    ["idleSizePct", "idleRatePct", "movingSizePct", "movingOpacityPct"].map((field) => tuned.items["21295"].profiles[0][field]),
    [60, 0, 115, 250],
  );
  assert.throws(() => Store.validate(documentWith([profile({ idleSizePct: 999 })])), /idleSizePct: must be between 0 and 250/);
  assert.throws(() => Store.validate(documentWith([profile({ idleRatePct: -1 })])), /idleRatePct: must be between 0 and 250/);
  assert.throws(() => Store.validate(documentWith([profile({ movingOpacityPct: "50" })])), /movingOpacityPct: must be a finite number/);
});

test("idleOpacityPct and trailLifetimePct: missing = 100, in range kept, out of range refused", () => {
  const loaded = Store.validate(documentWith([profile()])).items["21295"].profiles[0];
  assert.equal(loaded.idleOpacityPct, 100);
  assert.equal(loaded.trailLifetimePct, 100);
  const tuned = Store.validate(documentWith([profile({ idleOpacityPct: 0, trailLifetimePct: 180.5 })])).items["21295"].profiles[0];
  assert.equal(tuned.idleOpacityPct, 0);
  assert.equal(tuned.trailLifetimePct, 180.5);
  assert.throws(() => Store.validate(documentWith([profile({ idleOpacityPct: 251 })])), /idleOpacityPct: must be between 0 and 250/);
  assert.throws(() => Store.validate(documentWith([profile({ trailLifetimePct: 5 })])), /trailLifetimePct: must be between 10 and 250/);
  assert.throws(() => Store.validate(documentWith([profile({ trailLifetimePct: 260 })])), /trailLifetimePct: must be between 10 and 250/);
  assert.throws(() => Store.validate(documentWith([profile({ idleOpacityPct: null })])), /idleOpacityPct: must be a finite number/);
});

test("the authoring service serves GET and POST /particles", async () => {
  const http = require("node:http");
  const { createAuthoring } = require("../plugins/tools/cache-editor/Authoring.CacheEditor.plugin.js");
  const root = tempRoot();
  const { handle } = createAuthoring({}, root);
  const server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const origin = `http://localhost:${process.env.PORT || 3000}`;
  const call = (method, body) => fetch(`http://127.0.0.1:${port}/particles`, {
    method,
    headers: { origin, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  try {
    assert.deepEqual(await (await call("GET")).json(), { version: 1, items: {} });
    const saved = await call("POST", documentWith([profile()]));
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).items["21295"].profiles[0].id, "smoke-1");
    const refused = await call("POST", documentWith([profile({ drag: 99 })]));
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error, /drag: must be between 0 and 10/);
    assert.equal((await (await call("GET")).json()).items["21295"].profiles[0].drag, 1, "refused save kept the old document");
    const forbidden = await fetch(`http://127.0.0.1:${port}/particles`, { headers: { origin: "http://evil.example" } });
    assert.equal(forbidden.status, 403);
  } finally {
    server.close();
  }
});
