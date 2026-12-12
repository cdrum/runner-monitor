import fs from 'node:fs';
import { run, which } from './util.js';

// Locate the tailscale CLI: Homebrew/standalone install, or the one inside the Mac app.
async function cli() {
  const onPath = await which('tailscale');
  if (onPath) return onPath;
  const app = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  return fs.existsSync(app) ? app : null;
}

/** { ip, dnsName, online } for this machine on the tailnet, or null if unavailable. */
export async function tailscaleSelf() {
  const bin = await cli();
  if (!bin) return null;
  const r = await run(bin, ['status', '--json'], { timeout: 5000 });
  try {
    const self = JSON.parse(r.stdout).Self;
    const ip = (self.TailscaleIPs || []).find((a) => a.includes('.')) || null;
    return { ip, dnsName: (self.DNSName || '').replace(/\.$/, '') || null, online: self.Online !== false };
  } catch {
    return null;
  }
}
