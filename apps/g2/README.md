# Agent Control Tower: G2 app

Vite app for Even G2 / R1. It has two build modes.

| Mode | Build | Relay | Token storage |
|---|---|---|---|
| Local (default) | `npm run build` | Same-origin `/g2-api/*`, `#pair=` fragment | Memory only |
| Cloud | `ACT_API_ORIGIN=https://<api-host> npm run build:cloud` | `<origin>/v1/*` | Even Hub bridge storage, only in `src/storage.js` |

`ACT_API_ORIGIN` must be an `https://` origin or `http://127.0.0.1:<port>` (no path, no wildcard). Anything else fails the build. An empty value selects the local mode and removes any stale `public/widget/` files.

## Cloud build outputs
- `dist/`: the app. `dist/widget/manifest.json` and `layout.json` are copied from `public/widget/`, which `scripts/manifest.mjs` generates (git-ignored).
- `app.cloud.json`: the Even Hub manifest for the cloud build (git-ignored, generated). The local `app.json` is unchanged.
- Pack the cloud build with the cloud manifest, not `app.json`. Command (verify against the installed `evenhub` CLI version): `evenhub pack app.cloud.json dist -o agent-control-tower.ehpk`.
- Local mode packs with `app.json` as before.

## Publishing notes
- `package_id` of the cloud build is `com.takahiro.agentcontroltower` (fixed in `scripts/lib.mjs`, `buildAppJson`). It must not change after publishing. The local-relay `app.json` is for development only.
- The Widget files (`public/widget/manifest.json`, `layout.json`) follow the official Even Hub Widget example (GET data request with the compatibility fields, `notify` declared). `evenhub pack` (CLI 0.3.1) validates them; the installed Private build connected the Widget and received notifications in device tests.
- `min_app_version` is 2.5.0 because Widgets and notifications need Even Realities App 2.5.0 or newer.
## Tests
`npm test` runs everything with `node --test`. No network, SDK or DOM is needed.
