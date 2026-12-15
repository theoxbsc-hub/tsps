// Serves the item particle profiles (data/definitions/particles.json) at /api/particles, read-only, for
// the game client and the Particle Studio. Saving goes through the loopback cache-editor authoring
// service (POST /particles), never through this public endpoint.
// Also serves the RS3 cape presets in data/definitions/rs3-particle-presets.json at /api/rs3-particle-presets.
const fs = require("node:fs");
const path = require("node:path");
const Store = require("./Particles.Store.cjs");

const RS3_PRESETS_PATH = "data/definitions/rs3-particle-presets.json";

/** The generated RS3 cape presets, or an empty list when the file has not been generated. */
function readRs3Presets(root) {
  try {
    const document = JSON.parse(fs.readFileSync(path.join(root, RS3_PRESETS_PATH), "utf8"));
    return Array.isArray(document?.presets) ? document : { version: 1, presets: [] };
  } catch {
    return { version: 1, presets: [] };
  }
}

module.exports = {
  name: "Particles",
  description: "Serves item particle profiles (vertex-pinned emitters) at /api/particles and RS3 cape presets at /api/rs3-particle-presets.",
  register(api) {
    const root = path.resolve(__dirname, "../../..");
    api.registerContentEndpoint("particles", () => Store.snapshot(root));
    api.registerContentEndpoint("rs3-particle-presets", () => readRs3Presets(root));
  },
};
