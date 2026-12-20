# Metroform

A single-player metro management game for desktop browsers. You build stations, track and lines; the seeded city grows around the service you provide.

```sh
npm install
npm run dev        # http://localhost:5173
```

## Playing

The title screen offers three modes:

- **Organic City:** a budget, fares and running costs. Ridership unlocks new regions and technology (elevated track, tunnels, signalling, stock). When money runs low, a recovery loan is offered, so a city never fails permanently.
- **Sandbox:** unlimited funds, with all land and technology unlocked.
- **Zen:** no money and no disruptions.

A seed regenerates the same city. Lines are drawn through stations; any empty ground you click becomes a new station. Track routes itself along 45° bends, and you can then edit its waypoints. Trains are spaced evenly on their own; timetables, express skips, fleet size, car count and upgrades are set in the line and train inspectors.

### Controls

| Action | Input |
|---|---|
| Select / Station / Line / Track / Junction / Demolish | `V` `B` `L` `T` `J` `X` |
| Cycle build level (surface, elevated, tunnel) | `Tab` |
| Finish a line | double-click, `Enter` or right-click |
| Close a loop | click the first stop again |
| Remove the last stop or waypoint | `Backspace` |
| Cancel | `Esc` or right-click |
| Delete the selected station or track | `Delete` |
| Move a station | drag it once it is selected |
| Undo / Redo | `Ctrl+Z` / `Ctrl+Y` (or `Ctrl+Shift+Z`) |
| Pause / resume | `Space` |
| Speed 1×, 2×, 5×, 10× | `1` `2` `3` `4` |
| Cycle overlays (demand, coverage, crowding, congestion) | `O` |
| Ambience view (hides the UI and drifts the camera) | `H` |
| Pan | drag, right/middle drag, `WASD` or the arrow keys |
| Zoom | mouse wheel (zooms toward the cursor) |

The top bar also has Analytics, History (scrub back through earlier network states), Saves (slots, import and export), Settings (volume, labels, shadow quality, map PNG export) and Help.

## Architecture

```
src/sim/     Deterministic simulation (pure TS, no DOM). Seeded RNG, worldgen,
             network + octilinear geometry, routing, demand, trains, city growth,
             events, economy, serialisation. Unit-tested with Vitest.
src/game/    sim.worker.ts runs the sim in a Web Worker; client.ts is the main-thread
             proxy (commands, undo/redo, frames); storage.ts holds IndexedDB save slots.
src/render/  Three.js renderer with a fixed orthographic camera at 56°: terrain,
             instanced beveled buildings, track/line ribbons, trains, overlays, labels.
src/ui/      React shell: tools (input state machine), inspector panels, modals.
src/audio/   Generative Web Audio ambience (no audio files).
```

- **Determinism.** All randomness comes from the seeded RNG held in the sim state. The same seed and the same command log give the same city. The simulation advances in fixed 2-second ticks, independent of frame rate.
- **Worker boundary.** The UI sends commands. The worker answers with results and posts snapshots:
  - network changes, as they happen;
  - stats, at most twice a second;
  - train positions every tick, as a packed `Float32Array`.

  The renderer interpolates train positions between ticks.
- **Saves.** A versioned JSON document containing the sim state plus the network history (`SAVE_VERSION` in `src/sim/sim.ts`):
  - Autosave runs once per game day and when the tab is hidden.
  - Imports are validated before loading.

## Checks

```sh
npm run typecheck
npm run lint
npm test
npm run build      # outputs to dist/
```

## Deploying

### Vercel

Live at https://metroform-ten.vercel.app. `vercel.json` sets the Vite build, the `dist` output and immutable caching for `/assets/*`. Deploy with `npx vercel deploy --prod`.

### Cloudflare Pages

The build is a static site, so no server or functions are needed.

1. Push the repository and create a Pages project connected to it.
2. Use the build command `npm run build` and the output directory `dist`.
3. `public/_headers` gives the hashed files in `/assets/*` immutable caching.

To deploy without Git: `npx wrangler pages deploy dist`.

## Limitations

- **Desktop only.** It needs a mouse and keyboard; touch input is not supported.
- **City size.** The map is 128×128 cells, about 13 km per side. Very large networks (hundreds of stations) slow down routing at 10× speed.
- **Train model.** Trains follow the train ahead with a signalling margin that depends on the signal tier. Junctions and platforms are first come, first served; there is no conflict-aware dispatching.
- **Map export.** It captures the current view only, not the whole map.
- **History playback.** It steps through one network and city snapshot per game day, not a full replay of the simulation.
- **Bundle size.** It is about 880 kB minified (240 kB gzipped), mostly Three.js.
