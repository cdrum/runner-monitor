# Changelog

## 0.1.0

### Added
- A local dashboard to monitor and manage self-hosted GitHub Actions runners on spare hardware. It covers runner, Docker and host status, job history parsed from `_diag/Worker_*.log`, a watchdog, guided runner setup, and optional Tailscale access protected by a token.
- The project is open source under the MIT license (`LICENSE`).

### Fixed
- A job that is still running no longer shows a question mark after the runner has updated itself, and stopping that runner asks for confirmation again. A self-update turns `bin` into a symlink to `bin.<version>`, and `lib/runner.js` only recognized worker processes under `bin/`; `isRunnerProc` now accepts both.
