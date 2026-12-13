# Runner Monitor

A small local dashboard for people who run GitHub Actions **self-hosted runners on spare hardware** (a Mac mini under the desk, an old laptop, a home server). It shows what your runners are doing, keeps Docker and the runners alive, and walks you through adding new runners, without needing a GitHub token.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/overview-dark.webp">
  <img src="docs/screenshots/overview-light.webp" alt="The Overview page: a table of three runners with a timeline of each one's last hour of jobs, the steps of the job running now, and the machine's CPU, memory and disk use">
</picture>

*The screenshots use sample data.*

## Getting started

You need:
- **macOS.** Developed and tested on a Mac mini. Linux is untested: see [Linux](#linux).
- **[Node.js](https://nodejs.org) 20 or newer.** Check with `node --version`. There is nothing to `npm install`.
- **Docker**, only if your workflows use containers.

### 1. Start the dashboard

```bash
git clone https://github.com/cdrum/runner-monitor.git
cd runner-monitor
node server.js
```

Open <http://localhost:8737>. No configuration is needed to use it on the same machine.

The watchdog is active from the first start: it starts Docker if it's installed but not running, and restarts runners that are offline. You can turn off either one under **Settings**.

### 2. Connect a runner

**If you already have a runner on this machine**, it may be on the Overview page already. The monitor looks for configured runners directly inside your home folder, `~/actions-runners` and the folder you cloned this project into. If yours is somewhere else, enter its path under **Add runner → Already have a runner folder?**

**If you don't have one yet:**
1. On GitHub, open your repo or organization and go to **Settings → Actions → Runners → New self-hosted runner**.
2. Copy the token from the `./config.sh --token …` line. It expires after an hour.
3. In the dashboard, open **Add runner**, paste the repo or org URL and the token, and choose **Set up runner**.

> **Warning:** be careful with self-hosted runners on public repositories. A pull request from a fork can run its code on your machine. See [GitHub's security guidance](https://docs.github.com/en/actions/reference/security/secure-use).

### 3. Send it a job

Point a workflow in that repo at your runner:

```yaml
jobs:
  build:
    runs-on: self-hosted
    steps:
      - run: echo "Hello from my own machine"
```

Once the workflow is triggered, the job appears on the **Overview** page with live step progress.

### 4. Keep it running (optional, macOS)

`node server.js` stops when you close the terminal. To start the monitor at login and restart it if it crashes, stop that copy with Ctrl-C and run:

```bash
./scripts/install-agent.sh             # install, or restart after an update
./scripts/install-agent.sh uninstall   # remove
```

### Changing settings

To change the port or allow access from other devices, run `cp .env.example .env`, edit `.env` and restart the monitor. For remote access, see [Tailscale](#tailscale).

### Linux

The code has Linux support, but it hasn't been tested there, so expect rough edges. Reports and fixes are welcome. `install-agent.sh` is macOS-only, so run `node server.js` from a systemd user unit instead. The runner's own `svc.sh` needs `sudo` on Linux, so untick **Run as a background service** when adding a runner and install the service yourself.

### Troubleshooting

| Problem | Fix |
|---|---|
| `EADDRINUSE` on start | Another copy is running, or something else is using the port. Stop it, or set a different `PORT` in `.env`. |
| Your runner isn't listed | Add its folder under **Add runner → Already have a runner folder?** |
| The runner is online but jobs stay queued | Check that the labels in `runs-on` match the runner's labels on GitHub. |
| Changes to `.env` do nothing | Restart the monitor. |

## What it does

**Monitor**
- Runner state per install: ready, running a job, offline or reconnecting; uptime, version, work-folder size, and how it runs (background service, terminal session, or started by the monitor).
- A timeline of each runner's last hour, showing every job and its result.
- The current job with live step progress.
- Job history parsed from the runner's own `_diag/Worker_*.log` files: workflow, run number, branch, event, actor, duration, a per-step timeline, and **the error message of the failed step**, with a link to the run on GitHub.
- Docker engine status, running containers and disk usage.
- Host CPU, memory, disk, uptime and sleep settings.
- An activity feed, plus desktop notifications for failed jobs, Docker going down and runners going offline.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/jobs-dark.webp">
  <img src="docs/screenshots/jobs-light.webp" alt="The Jobs page with a failed job selected, showing the error from its unit tests and how long each step took">
</picture>

**Manage**
- Start, stop and restart runners. If a job is running, it asks before stopping.
- Install or remove a runner as a background service (launchd on macOS, using the runner's own `svc.sh`).
- Start Docker (Docker Desktop, OrbStack, Colima or systemd) and prune unused data.
- Clear `_work/_temp`, delete old diagnostic logs, and deregister a runner from GitHub.

**Watchdog** (toggles under Settings; runs every 10 s)
- Keeps Docker running.
- Restarts runners that stop unexpectedly. Runners you stop from the dashboard stay stopped.
- Keeps the Mac awake (`caffeinate`, which is released when the monitor exits).
- Warns when free disk space runs low.

**Onboard**
- *Add runner* registers a new runner from a repo or org URL and a registration token. It downloads the right runner build (or reuses a tarball already on disk), runs `config.sh`, and optionally installs the runner as a service. Several runners can run side by side on one machine.
- A readiness checklist covers what a spare machine needs: runner online, auto-start, Docker, staying awake, disk space and mains power.

## Tailscale

By default, you can only open the dashboard on the machine it runs on. [Tailscale](https://tailscale.com) lets you check it from your phone or laptop, wherever you are, without opening ports on your router or exposing it to the internet.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/phone-dark.webp">
  <img src="docs/screenshots/phone-light.webp" alt="The Overview page on a phone, with each runner's state, timeline, and Restart and Stop buttons" width="300">
</picture>

### How it works

```text
phone / laptop ── your private tailnet (encrypted) ──▶ 100.x.y.z:8737 ┐
                                                                      ├─ Runner Monitor
browser on the runner machine ───────────────────────▶ 127.0.0.1:8737 ┘
```

The monitor asks the Tailscale app on the machine for its Tailscale address, then listens on that address as well as on `localhost`. It never listens on `0.0.0.0`, so other devices on your local network can't reach it unless they're on your tailnet. Devices that connect over Tailscale also need your access token.

### Set it up

1. [Install Tailscale](https://tailscale.com/download) on the runner machine and on the device you want to use, and sign both in to the same tailnet.
2. On the runner machine, create your `.env` if you haven't already, and generate a token:

   ```bash
   cp -n .env.example .env
   openssl rand -hex 24
   ```

3. Edit these two lines in `.env`, using the token you just generated:

   ```ini
   TAILSCALE_IP=auto
   AUTH_TOKEN=paste-the-token-here
   ```

4. Restart the monitor. The address to use appears under **Settings → Remote access (Tailscale)**.
5. Open that address on your other device, for example `http://my-mac-mini.my-tailnet.ts.net:8737`, and enter the token. A cookie remembers it for a year.

### Good to know

- **Always set `AUTH_TOKEN`.** Without it, anyone who can reach the machine on your tailnet can start and stop your runners.
- Opening the dashboard through `localhost` never needs the token.
- The address starts with `http://`, not `https://`. Tailscale encrypts the traffic between your devices.
- `auto` follows the machine's address if it changes. You can set a specific `100.x.y.z` address instead.
- If Tailscale isn't connected when the monitor starts, it retries every 30 seconds.
- The machine's full Tailscale name, short name and IP all work. If you use another hostname and see `Forbidden host`, add it to `ALLOWED_HOSTS` in `.env`.

## Where things live

| What | Where |
|---|---|
| Settings (runner folders, watchdog, notifications) | `~/.local-runner-monitor/config.json` |
| Activity log | `~/.local-runner-monitor/logs/events.jsonl` |
| Console output of runners started by the monitor | `~/.local-runner-monitor/logs/runner-<folder>.log` |
| Monitor's own log (when installed as an agent) | `~/.local-runner-monitor/logs/monitor.log` |

Runner folders are discovered on first start by scanning this project's parent folder, your home folder and `~/actions-runners`. You can change the folders under Settings, or pass `--runner /path/to/actions-runner`.

## Security

The dashboard can start and stop processes, so it:
- binds only to loopback and, if configured, your Tailscale IP;
- rejects requests whose `Host` isn't on the allowlist, which blocks DNS rebinding;
- requires a custom header, plus a same-origin `Origin` when one is sent, on every state-changing request (CSRF protection);
- passes registration and removal tokens to `config.sh` through environment variables, never through command-line arguments, and redacts them from setup output.

## License

[MIT](LICENSE)

The bundled fonts, Archivo and Spline Sans Mono, are under the SIL Open Font License. Their license texts are in `public/fonts`.

This is an independent project. It is not affiliated with, sponsored by or endorsed by GitHub. GitHub and GitHub Actions are trademarks of GitHub, Inc.
