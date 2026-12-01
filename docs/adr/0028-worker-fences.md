# Worker path fences judge paths by where they really point, the write fence refuses forms it could resolve differently from Pi, and both yield to a wrap-up budget checked first

A worker must not read secrets or write outside its output directory. Both fences judge a path by where it really points.

## Rules

- Paths are resolved through symlinks before they are compared: on macOS `/tmp` is a link to `/private/tmp`.
- Secret paths are compared lowercased, because macOS and Windows file systems ignore case.
- A dangling link is judged by its target: a link to a missing secret path is still a secret path, and a write through a link that leads nowhere would follow it out of the output directory.
- The write fence refuses `~` and `file:` paths rather than expanding them, so it never resolves a path differently from Pi.
- The write fence blocks a path it cannot resolve.
- The wrap-up budget is checked before the fences, so an over-budget call gets the budget reason whatever its path.

## Consequences

- A write that cannot be proven inside the output directory is blocked.
