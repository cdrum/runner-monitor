import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const DATA_DIR = process.env.RUNNER_MONITOR_HOME || path.join(os.homedir(), '.local-runner-monitor');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
fs.mkdirSync(path.join(DATA_DIR, 'logs'), { recursive: true });

const defaults = {
  // Runner install directories (each contains a .runner file once configured).
  runners: [],
  // Directories scanned for runner installs on startup.
  scanDirs: [],
  watchdog: {
    keepDockerRunning: true,
    keepRunnersRunning: true,
    preventSleep: false,
    diskWarnGb: 20,
  },
  notifications: {
    jobFailed: true,
    jobSucceeded: false,
    dockerDown: true,
    runnerDown: true,
  },
  // Runners the user explicitly stopped; the watchdog leaves these alone.
  stoppedByUser: [],
};

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && typeof base[k] === 'object' ? merge(base[k], v) : v;
  }
  return out;
}

let config;
try {
  config = merge(defaults, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')));
} catch {
  config = merge(defaults, {});
}

export function getConfig() {
  return config;
}

export function updateConfig(patch) {
  config = merge(config, patch);
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
  return config;
}
