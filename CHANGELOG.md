# Changelog

## Unreleased

### Added
- The README shows what the dashboard looks like on a computer and a phone, in light or dark to match the reader's GitHub theme. The images are in `docs/screenshots` and use sample data.

### Changed
- Redesigned all five screens, in light and dark, with layouts for phones and tablets.
  - **Overview** leads with a table of every runner. Each row has a timeline of that runner's last hour of jobs, and the headline says what is offline and why.
  - **Jobs** shows the selected job's steps and errors beside the list instead of expanding the row.
  - **Logs** colors job results, warnings and errors.
  - **Add runner** is three numbered steps, and shows the `runs-on` line for the labels you enter.
  - **Settings** now holds **Install as service** and **Remove service**, along with each runner's version and how it runs.
- Docker cleanup asks about unused volumes with a checkbox instead of a typed word, and says which images and volumes it keeps. The Docker panel lists total and unused space, but no longer the number of images or each container's image.
- A runner that the monitor is starting, restarting or removing shows that instead of looking like a failure.
- Archivo and Spline Sans Mono are bundled in `public/fonts`, so the page still loads nothing from other sites. The server sends fonts with the right type and lets browsers cache them.

### Fixed
- Refreshing the dashboard no longer drops keyboard focus, clears selected text in a log that has not changed, or overwrites unsaved edits to the scanned folders. Those edits also survive a failed save.
- Pressing Enter in a dialog's text field confirms the dialog instead of canceling it.
- "Started" times and job durations are correct when the device viewing the dashboard has a different clock from the runner machine.
- Jobs that two runners start in the same second open their own details and log.
- Jobs that two runners start in the same second are each reported once in recent activity and notifications. Before, the watchdog could repeat their results every 10 seconds, or skip one of them.
- Runner setup keeps following its progress through a short connection loss instead of leaving the form stuck.

## 0.1.0

### Added
- A local dashboard to monitor and manage self-hosted GitHub Actions runners on spare hardware. It covers runner, Docker and host status, job history parsed from `_diag/Worker_*.log`, a watchdog, guided runner setup, and optional Tailscale access protected by a token.
- The project is open source under the MIT license (`LICENSE`).

### Fixed
- A job that is still running no longer shows a question mark after the runner has updated itself, and stopping that runner asks for confirmation again. A self-update turns `bin` into a symlink to `bin.<version>`, and `lib/runner.js` only recognized worker processes under `bin/`; `isRunnerProc` now accepts both.
