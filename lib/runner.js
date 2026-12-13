import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { run, listProcesses, isMac, sleep } from './util.js';
import { DATA_DIR, getConfig, updateConfig } from './config.js';
import { addEvent } from './events.js';

// The runner writes .runner as UTF-8 with a BOM.
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
}

export function runnerId(dir) {
  return Buffer.from(path.resolve(dir)).toString('base64url');
}

export function isRunnerDir(dir) {
  return fs.existsSync(path.join(dir, 'run.sh')) && fs.existsSync(path.join(dir, 'bin'));
}

/** Find runner installs in the configured scan dirs (one level deep). */
export function discoverRunners() {
  const cfg = getConfig();
  const known = new Set(cfg.runners.map((d) => path.resolve(d)));
  const found = [];
  for (const scan of cfg.scanDirs) {
    let entries = [];
    try {
      entries = fs.readdirSync(scan, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const dir = path.join(scan, e.name);
      if (e.isDirectory() && !known.has(dir) && isRunnerDir(dir) && fs.existsSync(path.join(dir, '.runner'))) {
        known.add(dir);
        found.push(dir);
      }
    }
  }
  if (found.length) {
    updateConfig({ runners: [...cfg.runners, ...found] });
    for (const d of found) addEvent('info', `Discovered runner install at ${d}`);
  }
}

export function getRunnerDirs() {
  return getConfig().runners.map((d) => path.resolve(d));
}

export function findRunnerDir(id) {
  return getRunnerDirs().find((d) => runnerId(d) === id) || null;
}

function runnerVersion(dir) {
  // The listener prints its version at startup; newest Runner_*.log wins.
  try {
    const diag = path.join(dir, '_diag');
    for (const f of fs.readdirSync(diag).filter((f) => f.startsWith('Runner_')).sort().reverse()) {
      const m = fs.readFileSync(path.join(diag, f), 'utf8').match(/Current runner version: '([\d.]+)'/);
      if (m) return m[1];
    }
  } catch {}
  return null;
}

function serviceInfo(dir) {
  const svcFile = path.join(dir, '.service');
  let unitPath = null;
  try {
    unitPath = fs.readFileSync(svcFile, 'utf8').trim();
  } catch {}
  let name = null;
  try {
    name = fs.readFileSync(path.join(dir, 'svc.sh'), 'utf8').match(/^SVC_NAME="(.*)"$/m)?.[1]?.replace(/ /g, '_') || null;
  } catch {}
  return { installed: Boolean(unitPath && fs.existsSync(unitPath)), unitPath, name };
}

async function serviceLoaded(name) {
  if (!name) return false;
  if (isMac) {
    const r = await run('/bin/launchctl', ['list']);
    return r.stdout.split('\n').some((l) => l.endsWith(`\t${name}`));
  }
  const r = await run('systemctl', ['is-active', name]);
  return r.stdout.trim() === 'active';
}

async function dirSizeBytes(dir) {
  const r = await run('/usr/bin/du', ['-sk', dir], { timeout: 30000 });
  const kb = Number(r.stdout.split(/\s/)[0]);
  return Number.isFinite(kb) ? kb * 1024 : null;
}

const sizeCache = new Map();
async function workDirSize(dir) {
  const hit = sizeCache.get(dir);
  if (hit && Date.now() - hit.at < 120000) return hit.bytes;
  const p = dirSizeBytes(path.join(dir, '_work')).then((bytes) => {
    sizeCache.set(dir, { at: Date.now(), bytes });
    return bytes;
  });
  if (hit) return hit.bytes; // serve stale while refreshing
  sizeCache.set(dir, { at: Date.now(), bytes: null });
  return p;
}

function lastListenerState(dir) {
  // Look at the tail of the newest Runner_*.log to tell "connected and listening"
  // from "retrying a broken connection".
  try {
    const diag = path.join(dir, '_diag');
    const latest = fs.readdirSync(diag).filter((f) => f.startsWith('Runner_')).sort().pop();
    if (!latest) return {};
    const file = path.join(diag, latest);
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    const len = Math.min(size, 64 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n');
    // After every job the listener cancels its own long-poll, which logs a scary
    // ERR + "Back off" block followed by "cancelled using local token source".
    // That's routine; only report errors that aren't resolved that way.
    let lastError = null;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const ts = l.match(/^\[(\S+ \S+)Z/)?.[1];
      const at = ts && ts.replace(' ', 'T') + 'Z';
      if (/ ERR /.test(l) && !l.includes('####') && !/Exception/.test(l.split('] ')[1] || '')) lastError = { at, message: l.replace(/^\[[^\]]*\]\s*/, '').slice(0, 300) };
      if (/Back off .* seconds before next retry/.test(l)) {
        const benign = lines.slice(i + 1, i + 4).some((n) => n.includes('cancelled using local token source'));
        lastError = benign ? null : { at, message: l.replace(/^\[[^\]]*\]\s*/, '') };
      }
      if (/Running job:|Listening for Jobs|Job .* completed with result/.test(l)) lastError = null;
    }
    // Stale errors (the listener recovered silently since) aren't interesting.
    if (lastError?.at && Date.now() - Date.parse(lastError.at) > 15 * 60000) lastError = null;
    return { logFile: file, lastError };
  } catch {
    return {};
  }
}

// After a self-update the runner turns bin into a symlink to bin.<version>, and the
// worker's command line shows the resolved path, so accept both forms.
function isRunnerProc(p, dir, kind) {
  const prefix = path.join(dir, 'bin');
  return p.command.startsWith(prefix) && new RegExp(`^(\\.[\\w.-]+)?/Runner\\.${kind}(\\s|$)`).test(p.command.slice(prefix.length));
}

export async function getRunnerStatus(dir, procs) {
  procs ||= await listProcesses();
  const reg = readJson(path.join(dir, '.runner'));
  const listener = procs.find((p) => isRunnerProc(p, dir, 'Listener'));
  const workers = procs.filter((p) => isRunnerProc(p, dir, 'Worker'));
  const svc = serviceInfo(dir);
  const loaded = svc.installed ? await serviceLoaded(svc.name) : false;
  const managed = managedProcs.get(dir);

  let mode = 'stopped';
  if (listener) {
    if (svc.installed && loaded) mode = 'service';
    else if (managed && managed.pid && procs.some((p) => p.pid === managed.pid)) mode = 'monitor';
    else mode = 'terminal';
  }

  return {
    id: runnerId(dir),
    dir,
    configured: Boolean(reg),
    name: reg?.agentName || path.basename(dir),
    pool: reg?.poolName || null,
    url: reg?.gitHubUrl || null,
    version: runnerVersion(dir),
    running: Boolean(listener),
    busy: workers.length > 0,
    pid: listener?.pid || null,
    uptime: listener?.uptime || null,
    mode, // service | monitor | terminal | stopped
    service: { ...svc, loaded },
    workBytes: await workDirSize(dir),
    stoppedByUser: getConfig().stoppedByUser.includes(dir),
    transition: inTransition.get(dir)?.label || null,
    ...lastListenerState(dir),
  };
}

// Runners started by this monitor (not as a service) keep their output here.
const managedProcs = new Map();
export function runnerOutputLog(dir) {
  return path.join(DATA_DIR, 'logs', `runner-${path.basename(dir)}.log`);
}

function setStoppedByUser(dir, stopped) {
  const list = new Set(getConfig().stoppedByUser);
  stopped ? list.add(dir) : list.delete(dir);
  updateConfig({ stoppedByUser: [...list] });
}

async function waitFor(fn, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(500);
  }
  return false;
}

// One start per runner at a time: a watchdog tick and a user click landing in the
// same startup window would otherwise each spawn their own run.sh.
const starting = new Map();
export const startRunner = transition('Starting', (dir, opts) => {
  if (!starting.has(dir)) starting.set(dir, doStartRunner(dir, opts).finally(() => starting.delete(dir)));
  return starting.get(dir);
});

async function doStartRunner(dir, { reason = 'user' } = {}) {
  const st = await getRunnerStatus(dir);
  if (!st.configured) throw new Error('This runner has not been configured yet (no .runner file).');
  if (st.running) return { message: 'Already running' };
  if (reason === 'user') setStoppedByUser(dir, false);

  let spawnError = null;
  if (st.service.installed) {
    const r = await run('./svc.sh', ['start'], { cwd: dir, timeout: 30000 });
    if (!r.ok) throw new Error(r.stderr || r.stdout || 'svc.sh start failed');
  } else {
    const out = fs.openSync(runnerOutputLog(dir), 'a');
    fs.writeSync(out, `\n===== ${new Date().toISOString()} starting runner (${reason}) =====\n`);
    const child = spawn('./run.sh', [], { cwd: dir, detached: true, stdio: ['ignore', out, out], env: process.env });
    // Without a listener a failed spawn (run.sh missing or not executable) is an
    // unhandled 'error' event and takes the whole monitor down.
    child.on('error', (e) => (spawnError = e));
    child.unref();
    fs.closeSync(out);
    managedProcs.set(dir, { pid: null, shellPid: child.pid });
  }

  const ok = await waitFor(async () => {
    if (spawnError) return true;
    const procs = await listProcesses();
    const l = procs.find((p) => isRunnerProc(p, dir, 'Listener'));
    if (l && managedProcs.has(dir)) managedProcs.get(dir).pid = l.pid;
    return Boolean(l);
  }, 20000);
  if (spawnError) {
    managedProcs.delete(dir);
    throw new Error(`Could not launch run.sh: ${spawnError.message}`);
  }
  if (!ok) throw new Error('Runner did not start within 20s — check the logs.');
  addEvent('info', `Runner ${st.name} started (${reason === 'user' ? 'by you' : reason})`, { runner: st.name });
  return { message: 'Started' };
}

export async function stopRunner(dir, { force = false, reason = 'user' } = {}) {
  const st = await getRunnerStatus(dir);
  if (!st.running) {
    if (reason === 'user') setStoppedByUser(dir, true);
    return { message: 'Already stopped' };
  }
  if (st.busy && !force) {
    const err = new Error('A job is running on this runner. Stopping now will cancel it.');
    err.code = 'BUSY';
    throw err;
  }
  if (reason === 'user') setStoppedByUser(dir, true);

  if (st.mode === 'service') {
    const r = await run('./svc.sh', ['stop'], { cwd: dir, timeout: 30000 });
    if (!r.ok) throw new Error(r.stderr || r.stdout || 'svc.sh stop failed');
  } else {
    // SIGINT lets the listener cancel its job and deregister its session cleanly;
    // run.sh then exits on its own.
    try {
      process.kill(st.pid, 'SIGINT');
    } catch {}
    const gone = await waitFor(async () => !(await listProcesses()).some((p) => p.pid === st.pid), 30000);
    if (!gone) {
      try {
        process.kill(st.pid, 'SIGKILL');
      } catch {}
    }
  }
  managedProcs.delete(dir);
  addEvent('info', `Runner ${st.name} stopped (${reason === 'user' ? 'by you' : reason})`, { runner: st.name });
  return { message: 'Stopped' };
}

export const restartRunner = transition('Restarting', async (dir, opts) => {
  // Not reason 'user': that would mark the runner stopped-by-user, and if the
  // start then failed the watchdog would never bring it back.
  await stopRunner(dir, { ...opts, reason: 'restarting' });
  return startRunner(dir);
});

// Runners mid-operation (switching modes, restarting, removing). The watchdog
// leaves these alone so it doesn't "rescue" a runner we stopped on purpose.
// A count, not a Set: these nest (unregisterRunner -> uninstallService), and the
// inner one finishing must not clear the flag while the outer is still running.
// The label is the outermost operation's, for the dashboard.
const inTransition = new Map(); // dir -> { count, label }
export const isInTransition = (dir) => inTransition.has(dir);
function transition(label, fn) {
  return async (dir, ...args) => {
    const t = inTransition.get(dir) || { count: 0, label };
    t.count++;
    inTransition.set(dir, t);
    try {
      return await fn(dir, ...args);
    } finally {
      if (--t.count === 0) inTransition.delete(dir);
    }
  };
}

export const installService = transition('Installing service', async (dir, { force = false } = {}) => {
  const st = await getRunnerStatus(dir);
  if (st.service.installed) return { message: 'Service already installed' };
  if (st.running) await stopRunner(dir, { force, reason: 'switching to a background service' });
  const r = await run('./svc.sh', ['install'], { cwd: dir, timeout: 30000 });
  if (!r.ok) throw new Error(r.stderr || r.stdout || 'svc.sh install failed');
  const s = await run('./svc.sh', ['start'], { cwd: dir, timeout: 30000 });
  if (!s.ok) throw new Error(s.stderr || s.stdout || 'svc.sh start failed');
  setStoppedByUser(dir, false);
  addEvent('info', `Runner ${st.name} installed as a background service (starts at login)`, { runner: st.name });
  return { message: 'Installed and started as a service' };
});

export const uninstallService = transition('Removing service', async (dir, { force = false } = {}) => {
  const st = await getRunnerStatus(dir);
  if (!st.service.installed) return { message: 'No service installed' };
  if (st.busy && !force) {
    const err = new Error('A job is running on this runner. Removing the service now will cancel it.');
    err.code = 'BUSY';
    throw err;
  }
  await run('./svc.sh', ['stop'], { cwd: dir, timeout: 30000 });
  const r = await run('./svc.sh', ['uninstall'], { cwd: dir, timeout: 30000 });
  if (!r.ok) throw new Error(r.stderr || r.stdout || 'svc.sh uninstall failed');
  addEvent('info', `Runner ${st.name} service removed`, { runner: st.name });
  return { message: 'Service removed' };
});

export const unregisterRunner = transition('Removing', async (dir, token) => {
  const st = await getRunnerStatus(dir);
  if (st.busy) throw new Error('Wait for the running job to finish before removing this runner.');
  if (st.service.installed) await uninstallService(dir);
  if (st.running) await stopRunner(dir, { reason: 'removing runner' });
  const r = await run('./config.sh', ['remove', '--unattended'], {
    cwd: dir,
    timeout: 60000,
    env: { ...process.env, ACTIONS_RUNNER_INPUT_TOKEN: token },
  });
  if (!r.ok) throw new Error((r.stdout + r.stderr).trim().split('\n').slice(-5).join('\n') || 'config.sh remove failed');
  forgetRunner(dir);
  addEvent('info', `Runner ${st.name} removed from GitHub`, { runner: st.name });
  return { message: 'Runner removed from GitHub. The folder is still on disk.' };
});

export function forgetRunner(dir) {
  const cfg = getConfig();
  updateConfig({ runners: cfg.runners.filter((d) => path.resolve(d) !== dir), stoppedByUser: cfg.stoppedByUser.filter((d) => d !== dir) });
}

export function addRunnerDir(dir) {
  dir = path.resolve(dir.replace(/^~(?=$|\/)/, os.homedir()));
  if (!isRunnerDir(dir)) throw new Error(`${dir} doesn't look like an actions-runner folder (no run.sh / bin).`);
  const cfg = getConfig();
  if (!cfg.runners.map((d) => path.resolve(d)).includes(dir)) updateConfig({ runners: [...cfg.runners, dir] });
  return dir;
}

export async function cleanWorkTemp(dir) {
  const st = await getRunnerStatus(dir);
  if (st.busy) throw new Error('A job is running; try again when the runner is idle.');
  const tmp = path.join(dir, '_work', '_temp');
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.mkdir(tmp, { recursive: true });
  sizeCache.delete(dir);
  return { message: 'Cleared _work/_temp' };
}

export async function cleanDiagLogs(dir, olderThanDays = 7) {
  const diag = path.join(dir, '_diag');
  const cutoff = Date.now() - olderThanDays * 86400000;
  let removed = 0;
  for (const f of await fsp.readdir(diag)) {
    if (!/^(Worker|Runner)_.*\.log$/.test(f)) continue;
    const full = path.join(diag, f);
    const st = await fsp.stat(full);
    if (st.mtimeMs < cutoff) {
      await fsp.rm(full);
      removed++;
    }
  }
  return { message: `Removed ${removed} log file${removed === 1 ? '' : 's'} older than ${olderThanDays} days` };
}
