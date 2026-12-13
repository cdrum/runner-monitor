import './lib/env.js';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { getConfig, updateConfig } from './lib/config.js';
import { addEvent, getEvents } from './lib/events.js';
import { listProcesses } from './lib/util.js';
import * as runner from './lib/runner.js';
import { getJobs } from './lib/jobs.js';
import { getDockerStatus, startDocker, pruneDocker } from './lib/docker.js';
import { getSystemStatus } from './lib/system.js';
import { startWatchdog, watchdogInfo } from './lib/watchdog.js';
import { latestRelease, suggestDefaults, createRunner, getTask } from './lib/setup.js';
import { tailscaleSelf } from './lib/tailscale.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8737);
// Always bound to loopback. Optionally also to the Tailscale interface (never
// 0.0.0.0): this server can start and stop processes on the machine.
const HOST = '127.0.0.1';
const TAILSCALE_IP = (process.env.TAILSCALE_IP || '').trim(); // an IP, "auto", or empty
const AUTH_TOKEN = (process.env.AUTH_TOKEN || '').trim();
const EXTRA_HOSTS = (process.env.ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
const remote = { enabled: Boolean(TAILSCALE_IP), ip: null, dnsName: null, listening: false, error: null, server: null };

// ---- first-run discovery -------------------------------------------------
{
  const cfg = getConfig();
  const cli = process.argv.indexOf('--runner');
  if (cli > -1 && process.argv[cli + 1]) runner.addRunnerDir(process.argv[cli + 1]);
  if (!cfg.scanDirs.length) {
    const candidates = [path.dirname(ROOT), os.homedir(), path.join(os.homedir(), 'actions-runners')];
    updateConfig({ scanDirs: [...new Set(candidates)].filter((d) => fs.existsSync(d)) });
  }
  runner.discoverRunners();
}

// ---- access control ---------------------------------------------------------
function hostOnly(h = '') {
  h = h.toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']'));
  return h.replace(/:\d+$/, '');
}

function allowedHosts() {
  const set = new Set(['127.0.0.1', 'localhost', ...EXTRA_HOSTS]);
  if (remote.ip) set.add(remote.ip);
  if (remote.dnsName) {
    set.add(remote.dnsName.toLowerCase());
    set.add(remote.dnsName.split('.')[0].toLowerCase()); // MagicDNS short name
  }
  return set;
}

function isLoopback(req) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
}

function cookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return m ? decodeURIComponent(m[1]) : '';
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const LOGIN_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Runner Monitor</title>
<style>body{font:15px -apple-system,system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#e4e9e8;color:#13272d}
@media(prefers-color-scheme:dark){body{background:#0e1b1f;color:#e6eeee}form input{background:#16282d;color:#e6eeee;border-color:#5b757c}form p{color:#a3b5b8}}
form{display:flex;flex-direction:column;gap:10px;width:min(340px,90vw)}input,button{font:inherit;padding:9px 12px;border-radius:5px;border:1px solid #8a9a9d}
button{background:#2456cf;color:#fff;border:0;cursor:pointer}p{color:#4c5f65;margin:0}</style>
<form method="get"><b>Runner Monitor</b><p>Enter the access token (AUTH_TOKEN in the monitor's .env).</p><input name="token" type="password" autofocus required><button>Open dashboard</button></form>`;

// ---- Tailscale listener -------------------------------------------------------
async function syncTailscale() {
  if (!TAILSCALE_IP) return;
  let ip = TAILSCALE_IP;
  const self = await tailscaleSelf();
  if (self?.dnsName) remote.dnsName = self.dnsName;
  if (TAILSCALE_IP === 'auto') ip = self?.ip || null;
  if (!ip) {
    remote.error = 'Tailscale is not running or this machine has no Tailscale IP yet';
    return;
  }
  if (remote.server && remote.ip === ip && remote.listening) return;
  if (remote.server) remote.server.close();
  remote.ip = ip;
  remote.listening = false;
  const srv = http.createServer(requestListener);
  remote.server = srv;
  srv.on('error', (e) => {
    remote.listening = false;
    remote.error = e.code === 'EADDRNOTAVAIL' ? `${ip} is not available — is Tailscale connected?` : e.message;
    if (remote.server === srv) remote.server = null;
  });
  srv.listen(PORT, ip, () => {
    remote.listening = true;
    remote.error = null;
    const where = remote.dnsName ? `http://${remote.dnsName}:${PORT}` : `http://${ip}:${PORT}`;
    addEvent('info', `Dashboard reachable over Tailscale at ${where}${AUTH_TOKEN ? ' (token required)' : ''}`);
    if (!AUTH_TOKEN) addEvent('warn', 'Tailscale access is on without AUTH_TOKEN — anyone on your tailnet can control this runner.');
  });
}

function remoteInfo() {
  const host = remote.dnsName || remote.ip;
  return {
    enabled: remote.enabled,
    listening: remote.listening,
    ip: remote.ip,
    dnsName: remote.dnsName,
    url: remote.listening && host ? `http://${host}:${PORT}` : null,
    tokenRequired: Boolean(AUTH_TOKEN),
    error: remote.error,
  };
}

// ---- helpers ---------------------------------------------------------------
function send(res, status, body, type = 'application/json', cache = 'no-store') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

async function readBody(req) {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 1e6) throw new Error('Body too large');
  }
  return data ? JSON.parse(data) : {};
}

function tailFile(file, lines = 400) {
  try {
    const size = fs.statSync(file).size;
    const len = Math.min(size, 512 * 1024);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    return buf.toString('utf8').split('\n').slice(-lines).join('\n');
  } catch (e) {
    return `(could not read ${file}: ${e.code || e.message})`;
  }
}

function newestDiag(dir, prefix) {
  try {
    const f = fs.readdirSync(path.join(dir, '_diag')).filter((f) => f.startsWith(prefix)).sort().pop();
    return f ? path.join(dir, '_diag', f) : null;
  } catch {
    return null;
  }
}

async function collectState() {
  const dirs = runner.getRunnerDirs();
  const procs = await listProcesses();
  const [system, docker, runners, release] = await Promise.all([
    getSystemStatus(dirs[0]),
    getDockerStatus(),
    Promise.all(dirs.map((d) => runner.getRunnerStatus(d, procs))),
    latestRelease(),
  ]);
  const jobs = [];
  for (const r of runners) {
    const list = await getJobs(r.dir, 60);
    for (const [i, j] of list.entries()) {
      // A job without a result whose worker is gone was interrupted (runner killed, machine slept…)
      const status = j.result ? 'completed' : r.busy && i === 0 ? 'running' : 'interrupted';
      jobs.push({ ...j, file: undefined, status, runnerId: r.id, runnerName: r.name });
    }
  }
  jobs.sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));
  const cfg = getConfig();
  return {
    now: new Date().toISOString(),
    system,
    docker,
    runners,
    jobs: jobs.slice(0, 100),
    events: getEvents(80),
    latestRelease: release,
    watchdog: watchdogInfo(),
    remote: remoteInfo(),
    settings: { watchdog: cfg.watchdog, notifications: cfg.notifications, scanDirs: cfg.scanDirs },
  };
}

const runnerActions = {
  start: (dir) => runner.startRunner(dir),
  stop: (dir, b) => runner.stopRunner(dir, { force: b.force }),
  restart: (dir, b) => runner.restartRunner(dir, { force: b.force }),
  'install-service': (dir, b) => runner.installService(dir, { force: b.force }),
  'uninstall-service': (dir, b) => runner.uninstallService(dir, { force: b.force }),
  'clean-temp': (dir) => runner.cleanWorkTemp(dir),
  'clean-diag': (dir, b) => runner.cleanDiagLogs(dir, Number(b.days) || 7),
  unregister: (dir, b) => runner.unregisterRunner(dir, String(b.token || '').trim()),
  forget: async (dir) => (runner.forgetRunner(dir), { message: 'Runner removed from the monitor (nothing was deleted).' }),
};

// ---- routing ---------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

async function handle(req, res) {
  // Reject DNS-rebinding and cross-site requests.
  const host = hostOnly(req.headers.host);
  if (!allowedHosts().has(host)) return send(res, 403, { error: `Forbidden host "${host}". Add it to ALLOWED_HOSTS in .env.` });
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  // Anything not from this machine needs the access token when one is configured.
  if (!isLoopback(req) && AUTH_TOKEN) {
    const given = url.searchParams.get('token');
    if (given && safeEqual(given, AUTH_TOKEN)) {
      res.writeHead(302, { Location: p, 'Set-Cookie': `rm_token=${encodeURIComponent(AUTH_TOKEN)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
      return res.end();
    }
    if (!safeEqual(cookie(req, 'rm_token'), AUTH_TOKEN)) {
      return p.startsWith('/api/')
        ? send(res, 401, { error: 'Access token required' })
        : send(res, 401, LOGIN_PAGE, 'text/html; charset=utf-8');
    }
  }

  if (req.method === 'POST') {
    const origin = req.headers.origin;
    let originHost = null;
    try {
      originHost = origin ? new URL(origin).hostname.toLowerCase() : null;
    } catch {}
    if ((origin && !allowedHosts().has(originHost)) || req.headers['x-monitor'] !== '1') {
      return send(res, 403, { error: 'Forbidden' });
    }
  }

  if (req.method === 'GET' && !p.startsWith('/api/')) {
    const file = path.join(ROOT, 'public', p === '/' ? 'index.html' : path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(path.join(ROOT, 'public'))) return send(res, 404, 'Not found', 'text/plain');
    const ext = path.extname(file);
    // Fonts never change in place, and refetching them makes the text flash on every load.
    const cache = ext === '.woff2' ? 'private, max-age=31536000' : 'no-store';
    return fs.readFile(file, (err, data) => (err ? send(res, 404, 'Not found', 'text/plain') : send(res, 200, data, MIME[ext] || 'application/octet-stream', cache)));
  }

  try {
    if (req.method === 'GET' && p === '/api/state') return send(res, 200, await collectState());

    if (req.method === 'GET' && p === '/api/logs') {
      const source = url.searchParams.get('source');
      const lines = Math.min(Number(url.searchParams.get('lines')) || 400, 5000);
      if (source === 'events') return send(res, 200, getEvents(300).map((e) => `${e.time}  ${e.level.toUpperCase().padEnd(7)} ${e.message}`).join('\n'), 'text/plain; charset=utf-8');
      const dir = runner.findRunnerDir(url.searchParams.get('runner'));
      if (!dir) return send(res, 404, { error: 'Unknown runner' });
      let file;
      if (source === 'listener') file = newestDiag(dir, 'Runner_');
      else if (source === 'worker') file = newestDiag(dir, 'Worker_');
      else if (source === 'job') {
        const id = url.searchParams.get('job') || '';
        if (!/^Worker_[\w-]+$/.test(id)) return send(res, 400, { error: 'Bad job id' });
        file = path.join(dir, '_diag', `${id}.log`);
      } else if (source === 'output') {
        const svcName = fs.readFileSync(path.join(dir, 'svc.sh'), 'utf8').match(/^SVC_NAME="(.*)"$/m)?.[1]?.replace(/ /g, '_');
        const svcLog = svcName && path.join(os.homedir(), 'Library', 'Logs', svcName, 'stdout.log');
        file = svcLog && fs.existsSync(svcLog) && fs.existsSync(path.join(dir, '.service')) ? svcLog : runner.runnerOutputLog(dir);
      } else return send(res, 400, { error: 'Unknown source' });
      if (!file) return send(res, 200, '(no log file yet)', 'text/plain; charset=utf-8');
      return send(res, 200, `# ${file}\n${tailFile(file, lines)}`, 'text/plain; charset=utf-8');
    }

    let m;
    if (req.method === 'POST' && (m = p.match(/^\/api\/runners\/([\w-]+)\/([\w-]+)$/))) {
      const dir = runner.findRunnerDir(m[1]);
      if (!dir) return send(res, 404, { error: 'Unknown runner' });
      const action = runnerActions[m[2]];
      if (!action) return send(res, 404, { error: 'Unknown action' });
      return send(res, 200, await action(dir, await readBody(req)));
    }

    if (req.method === 'POST' && p === '/api/runners/add-existing') {
      const dir = runner.addRunnerDir(String((await readBody(req)).dir || ''));
      addEvent('info', `Added runner folder ${dir}`);
      return send(res, 200, { message: `Now monitoring ${dir}` });
    }

    if (req.method === 'GET' && p === '/api/setup/defaults') return send(res, 200, suggestDefaults());
    if (req.method === 'POST' && p === '/api/setup/create') return send(res, 200, createRunner(await readBody(req)));
    if (req.method === 'GET' && (m = p.match(/^\/api\/tasks\/(\w+)$/))) {
      const t = getTask(m[1]);
      return t ? send(res, 200, t) : send(res, 404, { error: 'Unknown task' });
    }

    if (req.method === 'POST' && p === '/api/docker/start') return send(res, 200, await startDocker());
    if (req.method === 'POST' && p === '/api/docker/prune') {
      const b = await readBody(req);
      return send(res, 200, await pruneDocker({ volumes: Boolean(b.volumes) }));
    }

    if (req.method === 'POST' && p === '/api/settings') {
      const b = await readBody(req);
      const patch = {};
      if (b.watchdog) patch.watchdog = b.watchdog;
      if (b.notifications) patch.notifications = b.notifications;
      if (Array.isArray(b.scanDirs)) patch.scanDirs = b.scanDirs.map(String);
      updateConfig(patch);
      if (patch.scanDirs) runner.discoverRunners();
      return send(res, 200, { message: 'Saved' });
    }

    return send(res, 404, { error: 'Not found' });
  } catch (e) {
    return send(res, e.code === 'BUSY' ? 409 : 400, { error: e.message, code: e.code });
  }
}

function requestListener(req, res) {
  handle(req, res).catch((e) => send(res, 500, { error: e.message }));
}

http.createServer(requestListener).listen(PORT, HOST, () => {
  console.log(`Runner Monitor listening on http://localhost:${PORT}`);
  addEvent('info', `Monitor started (watching ${runner.getRunnerDirs().length} runner${runner.getRunnerDirs().length === 1 ? '' : 's'})`);
  startWatchdog();
  // Tailscale often comes up after login items; keep trying, and follow IP changes.
  syncTailscale();
  setInterval(syncTailscale, 30000);
});
