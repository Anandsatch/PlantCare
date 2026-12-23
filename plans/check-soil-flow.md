# Check soil flow

Status: accepted and built in the web app. The wait times are still guesses to test in the [field trial](web-field-trial.md).

## Problem

This describes the app before the change.

"Check soil" tells people to do something and then gives them nowhere to put the answer. On the web app the label is not tappable. The only action nearby is Mark watered, which is wrong when the soil is still damp.

The [field protocol](web-field-trial.md) uses "Check soil, still damp, skipped" as its example of a normal day. The app cannot record that day.

The label appears for three reasons. One clears only after a watering is logged, and one never clears:

| Why it shows | When it goes away today |
|---|---|
| The last watering was between half and all of the interval ago | At the full interval, when it becomes Water today |
| No watering has been recorded | Only after a watering is logged |
| The species has no schedule. This covers 8 of the 18 named species in the picker | Never. Logging a watering does not change it |

## Options considered

| Option | For | Against |
|---|---|---|
| A. Explain how to check soil | Smallest change | Still a dead end. The same label is there tomorrow |
| B. Ask "Did you water it?" | Reuses Mark watered | Skips the check, and pushes people to water damp soil |
| **C. Ask how the soil feels, then act on the answer (chosen)** | Every answer leads somewhere, and the label changes | Stores one new value for each plant |

## Flow

Tapping Check soil on the plant page, or "Check the soil first" under Water today, opens a panel in place. It asks "How does the soil feel?" and says to push a finger in up to the first knuckle, about an inch.

```mermaid
flowchart TD
  A[Check soil] --> B{How does the soil feel?}
  B -->|Dry| C[Time to water]
  C -->|I watered it| D[Log a watering now. The schedule restarts]
  C -->|I'll do it later| E[Water today, until a watering is logged]
  B -->|Damp| F[All set, until a short wait ends]
  B -->|Wet| G[All set, until a longer wait ends. Suggest checking drainage]
  B -->|I'm not sure| H[Show the wooden stick test]
  H --> B
  F --> A
  G --> A
```

| Answer | Label becomes | Message |
|---|---|---|
| Dry, watered | The usual status after a watering | Watering saved. |
| Dry, later | Water today | You found dry soil on Dec 21. Water it, then mark it watered. |
| Damp | All set | You found damp soil on Dec 21. Don't water yet. Check again on Dec 24. |
| Wet | All set | You found wet soil on Dec 21. Don't water yet. Check again on Dec 26. If it's still wet then, make sure the pot drains. |
| I'm not sure | No change | Push a dry wooden stick to the bottom of the pot and wait a minute. If it comes out clean, the soil is dry. |

The dates above are for a species with a 10-day interval. Every answer can be undone with one tap.

## Rules

1. **Wait times.** Damp waits a quarter of the species interval, at least 2 days. Wet waits half of it, at least 3 days. A species with no schedule waits 3 days for damp and 5 for wet. Round to whole days, with halves rounded up. These are starting guesses to test in the trial, not horticultural advice.

   | Interval | Damp | Wet |
   |---|---|---|
   | 5 days | 2 | 3 |
   | 7 days | 2 | 4 |
   | 10 days | 3 | 5 |
   | 14 days | 4 | 7 |
   | None | 3 | 5 |

2. **Precedence.** A soil check made after the latest watering replaces the schedule's status. A newer watering removes the check. A past watering logged by date removes it if the date is the day of the check or later, because its time of day is unknown. An earlier date does not.
3. **When a wait ends,** show Check soil again, even past the full interval. The last thing we know is that the soil was not dry.
4. **A check is not a watering.** It adds no drop to the week and no entry to the watering list, and never changes the species interval.
5. **Weather does not change a wait.** Keep the first version predictable.
6. **Time.** Store UTC milliseconds and compare elapsed time, as the watering engine does. Use local dates only for display.
7. **Labels.** Keep the three existing labels. No fourth status.

## Data and code

Store one optional value on each web plant record, `soilCheck?: { feel: 'dry' | 'damp' | 'wet', at: number }`. Only the latest check is kept. Existing records without it work as they do now, so no migration is needed. It works offline and needs no sign-in.

Put the rule in one pure function that the garden list and plant page both use. Leave the shared watering engine unchanged, so the native app keeps its behavior. Native can adopt the flow later if the trial supports it.

In the garden list the label stays a label, because the whole row already opens the plant page.

## Acceptance checks for the build

- Each answer gives the label and message above, and undo restores the previous status.
- Mark watered clears an earlier check. A backdated watering from an earlier day does not.
- A double tap on "I watered it" saves one watering. A double tap on Dry saves none.
- Boundaries hold one millisecond before and at the end of a wait, and across daylight saving and timezone changes.
- Checks survive a reload and work offline. A failed save says so and keeps the previous status.
- The garden list and plant page always agree.
- The label is a real button of at least 44 px that reports whether it is open. The result is announced to screen readers.

## Decisions

| Question | Decision |
|---|---|
| Are dry, damp and wet the right three answers? | Yes. Each one leads to a different action |
| Should Dry log a watering straight away? | No. Ask first, because dry soil is not the same as a watered plant |
| Should Water today offer the same check? | Yes, as a small "Check the soil first" link |
| Should repeated answers adjust a plant's schedule? | Not yet. Collect trial results first |

## Out of scope

Reminders, a history of soil checks, learned schedules, moisture sensors and native app changes.
