import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { DATA_DIR } from './config.js';
import { addEvent } from './events.js';
import { getRunnerDirs, addRunnerDir, installService, startRunner } from './runner.js';

const platform = { darwin: 'osx', linux: 'linux', win32: 'win' }[process.platform];
const arch = { arm64: 'arm64', x64: 'x64', arm: 'arm' }[process.arch];
export const assetSuffix = `${platform}-${arch}`;

let releaseCache = { at: 0, data: null };
export async function latestRelease() {
  if (releaseCache.data && Date.now() - releaseCache.at < 6 * 3600000) return releaseCache.data;
  try {
    const res = await fetch('https://api.github.com/repos/actions/runner/releases/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'local-runner-monitor' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status}`);
    const j = await res.json();
    const version = j.tag_name.replace(/^v/, '');
    const asset = j.assets.find((a) => a.name === `actions-runner-${assetSuffix}-${version}.tar.gz`);
    releaseCache = { at: Date.now(), data: { version, url: asset?.browser_download_url || null, name: asset?.name || null } };
  } catch (e) {
    releaseCache = { at: Date.now() - 5.5 * 3600000, data: releaseCache.data }; // retry in 30 min
    if (!releaseCache.data) return { error: e.message };
  }
  return releaseCache.data;
}

/** Local runner tarballs (the one you downloaded during manual setup, or our cache). */
function localTarballs() {
  const dirs = [path.join(DATA_DIR, 'cache'), ...getRunnerDirs()];
  const out = [];
  for (const d of dirs) {
    try {
      for (const f of fs.readdirSync(d)) {
        const m = f.match(new RegExp(`^actions-runner-${assetSuffix}-([\\d.]+)\\.tar\\.gz$`));
        if (m) out.push({ file: path.join(d, f), version: m[1] });
      }
    } catch {}
  }
  const cmp = (a, b) => a.split('.').map(Number).reduce((r, n, i) => r || n - (b.split('.').map(Number)[i] || 0), 0);
  return out.sort((a, b) => cmp(b.version, a.version));
}

export function suggestDefaults() {
  const dirs = getRunnerDirs();
  const parent = dirs.length ? path.dirname(dirs[0]) : path.join(os.homedir(), 'actions-runners');
  const host = os.hostname().replace(/\.local$/, '');
  let n = dirs.length + 1;
  let name = n === 1 ? host : `${host}-${n}`;
  while (fs.existsSync(path.join(parent, `actions-runner-${name}`))) name = `${host}-${++n}`;
  return { parentDir: parent, name, labels: '', platform: assetSuffix };
}

const tasks = new Map();
export function getTask(id) {
  return tasks.get(id) || null;
}

function runStreaming(cmd, args, opts, log) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    const onData = (b) => String(b).split('\n').filter((l) => l.trim()).forEach((l) => log(l));
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited with code ${code}`))));
  });
}

export function createRunner({ url, token, name, labels, parentDir, asService }) {
  url = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/github\.com\/[\w.-]+(\/[\w.-]+)?$/.test(url)) throw new Error('Enter a repository URL (https://github.com/owner/repo) or organization URL (https://github.com/org).');
  if (!token || !/^[A-Z0-9]{20,}$/i.test(token.trim())) throw new Error('Paste the registration token from GitHub (it looks like a long string of capital letters and digits).');
  name = String(name || '').trim();
  if (!/^[\w.-]{1,64}$/.test(name)) throw new Error('Runner name may use letters, digits, ".", "-" and "_".');
  parentDir = path.resolve(String(parentDir || '').replace(/^~(?=$|\/)/, os.homedir()));
  const dir = path.join(parentDir, `actions-runner-${name}`);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} already exists and is not empty.`);

  const id = Math.random().toString(36).slice(2);
  const task = { id, status: 'running', dir, log: [], startedAt: new Date().toISOString() };
  tasks.set(id, task);
  const log = (line) => {
    task.log.push(line.replace(/[A-Z0-9]{29,}/g, '•••')); // never echo tokens back
    if (task.log.length > 500) task.log.shift();
  };

  (async () => {
    try {
      await fsp.mkdir(dir, { recursive: true });

      log('Checking the latest runner release…');
      const rel = await latestRelease();
      const local = localTarballs();
      let tarball = local.find((t) => t.version === rel?.version)?.file;
      if (!tarball && rel?.url) {
        const cacheDir = path.join(DATA_DIR, 'cache');
        await fsp.mkdir(cacheDir, { recursive: true });
        tarball = path.join(cacheDir, rel.name);
        log(`Downloading ${rel.name}…`);
        const res = await fetch(rel.url);
        if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
        await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tarball + '.part'));
        await fsp.rename(tarball + '.part', tarball);
      } else if (!tarball && local.length) {
        tarball = local[0].file;
        log(`Could not reach GitHub; using local copy ${path.basename(tarball)} (the runner updates itself after connecting).`);
      }
      if (!tarball) throw new Error('No runner package available — check your internet connection.');
      log(`Using ${path.basename(tarball)}`);

      log(`Extracting into ${dir}…`);
      await runStreaming('/usr/bin/tar', ['xzf', tarball, '-C', dir], {}, log);

      log('Registering with GitHub…');
      const args = ['--unattended', '--url', url, '--name', name, '--work', '_work', '--replace'];
      if (labels && labels.trim()) args.push('--labels', labels.trim());
      await runStreaming('./config.sh', args, { cwd: dir, env: { ...process.env, ACTIONS_RUNNER_INPUT_TOKEN: token.trim() } }, log);

      addRunnerDir(dir);
      if (asService) {
        log('Installing as a background service…');
        await installService(dir);
      } else {
        log('Starting runner…');
        await startRunner(dir);
      }
      log('Done. The runner should show as "Idle" in GitHub within a few seconds.');
      task.status = 'done';
      addEvent('success', `New runner ${name} registered for ${url}`);
    } catch (e) {
      log(`Error: ${e.message}`);
      task.status = 'failed';
      task.error = e.message;
      addEvent('error', `Setting up runner ${name} failed: ${e.message}`);
    }
  })();

  return { taskId: id, dir };
}
