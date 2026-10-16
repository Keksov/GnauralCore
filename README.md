# GnauralCore

Owned location for the extracted audio core product.

Current ownership:

- `cli`
- product-local Pascal audio vendor tree under `cli/vendor/uos`
- product-local Gnaural control protocol under `cli/common`
- `server`
- audio UI modules from `ui`

No compatibility shim remains under `pas/gnaural`.

Public entry points (since GCY4.1, plan `gnauralcity`, GCY-D14):

- Hosts and other modules import this component **by package name, only through the entries declared in `exports`** — never a deep path. Inside the component its own files are imported by relative path.
- `@gnauralcore/ui` (`ui/package.json`): `.` (`gnauralModule`, `createGnauralPlugin`), `./module`, `./plugin` (also the `MenuNode` type), `./widgets` (`useAudioStore`, `useAudioTransport`, `loadGnauralScheduleView`, `loadGnauralTransportControls` — embedded audio widgets, GCY-D20), `./protocol` (the browser↔server protocol, for browser and server alike), `./i18n`.
- `@gnauralcore/server` (`server/package.json`): `.` (`server/index.ts` — `createGnauralServerModule` and its API/host types, the settings store, `checkNewProjectDefaults`) and `./testing` (`server/testing.ts` — for host tests only; production code never imports it).
- The repo root `package.json` is `@gnauralcore/core` — scripts only.
- A host UI lists `ui/` in `hostUi.modulePackages` (HostKitCore's factory turns `exports` into exact aliases and `paths`); a host server maps the names with `paths` in its `server/tsconfig.json`. A new need is a new entry here: a new `ui` entry needs every host's generated `tsconfig.hostkit.json` regenerated (`validate-qa.js` reddens until it is), a new `server` entry a `paths` key in the server tsconfig of each host that uses it.

UI composition contract:

- `ui/package.json` declares the source-level public entrypoints used by host products.
- The package root stays minimal and re-exports only `gnauralModule` and `createGnauralPlugin`; everything else goes through the declared subpath exports.
- `ui` exports `gnauralModule` for route, settings-tab, and locale-message contributions.
- `ui` exports `createGnauralPlugin` for runtime wiring; the host must provide the shared `ws` adapter before rendering Gnaural pages.
- The host also passes the shell's naming function, `createGnauralPlugin({ ws, hostKey })` (`hostKey` from `@hostkit/app/host-keys`; GCY4.3, GCY-D22): every localStorage key of the component's view is `<host prefix><name>`, built by `ui/view-keys.ts` at the moment of use — one prefix per host, `configureHostKeys({ keyPrefix })`, the same that names the panel framework's keys and the language key (MindWave `mindwave-`, its saved view stays in place; Gnauralcity `gnauralcity-`). A new view key is added to `VIEW_KEY_NAMES` there; the lock `ui/view-keys.test.ts` holds MindWave's names byte for byte.
- Gnaural owns its module-local navigation namespace, including `nav.audio`.
- Host shells such as MindWaveCore own only shell concerns like top-level navigation, archive/log pages, and app bootstrap.
