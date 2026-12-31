# PlantCare web pilot

## Decision and scope

Test daily plant care on one iPhone before choosing native distribution. Build a Home Screen web app alongside the native client. Keep the existing Expo app and its database untouched. Import only portable TypeScript from it. The pilot does not transfer data between devices or between Safari and an installed app. Install first, then create the garden in the installed app. Local data may disappear if the user clears site data or removes the app. Use test plants until backup and restore are available.

| Deliverable | Prerequisite for integration | Test that decides readiness |
|---|---|---|
| Installable shell | Private HTTPS origin for device tests | Launch from Home Screen twice, then reopen offline |
| Private service | Worker bindings and private access | Denied and over-limit requests consume no provider calls |
| Garden | Shell | Save, log one watering, reopen offline and recover the same plant |
| Identification | Garden and private service | Correct a suggestion and save exactly one photo and plant |
| Garden weather | Garden and weather route | Set a location once, change it, clear it and verify the schedule each time |
| Diagnosis | Shared photo input and private service | Check a saved plant or an unsaved photo without changing the garden |
| Field trial | Verified private build and explicit tester start | Review 14 daily entries and make a distribution decision |

## 1. Installable web shell

Use a small browser TypeScript entry, bundled with Bun. Keep the app on a single origin with the Worker. Hash routes handle garden, new plant, detail and diagnosis, including browser Back. Use an accessible modal for garden weather. Render the empty state with a clear add action, followed by a compact illustrated field guide list once plants exist. Follow Conservatory cream #FAF6EE, forest #1F3826, water #A8C5D9, sage #B8C5A6 and tan #C9A873. Use local Fraunces for titles and Inter for controls. Keep hand-drawn botanical art separate from the user's own photos. Give controls at least 44 px of touch space and support narrow viewports, dark mode, focus and reduced motion.

    PlantCare                         Garden weather
    My garden                           Add plant
    Plant photo   Name and species      Care status
                  Last watered
    ------------------------------------------------
    Check a plant photo

Ship manifest, standalone display, touch icons, safe-area spacing and a service worker. Version the shell cache by content. Precache only the known static files after a complete, authorized load. Exclude API paths, third-party requests, credentials and uploaded photos from the cache. Wait for old tabs to close before activating new assets. On offline launch show a connectivity notice, retain manual care and let the user retry network actions. A cached shell is available to anyone with the unlocked device. Private access protects network requests.

## 2. Private service boundary

Serve the static build and a small allowlist of routes from a separate pilot Worker. Protect static assets and service calls with a sign-in page and a session cookie on HTTPS. An iPhone Home Screen app never shows the browser’s own password prompt. Generate a temporary password for local previews. Keep real credentials in a secret store and bind them on the server. Require same-origin photo requests, validate image uploads, and reject oversized or invalid input. Keep locations, photo bytes, authorization headers and model prompts out of logs. Check access again on every API call.

Use a shared server-side limiter before vision inference. Default to zero paid spend with free-only routing and no paid escalation. Fail closed if a binding or provider is unavailable. Keep timeouts bounded, make retries explicit and distinguish unavailable service from low confidence. Configure a real weather cache for the private environment before deploying. Exercise health, unauthorized, quota, transient failure and both vision paths using fixtures before a live request. Before release, verify two stripped plant images on the private origin and record the model, build and results.

## 3. Local garden and watering

Use a versioned IndexedDB store keyed by a random plant ID. Each record contains a nickname, species label and canonical slug, indoor flag, an optional legacy interval, compressed JPEG bytes and ordered watering times in UTC milliseconds. Use a single read/write transaction to check the latest entry and insert each watering in time order. A missed watering uses the selected local date at noon. Reject dates from today onward and skip a date that already has a watering. Disable repeat submissions in the UI. Wait for transaction completion before showing success. Keep the form if storage fails. Never silently reset a broken database.

Map manual species names onto the existing interval table and reuse the native watering engine. New plants use the species schedule automatically. Unknown species without a fixed interval and plants without history show Check soil. Tapping it records how the soil feels, as described in the [Check soil flow](check-soil-flow.md). Use elapsed milliseconds for decisions and local calendar days for the Monday–Sunday ledger. Check equality at half and full intervals, daylight saving transitions, timezone changes, repeated taps, reloads, loss of connectivity and quota failures. Confirm list and detail use the same rule. Show the garden in three sections: needs water (latest first), Check the soil, and All set. Days late is today’s date minus the date the plant was due. On the garden page, tapping a plant’s label opens a bottom sheet to mark it watered or answer the soil question. One button marks every plant that needs water. Each change offers Undo.

## 4. Photo identification

Offer camera and library from the add form. Decode locally, constrain output dimensions, re-encode as JPEG to discard metadata, and identify only when the person chooses “Identify from photo” under Species. Selecting a photo sends nothing. Without a photo, the species menu asks for one first, and choosing it again retries. Keep the manual path available without connectivity or a photo. POST a multipart image to /api/identify. Treat model output as text. Fill the editable species field for matches at or above 70% confidence, require confirmation for tentative suggestions and preserve the draft after denial, retake, invalid input or a failed request. Store the stripped photo only with the confirmed plant. Cancel obsolete requests and release preview URLs.

## 5. Garden location and forecast

Offer one-time foreground location on a tap or a typed town, city or ZIP code. When several places match, ask which one. Explain the purpose before permission. Preserve leading zeroes. Resolve places through disclosed lookup services and round the coordinates before sending a weather request. Require confirmation and persist one garden area locally. Never update it automatically when the phone moves. Allow replacement or clearing. Invalidate pending and cached forecasts when the area changes.

Fetch /api/weather for the selected area. Verify local forecast dates and freshness. Apply the existing two-day rules only to outdoor plants with a known base interval and no override. Rain over 5 mm adds two days, heat over 30 °C removes one, and the combined result stays within 1–30 days. Explain any adjustment. No location, denied permission, stale forecast, loss of network or a failed response must visibly fall back to the base schedule. Test both threshold boundaries, place search errors, denial, clearing, changing location and late responses.

## 6. Photo diagnosis

Reuse the photo pipeline with /api/diagnose from the garden and plant detail. Keep quick checks transient. Show a tentative cause, confidence and a next action. Treat healthy, unclear and off-topic results separately. Do not invent a condition when the provider fails. Test cancellation, replacement, low confidence, quota, timeout and offline failure. Verify the number of plants and watering events stays unchanged.

## 7. Device trial and release decision

Run the [field protocol](web-field-trial.md) only after integration tests and private HTTPS checks pass and the tester opts in. Keep test evidence private. If a new build fails, restore the previous static bundle and Worker together, keep the same origin and database, and confirm stored records still open. Never use site-data deletion as a rollback. Revoke access and disable provider calls if service access or cost controls fail.
