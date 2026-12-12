import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

// Activity feed shown in the UI, also appended to disk so it survives restarts.
const FILE = path.join(DATA_DIR, 'logs', 'events.jsonl');
const MAX = 300;
let events = [];

try {
  events = fs.readFileSync(FILE, 'utf8').trim().split('\n').slice(-MAX).map((l) => JSON.parse(l));
} catch {}

export function addEvent(level, message, extra = {}) {
  const ev = { time: new Date().toISOString(), level, message, ...extra };
  events.push(ev);
  if (events.length > MAX) events = events.slice(-MAX);
  fs.appendFile(FILE, JSON.stringify(ev) + '\n', () => {});
  console.log(`[${ev.time}] ${level.toUpperCase()} ${message}`);
  return ev;
}

export function getEvents(limit = 100) {
  return events.slice(-limit).reverse();
}
