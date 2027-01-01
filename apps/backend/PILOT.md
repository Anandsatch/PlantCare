# Private PlantCare Worker

The pilot uses a dedicated Worker and a single origin for the application,
weather and photo requests. Keep the original mobile proxy separate. Its
deployment config and paid escalation policy are unsuitable for this pilot.

## Run locally

With the repository dependencies installed, start in `apps/backend`.

```sh
bun run typecheck
bun run test
bun ../web/build.ts
bun run dev:pilot --port 8794
```

At `http://127.0.0.1:8794/`, sign in with the temporary password
printed in the interactive terminal. The launcher generates a new password
on each start and disables inference. Hosted requests reject all passwords
with the reserved `local-only-` prefix. The local launcher uses Wrangler's
experimental required secrets setting to limit environment bindings.
The shell and API both require authentication. A POST to a vision endpoint
returns 503 locally. Weather and place search can still use external services,
so use synthetic locations. Run the tests for mocked success and error paths.

## Service boundaries

- `wrangler.pilot.toml` sends every request through the Worker before assets.
  A missing or invalid password configuration returns 503. Missing or wrong
  credentials return 401. Opening a page without a session shows a sign-in form,
  because an iPhone Home Screen app never shows the browser's password prompt.
  The right password sets a signed, HttpOnly cookie for a year. Changing
  `PILOT_PASSWORD` ends every session. Scripts can use Basic authentication
  as `garden`. Access is for one tester on HTTPS.
  It protects network requests. Previously cached UI and device storage may
  remain available offline after password rotation. Use a trusted device.
- The Home Screen icons and `/manifest.webmanifest` load without signing in, because
  iOS fetches icons without the session cookie. They hold only the app's name, colors
  and artwork. `PUBLIC_FILES` in `src/pilotSignIn.ts` lists them. Everything else needs
  a sign-in. When the artwork changes, rename the icon files, because iOS keeps old copies.
  The build also copies the 180 icon to `/icon-180.png` and `/apple-touch-icon.png`. A signed-out
  Safari can't update its saved page, so it may still ask for the old name. Keep both copies current.
- The Worker accepts GET `/health` and GET `/api/weather?lat=…&lon=…`.
  GET `/signin` shows the sign-in form, or returns to the app if already signed
  in. The offline shell uses it because its cached pages cannot show the form.
  POST `/api/identify` and POST `/api/diagnose` require `X-Device-Id`
  (8–128 characters) and a multipart `image` file. The device ID has no
  authority over access or limits. The maximum envelope is 9 MiB, the file
  limit is 8 MiB, and the client prepares a resized, metadata-free JPEG.
  Google, or OpenRouter and its selected provider, receive that image. Only use test
  images cleared for that purpose.
- One SQLite-backed Durable Object reserves quota atomically before calls.
  The two vision routes share four attempts per UTC minute and 40 per UTC
  day. Weather has separate limits of 12 per minute and 240 per day.
  Malformed and failed attempts count. A full window returns 429 with
  `Retry-After`. A failed counter never grants access.
- `/api/garden` keeps the shared garden in a second Durable Object, `Garden`: plants,
  photos and removals. [The plan](../../plans/shared-garden.md) lists its requests. It has
  its own limit of 600 requests per minute and 10,000 per day. A change must name the
  revision it is based on. If the plant has changed since, the reply is 409 with the
  current version. Fields the server doesn't know are refused, so release the server
  before an app that sends new ones. Unused photos and the data of removed plants are
  deleted after 30 days, the next time something is saved.
- To put the shared garden back as it was at a time in the past 30 days, save a backup file from
  the app first, then run this. `curl` asks for the password.

  ```sh
  curl -u garden --json '{"to":"2027-01-15T09:00:00-05:00"}' "$PILOT_URL/api/garden/restore"
  ```

  The answer holds the number of plants and an `undo` text. Keep it. Send it as `to` to go back.
  The garden gets a new ID, so each device adds back any plant or history the restored garden lacks. A
  plant removed after that time returns. If the answer is `restored_without_new_id` or the
  connection breaks off, send `{"to":"renew"}` right away. It only assigns the new ID. Cloudflare restores to
  its own save points, so expect a state a minute or more before the time you ask for. An `undo` is exact.
  If the answer is `restore_unavailable`, nothing changed and `reason` says why, such as a time before the
  garden existed. Local previews can't restore, because Cloudflare keeps no history there.
- Each image request first asks Google's free Gemini Flash-Lite models directly, at
  most 8 seconds each. A Google request can't carry a price cap, so use a key from
  a project with billing off. Google may use free-tier photos to improve its
  products. Set `GOOGLE_API_KEY` to `disabled` to skip this step.
- A model only picks codes. It must say whether the photo shows a plant, then choose a
  species or condition from the lists in `src/llm/plantOnly.ts`. Names and care steps shown
  in the app come from that file. A photo without a plant gets a fixed refusal, and any
  other text from a model is dropped. Uploads with extra fields or files return 400.
- A health check may also carry one `care` field with watering details: species, indoor or
  outdoor, schedule, recent waterings, next care date and last soil check, as whole days.
  `src/llm/care.ts` checks every value and writes it into the prompt in fixed words. The plant's
  name is never included. For a clear watering problem, the model may answer with the days until
  the next soil check. A number outside the limits in that file is dropped.
- If Google fails, it makes one OpenRouter call of at most 22 seconds, and up to
  two more if the free models quickly report they are busy. Each call lists up to
  three free image models, and OpenRouter
  [moves to the next](https://openrouter.ai/docs/guides/routing/model-fallbacks)
  when one is busy or down. If a listed model is retired, every request fails
  with 502 until `PILOT_MODELS` is updated.
  [Provider settings](https://openrouter.ai/docs/guides/routing/provider-selection)
  set prompt, completion, request and image price ceilings to zero. No
  paid upgrades. A free vision model may be unavailable.
  A busy or briefly unavailable provider returns 503, timeouts 504 and invalid output 502.
  These limits cover model usage only. Check hosting quotas separately.
- Wrangler provisions a dedicated weather KV binding. Its cache stores
  approximate location keys for one hour. The pilot disables Worker
  observability and adds no application logs. Keep raw requests, credentials,
  actual locations and photos out of verification records.

## Private release checks

1. Build the client and inspect `../web/dist` for unexpected files. Validate
   packaging with `bunx wrangler deploy --dry-run --config wrangler.pilot.toml`.
   Check the target account and URL before a live release.
2. Use the pilot config for all release operations. Confirm HTTPS and the
   isolated Worker name. Store a random 20–128 character printable ASCII
   password (no spaces) and dedicated restricted provider keys in the
   approved secret store. Provision `PILOT_PASSWORD`, `OPENROUTER_API_KEY` and `GOOGLE_API_KEY`
   through the Worker secret interface. Never put real values in source,
   CLI arguments, browser storage or plaintext config. Verify the KV,
   Durable Object migration and asset bindings on the selected account.
3. From a clean browser, confirm unauthenticated requests to the shell,
   Worker script and API return 401, and that the manifest and each icon it
   lists return 200. Sign in and check the
   authenticated health response. Confirm iPhone standalone installation,
   relaunch, offline reads and recovery when credentials expire.
4. Submit one sanitized plant fixture through each photo route. Confirm
   valid results and zero model charges. Record build, date, verifier,
   status and the returned `X-Vision-Model` value when available. Report
   missing provider evidence separately. Confirm weather with a synthetic
   location. Do not intentionally consume live quota to test limits.
5. If validation fails, stop the pilot or roll back the Worker and assets
   together. Cloudflare can't roll back past the release that added the `Garden`
   class. To undo that one, revert the code, keep the `v2` migration and the `Garden`
   class in place, and deploy again. Never delete the class. That deletes every plant in it. Revoke access and provider credentials if needed. Preserve
   device data for diagnosis without sharing it.
