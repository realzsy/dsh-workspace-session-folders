# Changelog

All notable changes to this project are documented in this file.

## v1.3.0 — 2027-01-02

### Added

- Optional `workspaces` allowlist and `excludeWorkspaces` exclusion list for scoping session folders to selected workspaces. Design credit: [@deni10000](https://github.com/deni10000) ([PR #1](https://github.com/realzsy/dsh-workspace-session-folders/pull/1)).
- Cross-platform path normalization and symlink/junction-aware workspace matching.

### Changed

- Session folder naming now treats the deterministic fallback title as provisional and upgrades once to the semantic title, with per-session title updates serialized.
- Folder marker recovery and title snapshot fallback were hardened.

### Tests

- 97 plugin tests passing on Windows.

## v1.2.0

- Rename session folders to the conversation topic after the title is generated.

## Earlier

- Initial per-session workspace folder with `process/` and `output/` subfolders.
