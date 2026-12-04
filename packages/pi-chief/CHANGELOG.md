# Changelog

## [0.1.0] - 2026-12-04

- Chief can load independently of pi-workers. When guard is loaded alongside
  Chief, approval requests can still show guard's command pre-warnings.
- Chief's judgment skill, user-facing messages, and documentation refer to
  single-task sessions as executors.
- New Chief leases default to unguarded to match `guard`'s opt-in default;
  `/guard on` propagates `ME_PI_GUARD=on` to subsequent executor runs, badges
  guarded runs in `status`, and enables approval-box guard pre-warnings.
