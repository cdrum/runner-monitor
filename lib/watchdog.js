import { getConfig } from './config.js';
import { addEvent } from './events.js';
import { notify, listProcesses } from './util.js';
import { getDockerStatus, startDocker } from './docker.js';
import { getRunnerDirs, getRunnerStatus, startRunner, isInTransition } from './runner.js';
import { getJobs } from './jobs.js';
import { getSystemStatus, setPreventSleep } from './system.js';

// Background loop: keeps Docker and the runners up, and turns state changes
// (job finished, Docker died, disk filling up) into events and notifications.

const INTERVAL = 10000;
const state = {
  dockerUp: null,
  dockerStartAttemptAt: 0,
  runnerUp: new Map(),
  restartAttempts: new Map(), // dir -> [timestamps]
  jobsSeen: null, // Map log file -> result (job IDs can repeat across runners)
  diskWarnedAt: 0,
  lastTickAt: null,
};

export function watchdogInfo() {
  return { lastTickAt: state.lastTickAt, intervalMs: INTERVAL };
}

async function checkDocker(cfg) {
  const d = await getDockerStatus();
  if (state.dockerUp !== null && state.dockerUp !== d.running) {
    if (d.running) addEvent('success', `Docker is running again (${d.engine || 'engine'} ${d.version})`);
    else {
      addEvent('error', `Docker stopped responding: ${d.error}`);
      if (cfg.notifications.dockerDown) notify('Docker is down', 'Jobs that use containers will fail until it is back.');
    }
  }
  state.dockerUp = d.running;

  if (!d.running && cfg.watchdog.keepDockerRunning && d.providers.length && Date.now() - state.dockerStartAttemptAt > 180000) {
    state.dockerStartAttemptAt = Date.now();
    try {
      const r = await startDocker();
      addEvent('warn', `Docker was not running — watchdog is starting it. ${r.message}`);
    } catch (e) {
      addEvent('error', `Watchdog could not start Docker: ${e.message}`);
    }
  }
}

async function checkRunners(cfg) {
  const procs = await listProcesses();
  for (const dir of getRunnerDirs()) {
    if (isInTransition(dir)) continue;
    const st = await getRunnerStatus(dir, procs);
    const was = state.runnerUp.get(dir);
    if (was === true && !st.running && !st.stoppedByUser) {
      addEvent('error', `Runner ${st.name} stopped unexpectedly`, { runner: st.name });
      if (cfg.notifications.runnerDown) notify('Runner stopped', `${st.name} is no longer accepting jobs.`);
    }
    state.runnerUp.set(dir, st.running);

    if (!st.running && st.configured && !st.stoppedByUser && cfg.watchdog.keepRunnersRunning) {
      const recent = (state.restartAttempts.get(dir) || []).filter((t) => Date.now() - t < 600000);
      if (recent.length >= 3) continue; // give up for a while; something is wrong
      recent.push(Date.now());
      state.restartAttempts.set(dir, recent);
      try {
        await startRunner(dir, { reason: 'watchdog' });
        state.runnerUp.set(dir, true);
      } catch (e) {
        addEvent('error', `Watchdog could not start ${st.name}: ${e.message}`, { runner: st.name });
      }
    }
  }
}

async function checkJobs(cfg) {
  const all = [];
  for (const dir of getRunnerDirs()) all.push(...(await getJobs(dir, 30)));
  const first = state.jobsSeen === null;
  state.jobsSeen ||= new Map();
  for (const j of all) {
    const prev = state.jobsSeen.get(j.file);
    if (!first && prev === undefined && !j.result) {
      addEvent('info', `Job started: ${j.job} (${j.workflow || 'workflow'} #${j.runNumber ?? '?'}) on ${j.branch || 'unknown branch'}`, { jobId: j.id });
    }
    if (!first && j.result && prev !== j.result) {
      const failedStep = j.steps.find((s) => s.result === 'Failed');
      const label = `${j.job} · ${j.workflow || ''} #${j.runNumber ?? '?'}`;
      if (j.result === 'Succeeded') {
        addEvent('success', `Job succeeded: ${label}`, { jobId: j.id });
        if (cfg.notifications.jobSucceeded) notify('Job succeeded', label);
      } else {
        addEvent('error', `Job ${j.result.toLowerCase()}: ${label}${failedStep ? ` — step "${failedStep.name}"` : ''}`, { jobId: j.id });
        if (cfg.notifications.jobFailed) notify(`Job ${j.result.toLowerCase()}`, `${label}${failedStep ? `\nStep: ${failedStep.name}` : ''}`);
      }
    }
    state.jobsSeen.set(j.file, j.result);
  }
}

async function checkDisk(cfg) {
  const dirs = getRunnerDirs();
  const sys = await getSystemStatus(dirs[0]);
  const gb = sys.disk ? sys.disk.free / 1e9 : Infinity;
  if (gb < cfg.watchdog.diskWarnGb && Date.now() - state.diskWarnedAt > 3600000) {
    state.diskWarnedAt = Date.now();
    addEvent('warn', `Low disk space: ${gb.toFixed(1)} GB free on ${sys.disk.mount}`);
    notify('Low disk space', `${gb.toFixed(1)} GB free. Consider pruning Docker or clearing runner work folders.`);
  }
}

async function tick() {
  const cfg = getConfig();
  setPreventSleep(cfg.watchdog.preventSleep);
  for (const step of [checkDocker, checkRunners, checkJobs, checkDisk]) {
    try {
      await step(cfg);
    } catch (e) {
      console.error(`watchdog ${step.name}:`, e);
    }
  }
  state.lastTickAt = new Date().toISOString();
}

export function startWatchdog() {
  const loop = async () => {
    await tick();
    setTimeout(loop, INTERVAL);
  };
  loop();
}
