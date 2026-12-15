# Item Particles

Pin glowing particle effects and walk/run trails to the vertices of any worn item (capes, weapons,
armour), edit them in a 3D studio, and see them live in game.

## How it works & why it's not a Plugin Hub ZIP

- **How it works:** The server saves your effects in `server/data/definitions/particles.json` and
  serves them over `/api/particles`. The web client pins each emitter to its exact item vertices
  through `ModelData.merge` and renders world-space particles in both WebGL and WebGPU.
- **Why this is a branch, not a Plugin Hub plugin:** The TSPS Plugin Hub only loads single-file
  *server* plugins (`plugin.json` + `<Name>.plugin.js`). It cannot inject client WebGL/WebGPU
  shaders, the 3D studio, or the sidebar toggle — so this **only works on locally / self-hosted
  TSPS web clients** (not `/host` worlds running the stock client).

## What this adds

- **Particle Studio** at `/?particles=1`: a 3D editor that shows the item on a player, plays
  OSRS animations, and saves particle profiles per item.
- **Particle studio** link in the World Admin panel's **Tools** sidebar, under **Cache editor**.
- A WebGL and WebGPU particle runtime: 16 particle shapes, 22 built-in style presets and 38 RS3
  cape presets (in **Apply preset…**).
- An **Item Particles** client plugin (sidebar) to turn particles on or off, set density, and show
  them on yourself and/or other players.

## Option 1: Run this fork locally

```bash
git clone -b feat/item-particles https://github.com/theoxbsc-hub/tsps.git
cd tsps
echo "CACHE_EDITOR_ENABLED=1" >> .env
npm run setup
yarn start
```

Then open the World Admin panel and click **Tools → Particle studio**, or go straight to
<http://localhost:3000/?particles=1>.

`CACHE_EDITOR_ENABLED=1` turns on the local authoring service the studio saves through. Without it
the studio still opens, but it is read-only.

## Option 2: Add it to your existing TSPS server and client

### Fast path (Git)

From your own TSPS checkout:

```bash
git remote add particles https://github.com/theoxbsc-hub/tsps.git
git fetch particles feat/item-particles
git merge particles/feat/item-particles
```

Prefer not to merge? Apply the branch's changes as one patch instead:

```bash
git diff origin/main...particles/feat/item-particles | git apply --3way
```

Then add `CACHE_EDITOR_ENABLED=1` to your `.env` and restart with `yarn start`.

### Manual path (customised forks)

Copy these four folders and one file as they are:

- `server/plugins/tools/particles/` (data store and the read-only `/api/particles` and
  `/api/rs3-particle-presets` endpoints)
- `client/custom/particles/` (the studio, profile types and the live registry)
- `client/render/particles/` (simulation, atlas and the WebGL/WebGPU renderers)
- `client/game/plugins/particles/` (the **Item Particles** sidebar plugin)
- `server/data/definitions/rs3-particle-presets.json` (the 38 RS3 cape presets)

Then port the small hooks. Each is a few lines; see them with
`git diff origin/main...particles/feat/item-particles -- <file>`:

| File | What the hook does |
| --- | --- |
| `server/plugins/tools/cache-editor/Authoring.CacheEditor.plugin.js` | `GET`/`POST /particles` for saving |
| `server/plugins/tools/WorldAdmin.plugin.js`, `server/plugins/tools/worldadmin/panel/page.html` | Particle studio link |
| `client/rs/model/ModelData.ts`, `client/rs/model/Model.ts` | carry emitters through merge and lighting |
| `client/rs/config/player/PlayerModelLoader.ts`, `PlayerAppearance.ts` | resolve emitters; rebuild on edits |
| `client/render/player/PlayerRenderer.ts`, `client/render/WebGLOsrsRenderer.ts` | WebGL emit, step and draw |
| `client/render/render/frame/render.ts`, `client/render/render/session.ts` | draw after transparent players; dispose |
| `client/render/webgpu/WebGPURenderer.ts`, `webgpu/actors/WebGPUActors.ts`, `actorPlayers.ts` | WebGPU emit and draw |
| `client/game/OsrsClient.ts`, `client/game/OsrsClientApp.tsx` | load profiles; open the studio at `?particles=1` |
| `client/custom/cache-editor/CacheEditor.tsx` | **Particle Studio** button in the cache editor |
| `client/game/plugins/ClientPluginManager.ts`, `client/runelite/client/plugins/index.ts` | register the plugin and its settings |

## Quick workflow

1. **Pick an item.** Search for it in the studio; it appears worn on a player.
2. **Select vertices.** Click a vertex to add an emitter. **Shift+drag** box-adds vertices,
   **Ctrl+drag** (Cmd+drag on Mac) box-removes them.
3. **Style it.** Use the **Look**, **Idle (Standing)** and **Walk / Run Trail** sections, or
   **Apply preset…** for a one-click start. Play Idle, Walk, Run or Circle to preview the trail.
4. **Save** (or Ctrl+S). Equip the item in game and make sure **Item Particles** is on in the
   plugin sidebar.

## Client plugin (**Item Particles**)

Every player gets an **Item Particles** plugin in the web client's plugin sidebar (enabled by
default, no reload needed when toggled):

- **On / Off:** turns item particles off right away and clears active particles.
- **Particle density (`Low` / `Medium` / `High`):** scales how many particles spawn.
- **Show on self:** toggle particles on your own character.
- **Show on other players:** hide other players' particles in busy areas while keeping yours on.

## Troubleshooting

- **Save is greyed out, or says the authoring service is offline:** set `CACHE_EDITOR_ENABLED=1`
  in `.env` and restart the server.
- **Where profiles are stored:** `server/data/definitions/particles.json`. Commit it to ship your
  effects with your world.
- **Game tab not updating:** Save hot-reloads every open game tab in the same browser. If you just
  rebuilt or updated the client, refresh the tab once.
