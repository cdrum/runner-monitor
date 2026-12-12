import fs from 'node:fs';
import os from 'node:os';
import { run, which, isMac, isLinux } from './util.js';

// Which Docker engines are installed, so we know how to start one.
async function detectProviders() {
  const p = [];
  if (isMac) {
    if (fs.existsSync('/Applications/Docker.app') || fs.existsSync(`${os.homedir()}/Applications/Docker.app`)) p.push('docker-desktop');
    if (fs.existsSync('/Applications/OrbStack.app') || (await which('orb'))) p.push('orbstack');
    if (await which('colima')) p.push('colima');
  }
  if (isLinux) {
    if (await which('systemctl')) p.push('systemd');
  }
  return p;
}

let providersCache = null;
let providersAt = 0;
async function providers() {
  if (!providersCache || Date.now() - providersAt > 300000) {
    providersCache = await detectProviders();
    providersAt = Date.now();
  }
  return providersCache;
}

function dockerDesktopAutoStart() {
  // Docker Desktop stores "Start Docker Desktop when you sign in" here.
  for (const f of ['settings-store.json', 'settings.json']) {
    try {
      const s = JSON.parse(fs.readFileSync(`${os.homedir()}/Library/Group Containers/group.com.docker/${f}`, 'utf8'));
      if ('AutoStart' in s) return Boolean(s.AutoStart);
      if ('autoStart' in s) return Boolean(s.autoStart);
    } catch {}
  }
  return null;
}

let dfCache = { at: 0, data: null };

export async function getDockerStatus() {
  const cli = await which('docker');
  const prov = await providers();
  const base = { cliInstalled: Boolean(cli), providers: prov, autoStart: prov.includes('docker-desktop') ? dockerDesktopAutoStart() : null };
  if (!cli) return { ...base, running: false, error: 'Docker CLI not found' };

  const info = await run('docker', ['info', '--format', '{{json .}}'], { timeout: 8000 });
  let data = null;
  try {
    data = JSON.parse(info.stdout);
  } catch {}
  if (!info.ok || !data || !data.ServerVersion) {
    return { ...base, running: false, error: (info.stderr || info.stdout).trim().split('\n').pop() || 'Docker daemon is not responding' };
  }

  const ps = await run('docker', ['ps', '--format', '{{json .}}'], { timeout: 8000 });
  const containers = ps.stdout.split('\n').filter(Boolean).map((l) => {
    try {
      const c = JSON.parse(l);
      return { id: c.ID, name: c.Names, image: c.Image, status: c.Status, runningFor: c.RunningFor };
    } catch {
      return null;
    }
  }).filter(Boolean);

  if (Date.now() - dfCache.at > 60000) {
    dfCache.at = Date.now();
    run('docker', ['system', 'df', '--format', '{{json .}}'], { timeout: 30000 }).then((r) => {
      const rows = r.stdout.split('\n').filter(Boolean).map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      }).filter(Boolean);
      if (rows.length) dfCache.data = rows.map((x) => ({ type: x.Type, total: x.TotalCount, active: x.Active, size: x.Size, reclaimable: x.Reclaimable }));
    });
  }

  return {
    ...base,
    running: true,
    version: data.ServerVersion,
    engine: data.OperatingSystem,
    cpus: data.NCPU,
    memBytes: data.MemTotal,
    containersRunning: data.ContainersRunning,
    containersTotal: data.Containers,
    images: data.Images,
    containers,
    disk: dfCache.data,
  };
}

export async function startDocker() {
  const prov = await providers();
  if (prov.includes('docker-desktop')) {
    const r = await run('/usr/bin/open', ['-a', 'Docker']);
    if (!r.ok) throw new Error(r.stderr || 'Could not open Docker Desktop');
    return { message: 'Starting Docker Desktop… it usually takes 10–30 seconds.' };
  }
  if (prov.includes('orbstack')) {
    const r = await run('orb', ['start'], { timeout: 60000 });
    if (!r.ok) throw new Error(r.stderr || 'orb start failed');
    return { message: 'OrbStack started' };
  }
  if (prov.includes('colima')) {
    const r = await run('colima', ['start'], { timeout: 180000 });
    if (!r.ok) throw new Error(r.stderr || 'colima start failed');
    return { message: 'Colima started' };
  }
  if (prov.includes('systemd')) {
    const r = await run('systemctl', ['start', 'docker'], { timeout: 60000 });
    if (!r.ok) throw new Error(`${r.stderr.trim()} — you may need to run "sudo systemctl enable --now docker" yourself.`);
    return { message: 'Docker started' };
  }
  throw new Error('No Docker engine found. Install Docker Desktop, OrbStack or Colima.');
}

export async function pruneDocker({ volumes = false } = {}) {
  const args = ['system', 'prune', '-f'];
  if (volumes) args.push('--volumes');
  const r = await run('docker', args, { timeout: 600000 });
  if (!r.ok) throw new Error(r.stderr || 'docker system prune failed');
  dfCache.at = 0;
  const reclaimed = r.stdout.match(/Total reclaimed space: (.*)/)?.[1];
  return { message: reclaimed ? `Reclaimed ${reclaimed}` : 'Prune complete' };
}
