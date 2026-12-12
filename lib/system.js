import os from 'node:os';
import { spawn } from 'node:child_process';
import { run, isMac } from './util.js';

let prevCpu = null;
function cpuPercent() {
  const cpus = os.cpus();
  const t = cpus.reduce((a, c) => {
    for (const [k, v] of Object.entries(c.times)) a[k] = (a[k] || 0) + v;
    return a;
  }, {});
  const total = Object.values(t).reduce((a, b) => a + b, 0);
  const idle = t.idle;
  let pct = null;
  if (prevCpu) {
    const dt = total - prevCpu.total;
    pct = dt > 0 ? Math.round((1 - (idle - prevCpu.idle) / dt) * 100) : null;
  }
  prevCpu = { total, idle };
  return pct;
}

async function memory() {
  const total = os.totalmem();
  if (!isMac) return { total, used: total - os.freemem() };
  // os.freemem() on macOS ignores reclaimable cache; vm_stat gives a truer "used".
  const r = await run('/usr/bin/vm_stat');
  const pageSize = Number(r.stdout.match(/page size of (\d+)/)?.[1] || 16384);
  const pages = (k) => Number(r.stdout.match(new RegExp(`${k}:\\s+(\\d+)`))?.[1] || 0);
  const used = (pages('Pages active') + pages('Pages wired down') + pages('Pages occupied by compressor')) * pageSize;
  return { total, used: Math.min(used, total) };
}

async function disk(dir) {
  const r = await run('/bin/df', ['-k', dir]);
  const cols = r.stdout.trim().split('\n').pop()?.split(/\s+/) || [];
  const total = Number(cols[1]) * 1024;
  const avail = Number(cols[3]) * 1024;
  return Number.isFinite(total) ? { total, free: avail, mount: cols[cols.length - 1] } : null;
}

async function sleepSettings() {
  if (!isMac) return null;
  const r = await run('/usr/bin/pmset', ['-g']);
  const sleepMin = Number(r.stdout.match(/^\s*sleep\s+(\d+)/m)?.[1]);
  const a = await run('/usr/bin/pmset', ['-g', 'assertions']);
  const prevented = /^\s*PreventSystemSleep\s+1/m.test(a.stdout);
  const batt = await run('/usr/bin/pmset', ['-g', 'batt']);
  const onBattery = batt.stdout.includes("'Battery Power'");
  return {
    sleepMinutes: Number.isFinite(sleepMin) ? sleepMin : null,
    sleepDisabled: sleepMin === 0,
    preventedNow: prevented,
    onBattery,
    preventedByMonitor: Boolean(caffeinate),
  };
}

// While enabled we hold a `caffeinate` assertion. -w ties it to our pid so the
// Mac can sleep again if the monitor exits.
let caffeinate = null;
export function setPreventSleep(on) {
  if (!isMac) return;
  if (on && !caffeinate) {
    caffeinate = spawn('/usr/bin/caffeinate', ['-s', '-i', '-w', String(process.pid)], { stdio: 'ignore' });
    caffeinate.on('exit', () => {
      caffeinate = null;
    });
  } else if (!on && caffeinate) {
    caffeinate.kill();
    caffeinate = null;
  }
}

export async function getSystemStatus(primaryDir) {
  const [mem, dsk, slp] = await Promise.all([memory(), disk(primaryDir || os.homedir()), sleepSettings()]);
  return {
    hostname: os.hostname().replace(/\.local$/, ''),
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    cpuModel: os.cpus()[0]?.model,
    cpuCount: os.cpus().length,
    cpuPercent: cpuPercent(),
    loadAvg: os.loadavg(),
    memory: mem,
    disk: dsk,
    uptime: os.uptime(),
    sleep: slp,
  };
}
