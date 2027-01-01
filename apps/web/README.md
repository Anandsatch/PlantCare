# PlantCare in the browser

A private, single-user Home Screen app for testing daily plant care. The [technical plan](../../plans/web-pilot.md), [service runbook](../backend/PILOT.md) and [device trial](../../plans/web-field-trial.md) describe the release checks.

## Local loop

From the repository root, with Bun and the existing workspace dependencies installed, run

```sh
bun run web:check
bun run web:dev --port 8794
```

Open http://127.0.0.1:8794/ in a clean profile. Sign in with the temporary password printed in the terminal. A restart generates a new password. Hosted requests reject local preview passwords. The local Worker disables AI calls. Use a test plant and synthetic area for weather. Place search sends a US ZIP to Zippopotam.us. Town names go to Open-Meteo, as do codes that Zippopotam.us cannot resolve. The forecast service receives approximate coordinates.

The app uses the native project's local font packages and portable watering and species modules. No additional browser runtime dependencies are needed. Rebuild with `bun run web:build` after source edits. Close all tabs for this origin and reopen to activate a new service worker. The build prints the shell hash. In browser storage it appears as the suffix of the PlantCare cache name.

## Shared garden

`src/sync.ts` decides when to share and keeps what this device remembers in its own `plantcare-sync` database. `src/exchange.ts` does one round with the server, and `src/combine.ts` holds the rules for two versions of a plant. [The plan](../../plans/shared-garden.md) explains the order of saving. Keep that order, or an app that stops partway can lose history.

## Browser regression checks

Use a fresh session for browser tests. In a terminal at the repository root, run the following commands in the same shell. The tests use Node with Playwright installed in the test environment. For an external installation set `NODE_PATH` to the directory containing the Playwright package. Chrome uses the locally installed Chrome channel. For WebKit, install the matching Playwright WebKit browser in the test environment.

```sh
export PLANTCARE_TEST_ID="$(bun -e 'console.log(crypto.randomUUID())')"
bun run web:dev --port 8794 &
# Wait for the local Worker to be ready.
node apps/web/test/garden.browser.cjs
node apps/web/test/photos.browser.cjs
node apps/web/test/identify-button.browser.cjs
node apps/web/test/next-care.browser.cjs
node apps/web/test/last-watered.browser.cjs
node apps/web/test/remove-watering.browser.cjs
node apps/web/test/remove-plant.browser.cjs
node apps/web/test/full-photo.browser.cjs
node apps/web/test/health-history.browser.cjs
node apps/web/test/adjustment.browser.cjs
node apps/web/test/backup.browser.cjs
node apps/web/test/sign-in.browser.cjs
node apps/web/test/page-sweep.browser.cjs
node apps/web/test/shared-garden.browser.cjs
ENGINE=webkit node apps/web/test/garden.browser.cjs
ENGINE=webkit node apps/web/test/photos.browser.cjs
ENGINE=webkit node apps/web/test/page-sweep.browser.cjs
ENGINE=webkit node apps/web/test/shared-garden.browser.cjs
```

These use disposable browser contexts. Only `shared-garden.browser.cjs` uses the local server's shared garden, and it empties that first. In the others, `sign-in.cjs` keeps plants out of it. The garden test covers the real service worker, IndexedDB writes, history and offline reopening. For WebKit it stops a loopback proxy and simulates the browser's online indicator. The photo test covers automatic identification on camera and library selection, retries and manual corrections. It uses a synthetic image, removes a metadata marker and checks the saved bytes after reopening. Photo responses, place search and forecast data are controlled fixtures. The browser checks cannot verify the icon, permission prompts or persistence on a physical iPhone. Keep the deployment steps separate from the local tests.
