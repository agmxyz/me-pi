# Pi does the compacting; no compaction extension of our own

We do not ship `auto-compact`, an extension that let the model choose when to compact and wrote its own summaries. Pi's own compaction does the work, moved per model through `compaction.modelOverrides[...].reserveTokens`, which `/autocompact` sets as a percentage.

## Considered options

A live experiment ran one synthetic task (facts and constraints given early, needed late, in no file) on two models at a 272,000-token window, under four set-ups: Pi's default (compacts at about 95%), Pi at half the window, the extension with a fixed 50% trigger, and the extension with the model choosing the moment.

- **Our own compaction, rejected.** No set-up lost a fact or constraint, so the extension gave no gain in correctness. The model-chosen moment was not cheaper than Pi at half the window by the stopping rule fixed before the results (a 4-to-0 or 5-to-1 split of attempts on both models), and the fixed trigger gave the most expensive attempt. Offline, the extension's summaries kept slightly more facts than Pi's, at two to three times the length; that gap never became a lost fact in a live attempt.
- **Pi's compaction with a per-model `reserveTokens`, chosen.** It lost nothing either, and it needs no compaction code of ours.

## Consequences

- The threshold is a per-model choice, not a default we set: compacting at half the window took longer and saved tokens on one model only, a trade-off with no optimum.
- Not tested, so not decided: a 1M-token window; any threshold between 50% and 95%; any quality measure beyond the task's facts, constraints and hidden tests. With two or three attempts per set-up, a difference under about 1.5 times in tokens would not have shown.
- Reopen this if compaction is seen to lose instructions or facts in real sessions, or if a 1M-window comparison shows a quality gap.
