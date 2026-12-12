import { execFile } from 'node:child_process';
import os from 'node:os';

// launchd and some terminals start us with a minimal PATH; make sure the usual
// homes of docker, colima, orb etc. are reachable.
const extraPath = ['/usr/local/bin', '/opt/homebrew/bin', '/opt/homebrew/sbin', `${os.homedir()}/.orbstack/bin`, '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
process.env.PATH = [...new Set([...(process.env.PATH || '').split(':').filter(Boolean), ...extraPath])].join(':');

export const isMac = process.platform === 'darwin';
export const isLinux = process.platform === 'linux';

/** Run a command, never throw. Resolves { ok, code, stdout, stderr }. */
export function run(cmd, args = [], opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15000, maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || (err && err.code === 'ENOENT' ? `${cmd}: command not found` : err?.killed ? `${cmd}: timed out` : '')),
      });
    });
  });
}

export async function which(cmd) {
  const r = await run('/usr/bin/which', [cmd]);
  return r.ok ? r.stdout.trim() : null;
}

export function notify(title, message) {
  if (isMac) {
    const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    run('/usr/bin/osascript', ['-e', `display notification "${esc(message)}" with title "${esc(title)}"`]);
  } else if (isLinux) {
    run('notify-send', [title, message]);
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Parse `ps` elapsed time ([[dd-]hh:]mm:ss) into seconds. */
export function parseEtime(s) {
  const [d, rest] = s.includes('-') ? s.split('-') : [0, s];
  const parts = rest.split(':').map(Number);
  while (parts.length < 3) parts.unshift(0);
  return Number(d) * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
}

export async function listProcesses() {
  const r = await run('/bin/ps', ['-axo', 'pid=,ppid=,etime=,command=']);
  return r.stdout.split('\n').filter(Boolean).map((line) => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    return m && { pid: Number(m[1]), ppid: Number(m[2]), uptime: parseEtime(m[3]), command: m[4] };
  }).filter(Boolean);
}
