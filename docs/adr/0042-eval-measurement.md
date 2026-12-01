# Eval sweeps are manual and interleaved, count only active time, and judge A/B outcomes from a fresh clone of HEAD and the report together

The routing eval (`evals/run.ts`) and the A/B eval (`evals/ab.ts`) make real model calls and real spend, so they never run in `npm run check`. Their results are only worth the spend if differences come from what is compared, so a sweep spreads outside drift evenly, the A/B runner reruns attempts the machine slept through, and delivery is measured from facts the agent cannot bend.

## Rules

- Attempts interleave across what is compared (refs, coordinators, tasks, arms), so provider drift during a sweep hits each alike.
- Parallel attempts share one eval login, and two Pis refreshing an OAuth token at once race to rotate it. A serial `pi auth check` refreshes it before any attempt runs.
- A machine that sleeps mid-attempt stops timers and can drop connections, so the attempt measures the machine. The A/B runner's timeout counts active time only, it records a slept-through attempt as `incomplete` so that a resume runs it again, and on macOS it holds `caffeinate`. `caffeinate -s` blocks system sleep only on AC power: on battery a closed lid still sleeps the Mac.
- A green check is not delivery: a BLOCKED report or a WIP commit at HEAD can pass it, and so can ignored build output left in the worktree. So acceptance also reads the report and HEAD's subject, and re-runs the check in a fresh remote-less clone of HEAD.
- Spend is Pi's estimate, not the provider's counter. A background job's cost arrives only in the later `custom_message`, so a job killed at shutdown leaves the cost unknown. An attempt whose cost is not fully known is left out of the cost median and counted as excluded, never averaged in as $0.

## Consequences

- An attempt on battery with a closed lid is recorded `incomplete` and rerun on resume.
- A partial-cost attempt shows in the summary's excluded count rather than lowering the median.
