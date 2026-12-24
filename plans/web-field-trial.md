# Two-week iPhone field protocol

Start with a verified private build, a willing tester and test plants. Record the build identifier, browser and iOS versions, connection and start date in private test notes. Keep personal photos, GPS coordinates, credentials, raw logs and addresses out of evidence. Use stripped test photos and synthetic areas.

## Before starting the clock

1. Check the private URL refuses unauthorized access. Sign in, then use Safari’s Share menu to add the app to the Home Screen with Open as Web App enabled. Launch from the icon. Confirm standalone appearance and sign in again there if needed.
2. In the installed app, save one indoor plant and one outdoor plant. Verify a cold launch shows the same records. Confirm Airplane Mode still allows a cold launch, offline watering and a second launch. Restore connectivity.
3. Verify private health and both photo operations with a controlled image and record the serving model if available. Check that both quota and access failures are recoverable. Verify the garden still works without a forecast. Stop here if local history is lost, an API bypasses access checks or an unexpected charge occurs.

## One entry per day for 14 consecutive days

Use one line per calendar day, including missed days. Record what actually happened. Do not water just to exercise a button.

| Day and local date | Opened? | Advice, action and reason | History intact? | Scenario and result | Build and connectivity |
|---|---|---|---|---|---|
| Example only | Yes | Check soil, answered Damp, skipped | Yes | Cold launch passed | Test build, Wi-Fi |

- Days 1–3. Confirm manual entry, “Identify from photo” with both photo inputs, marking one plant and then all plants watered from the garden page, undoing each, editing a plant’s name, photo and watering interval, a manual correction and one deliberate double tap on Mark watered. Check that only one event appears.
- Days 4–6. Allow location once, confirm the area, then deny permission and search by ZIP and by a town name that several states share. Change and clear the area. Compare the indoor schedule against the outdoor plant.
- Any day a plant shows Check soil. Answer the question, then note whether the soil really was ready on the recheck date. Too early or too late both matter, because the wait times are guesses.
- Days 7–9. Log a missed watering offline, check for duplicates and verify the weekly ledger, a return to service and another cold launch. Compare saved counts.
- Days 10–12. Try diagnosis on a saved plant and an unsaved photo. Retake and cancel. Record uncertain results and whether the next step was useful.
- Days 13–14. Repeat the highest-friction task. Compare final watering history to entries and look for lost or duplicated records.

## Decision record

Record days used out of 14, missed days, useful decisions, lost or duplicate events and recurring friction. For every failure, record the smallest reproduction, device/build, expected and observed behavior and retest result. Separate service outages and implementation defects from reproducible browser limits. Recommend staying on web if the routine works. Consider native only for a specific verified limitation that matters to the tester. Record verifier, date, build and outcome. Leave unresolved checks open.
