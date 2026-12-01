# Worker path fences judge paths by where they really point, refuse forms they could resolve differently from Pi, and yield to a wrap-up budget checked first

A worker must not read secrets or write outside its output directory. Both fences judge a path by where it really points and block whatever they cannot prove safe.

## Rules

- Paths are resolved through symlinks before they are compared: on macOS `/tmp` is a link to `/private/tmp`.
- Secret paths are compared lowercased, because macOS and Windows file systems ignore case.
- A dangling link is judged by its target: a link to a missing secret path is still a secret path, and a write through a link that leads nowhere would follow it out of the output directory.
- `~` and `file:` paths are refused rather than expanded, so the fence never resolves a path differently from Pi.
- A path that cannot be resolved is blocked.
- The wrap-up budget is checked before the fences, so an over-budget call gets the budget reason whatever its path.

## Consequences

- A write that cannot be proven inside the output directory is blocked.
