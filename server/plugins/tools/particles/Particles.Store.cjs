"use strict";

// Item particle profiles: which model vertices of an item emit particles, and how those particles look
// and move. One JSON document, `data/definitions/particles.json`, read by the public content endpoint
// (`/api/particles`) and written only by the loopback cache-editor authoring service.
//
// Every write is validated strictly — a malformed payload is refused with the field it failed on —
// and replaces the file atomically (temp file + rename), so a reader never sees half a document.

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const DOCUMENT_PATH = path.join("data", "definitions", "particles.json");

const LIMITS = Object.freeze({
  items: 4096,
  profilesPerItem: 16,
  emittersPerProfile: 16,
  verticesPerEmitter: 1024,
  maxModelId: 0xffffff,
  maxVertexIndex: 0xffff,
  maxItemId: 0xffffff,
  idLength: 64,
  nameLength: 80,
});

/** Numeric profile fields: [min, max]. Units match client/custom/particles/particleTypes.ts. */
const RANGES = Object.freeze({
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
});
/** Optional idle-vs-moving multipliers (%): older files lack them, so a missing one becomes 100. */
const OPTIONAL_RANGES = Object.freeze({
  idleSizePct: [0, 250],
  idleRatePct: [0, 250],
  movingSizePct: [0, 250],
  movingOpacityPct: [0, 250],
  idleOpacityPct: [0, 250],
  trailLifetimePct: [10, 250],
});
const OPTIONAL_DEFAULT = 100;
const VELOCITY_RANGE = [-20, 20];
const SPREAD_RANGE = [0, 20];

const GENDERS = ["male", "female", "both"];
const RENDER_MODES = ["billboard", "model3d"];
const SHAPES = [
  "default", "smoke", "spark", "star", "ring", "square", "wisp", "flame",
  "ember", "snowflake", "petal", "rune", "skull", "lightning", "droplet", "halo",
];
const BLEND_MODES = ["additive", "alpha"];
const HEX = /^#[0-9a-fA-F]{6}$/;
const PROFILE_ID = /^[A-Za-z0-9_-]+$/;

const empty = () => ({ version: 1, items: {} });
const documentPath = (root) => path.join(root, DOCUMENT_PATH);

function fail(where, message) {
  throw Object.assign(new Error(`${where}: ${message}`), { status: 400 });
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function number(where, value, [min, max]) {
  if (typeof value !== "number" || !Number.isFinite(value)) fail(where, "must be a finite number");
  if (value < min || value > max) fail(where, `must be between ${min} and ${max}`);
  return value;
}

function integer(where, value, max) {
  if (!Number.isInteger(value) || value < 0 || value > max) fail(where, `must be an integer from 0 to ${max}`);
  return value;
}

function oneOf(where, value, options) {
  if (!options.includes(value)) fail(where, `must be one of ${options.join(", ")}`);
  return value;
}

function bool(where, value) {
  if (typeof value !== "boolean") fail(where, "must be true or false");
  return value;
}

function text(where, value, max, pattern) {
  if (typeof value !== "string") fail(where, "must be a string");
  const trimmed = value.trim();
  if (!trimmed.length || trimmed.length > max) fail(where, `must be 1 to ${max} characters`);
  if (pattern && !pattern.test(trimmed)) fail(where, "may only use letters, digits, '-' and '_'");
  return trimmed;
}

function hex(where, value) {
  if (typeof value !== "string" || !HEX.test(value)) fail(where, 'must be a hex colour like "#ff6a00"');
  return value.toLowerCase();
}

function vector(where, value, range) {
  if (!Array.isArray(value) || value.length !== 3) fail(where, "must be [x, y, z]");
  return value.map((component, axis) => number(`${where}[${axis}]`, component, range));
}

function validateEmitter(where, emitter) {
  if (!isObject(emitter)) fail(where, "must be { modelId, vertexIndices }");
  const modelId = integer(`${where}.modelId`, emitter.modelId, LIMITS.maxModelId);
  if (!Array.isArray(emitter.vertexIndices)) fail(`${where}.vertexIndices`, "must be an array");
  if (emitter.vertexIndices.length > LIMITS.verticesPerEmitter) {
    fail(`${where}.vertexIndices`, `may hold at most ${LIMITS.verticesPerEmitter} vertices`);
  }
  const vertexIndices = emitter.vertexIndices.map((index, i) => integer(`${where}.vertexIndices[${i}]`, index, LIMITS.maxVertexIndex));
  return { modelId, vertexIndices: [...new Set(vertexIndices)] };
}

function validateProfile(where, profile) {
  if (!isObject(profile)) fail(where, "must be an object");
  if (!Array.isArray(profile.emitters)) fail(`${where}.emitters`, "must be an array");
  if (profile.emitters.length > LIMITS.emittersPerProfile) fail(`${where}.emitters`, `may hold at most ${LIMITS.emittersPerProfile} emitters`);
  const out = {
    id: text(`${where}.id`, profile.id, LIMITS.idLength, PROFILE_ID),
    name: text(`${where}.name`, profile.name, LIMITS.nameLength),
    enabled: bool(`${where}.enabled`, profile.enabled),
    gender: oneOf(`${where}.gender`, profile.gender, GENDERS),
    emitters: profile.emitters.map((emitter, i) => validateEmitter(`${where}.emitters[${i}]`, emitter)),
    color: hex(`${where}.color`, profile.color),
    colorOverLife: bool(`${where}.colorOverLife`, profile.colorOverLife),
    endColor: hex(`${where}.endColor`, profile.endColor),
    renderMode: oneOf(`${where}.renderMode`, profile.renderMode, RENDER_MODES),
    shape: oneOf(`${where}.shape`, profile.shape, SHAPES),
    blendMode: oneOf(`${where}.blendMode`, profile.blendMode, BLEND_MODES),
    velocity: vector(`${where}.velocity`, profile.velocity, VELOCITY_RANGE),
    velocitySpread: vector(`${where}.velocitySpread`, profile.velocitySpread, SPREAD_RANGE),
  };
  for (const [field, range] of Object.entries(RANGES)) out[field] = number(`${where}.${field}`, profile[field], range);
  for (const [field, range] of Object.entries(OPTIONAL_RANGES)) {
    out[field] = profile[field] === undefined ? OPTIONAL_DEFAULT : number(`${where}.${field}`, profile[field], range);
  }
  return out;
}

function validateItem(key, item) {
  const where = `items["${key}"]`;
  if (!/^\d+$/.test(key)) fail(where, "item keys must be numeric item ids");
  if (!isObject(item)) fail(where, "must be { itemId, profiles }");
  const itemId = integer(`${where}.itemId`, item.itemId, LIMITS.maxItemId);
  if (String(itemId) !== key) fail(`${where}.itemId`, `must equal its key (${key})`);
  if (!Array.isArray(item.profiles)) fail(`${where}.profiles`, "must be an array");
  if (item.profiles.length > LIMITS.profilesPerItem) fail(`${where}.profiles`, `may hold at most ${LIMITS.profilesPerItem} profiles`);
  const profiles = item.profiles.map((profile, i) => validateProfile(`${where}.profiles[${i}]`, profile));
  const ids = new Set();
  for (const profile of profiles) {
    if (ids.has(profile.id)) fail(`${where}.profiles`, `profile id "${profile.id}" is used twice`);
    ids.add(profile.id);
  }
  const out = { itemId, profiles };
  if (item.itemName !== undefined && item.itemName !== null && item.itemName !== "") {
    out.itemName = text(`${where}.itemName`, item.itemName, LIMITS.nameLength);
  }
  return out;
}

/** Returns a normalized copy of a valid document (known fields only), or throws with the failing field. */
function validate(document) {
  if (!isObject(document)) fail("document", "must be { version: 1, items }");
  if (document.version !== 1) fail("version", "must be 1");
  if (!isObject(document.items)) fail("items", "must be an object keyed by item id");
  const keys = Object.keys(document.items);
  if (keys.length > LIMITS.items) fail("items", `may hold at most ${LIMITS.items} items`);
  const items = {};
  for (const key of keys.sort((a, b) => Number(a) - Number(b))) items[key] = validateItem(key, document.items[key]);
  return { version: 1, items };
}

function writeAtomic(file, document) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, { flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

// The content endpoint reads on every request; reparse only when the file changes.
let cached; // { file, mtimeMs, size, document }

/** The stored document. A missing file is created empty; an unreadable one throws. */
function read(root) {
  const file = documentPath(root);
  if (!fs.existsSync(file)) {
    const document = empty();
    try {
      writeAtomic(file, document);
    } catch (error) {
      console.warn(`[particles] could not create ${DOCUMENT_PATH}: ${error.message}`);
    }
    return document;
  }
  const stat = fs.statSync(file);
  if (cached && cached.file === file && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.document;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${DOCUMENT_PATH} is not valid JSON: ${error.message}`);
  }
  const document = validate(parsed);
  cached = { file, mtimeMs: stat.mtimeMs, size: stat.size, document };
  return document;
}

/** Validates and atomically replaces the stored document; returns what was written. */
function write(root, document) {
  const valid = validate(document);
  writeAtomic(documentPath(root), valid);
  cached = undefined;
  return valid;
}

/** What `/api/particles` and the authoring service's GET return. */
function snapshot(root) {
  return read(root);
}

module.exports = { DOCUMENT_PATH, LIMITS, read, write, validate, snapshot };
