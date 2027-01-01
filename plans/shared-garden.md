# Shared garden

Status: IN PROGRESS. Approved 2026-12-31. Steps 1 to 4 are built. Step 4 is not released yet. It needs the restore command, backup files from both copies and the live checks below first.

## Why

Plants live in the browser's storage. An iPhone keeps Safari's storage apart from a Home Screen app's, so plants saved in one are missing in the other, and losing the phone loses the garden. The [web pilot](web-pilot.md) accepted that. Real use showed it is the wrong trade.

**Success:** after signing in, the same plants, photos and history show in Safari and the Home Screen app. A new device gets the garden back by signing in.

## What people will notice

- The first time each copy connects, its plants are added to the shared garden. Nothing on the device is removed.
- A change shows in the other copy the next time that copy is opened or brought to the front while online.
- Everything still works offline. Changes are sent when the app is next open and online. An iPhone does not run a web app in the background, so a change made offline stays on that device until then.
- One quiet line in the garden says where things stand:

      Saved to your shared garden
      3 plants have changes waiting.
      Sign in to update your shared garden.    [Sign in]

- "Remove plant" on the plant page, with a confirmation.
- Backup files stay. The backup page no longer says plants are saved only on this device.

## Goals and limits

- Never lose a watering, health check or plant because two copies changed at once. If both changed a photo, keep the replaced one on the server for 30 days.
- Stay on Cloudflare's free plan.
- Not included: separate accounts, sharing with other people, live updates while both are open, watering reminders. Everyone with the password sees the same garden.
- The garden's location stays on each device, so an outdoor plant's date can differ until the location is set in both.
- It would be a failure if the app became slow, needed a connection, or silently replaced newer history with older.

## Approaches

| | How it works | Trade-off |
|---|---|---|
| 1. Latest copy wins | The device that saves last replaces the plant | Simple, but a watering logged offline can vanish |
| **2. Combine changes (proposed)** | Each device remembers the last shared version and sends only what it changed | Keeps both sides' history. Needs careful merge tests |
| 3. Server only | Every tap goes to the server | One copy, but nothing can be saved offline |

## Storage

One new SQLite-backed Durable Object, `Garden`, in the existing pilot Worker. The Worker already uses this kind of storage for limits.

- It handles one change at a time, so two devices cannot overwrite each other.
- It allows values up to [8 MB](https://developers.cloudflare.com/durable-objects/platform/limits/). The app accepts photos up to 3 MB. D1 stops at [2 MB](https://developers.cloudflare.com/d1/platform/limits/). R2 would add a second service to keep in step.
- The free plan includes 5 GB per account.
- It can be [restored to any point in the past 30 days](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).

Tables: `plants` (id, revision, JSON without the photo, photo hash, removed date), `photos` and `pieces` (SHA-256 hash, and the bytes in 1 MB pieces, because some runtimes stop at 2 MB) and `meta` (current revision, a random garden ID).

## Requests

The pilot Worker refuses unknown API paths today, so `/api/garden` is added to its allowlist, with a `Garden` binding and migration in `wrangler.pilot.toml`. All requests use the existing sign-in and same-origin checks, with their own limits so they cannot use up photo checks.

| Request | Result |
|---|---|
| `GET /api/garden?since=<revision>` | Garden ID, current revision, and the ID and revision of each changed plant |
| `GET /api/garden/plants/<id>` | One plant |
| `PUT /api/garden/plants/<id>` with the revision it was based on | Saved, or 409 with the current version |
| `DELETE /api/garden/plants/<id>` with the revision it was based on | Marked as removed, or 409 with the current version |
| `GET` and `PUT /api/garden/photos/<hash>` | Raw photo bytes |

A free Worker gets [10 ms of processing per request](https://developers.cloudflare.com/workers/platform/limits/). So plants travel one at a time and photos as raw bytes, streamed to the Durable Object, which checks the hash and the JPEG header. A plant is refused until its photo is stored. A photo is removed only after no plant has used it for 30 days.

The plant checks in `backup.ts` move to a shared file, so the server, the app and backup files accept exactly the same data.

## Combining changes

A separate `plantcare-sync` database on each device holds the last shared version of every plant. The garden database does not change, so an earlier release can still open it.

A plant has unsent changes when it differs from its last shared version. No flag has to be kept in step.

A removal is different. It is written down in `plantcare-sync` when the owner confirms it, before the plant leaves the garden database, and kept until the server confirms. A plant that is merely missing on a device is downloaded again. Otherwise cleared storage would look like the owner removed everything.

If the server has a newer version, compare both sides with the last shared version:

| Part | Rule |
|---|---|
| Waterings and health checks | Apply the additions and removals from both sides |
| Watering dates | Follow their watering |
| Name, schedule, photo, place, species | Take the side that changed. If both did, the one sent last wins |
| Soil check and moved date | Take the later one. A newer watering still clears a soil check |
| Removed on one side, changed on the other | Keep the plant, with the change |

Two waterings less than a minute apart become one, keeping the earlier. Two entries for a past day become one if the day matches, because each stores noon in its own time zone. A request sends the plant's whole state, not a step to repeat, so sending it again after a lost reply has no further effect.

**Lost replies.** The server may have saved a change even though the device never heard back. If the owner then undoes it, the server's copy looks like news from the other device, and the change would return. So `plantcare-sync` also keeps each version sent since the last shared one, until the server confirms. When it still can't tell an undo on the other device from a message that never arrived, it keeps the entry. An undo may then have to be repeated, but no history is lost.

**Order of saving.** Save the combined plant on the device first, then the server's version as the last shared one, then send. The other way round, an app that stops in between would treat the other device's new entries as removed here. One small gap remains: if the app stops between the two saves and an entry that just arrived is undone on either device before the next try, that entry comes back once. Nothing is lost.

**First connection.** There is no last shared version, so keep everything from both sides. If the same plant exists in both, for example from a backup file, combine its history and keep the server's name and photo. The same real plant added by hand in both places has two IDs and will appear twice. The app cannot safely guess, so the owner removes one. The app has no way to remove a plant today, so that comes first.

A plant the server lists as removed stays removed, even if a device still has an old copy. The server keeps its last data for 30 days, and the device adds anything only it had by saving the plant and then removing it again, so it can be brought back. A device that already knew about the removal is different: a plant put back there, for example from a backup file, returns to the shared garden. Restoring a backup file notes the same, so it also works on a device that has never connected.

**Writes during an update.** Read the plant again in the same transaction that saves the combined version. If it changed meanwhile, combine again. Only one tab updates at a time, using a Web Lock.

**Open forms.** New data must not redraw a page while someone is typing. Show it when they leave the form.

**A restored server.** `POST /api/garden/restore` puts the garden back to a time in the past 30 days. The [service runbook](../apps/backend/PILOT.md) has the command. It assigns a new garden ID. Devices then treat it as a first connection, so newer plants on a device are added back. A plant removed after the restored point also returns, and can be removed again.

## Safety and privacy

- Plant names, photos and history will be stored in the owner's Cloudflare account. Location and forecast settings will not.
- Sending is one-way safe: the device keeps its copy until the server confirms, and also after that.
- An empty or failed server reply never removes local plants. Only an explicit removal does.
- An app version that meets a newer data format stops sending and asks to be reopened.
- Changing the password signs devices out but keeps the garden.

## Order of work

Each step is its own pull request and can be released alone.

1. **Remove a plant.** Confirmation, and a reminder that history goes too.
2. **Server storage.** Table setup, requests, limits and shared checks. Nothing in the app uses it yet.
3. **Combine changes.** The merge rules as pure functions, with tests only.
4. **Connect the app.** Sending, receiving, first connection, status line and updated backup text. Before release, save a backup file from both copies.

Steps 1 and 4 both touch removal. Until step 4, removing a plant only affects that device.

## Checks before release

- Merge tests with random sequences of changes on two devices, in any order, with repeated and lost replies. Both must end up the same with no history lost.
- A device whose garden storage was cleared gets every plant back and removes none from the server.
- A browser test with two separate profiles: first connection, both offline, both edit one plant, undo, remove, expired session, server failure partway, full storage.
- Processing time for the largest allowed photo and a plant with ten years of waterings, on the live Worker with test data. Done 2026-12-31 on a temporary copy: at most 5 ms in the Worker.
- A practice run of restoring the server to an earlier point. Done 2026-12-31 on the same copy, with the undo and two devices adding back newer plants.
- On the iPhone: Safari and the Home Screen app show the same garden, then again after Airplane Mode changes in both.

## Decisions

- Plant photos and history are stored in the owner's Cloudflare account. An automatic backup to Google Drive may follow later.
- Open: whether the garden's location should stay on each device. The plan assumes it does.
