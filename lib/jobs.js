import fs from 'node:fs/promises';
import path from 'node:path';

// Each job the runner executes gets its own _diag/Worker_*.log. These are verbose
// debug logs, but they contain everything needed for a job history: the github
// context (repo, workflow, run id, branch), each step's name and result, and the
// step telemetry blocks that carry error messages for failed steps.

const cache = new Map(); // file -> { mtimeMs, size, job }

const TS = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})Z /;
const toIso = (s) => (s ? s.replace(' ', 'T') + 'Z' : null);

function githubContext(text) {
  const out = {};
  const start = text.indexOf('"github": {');
  if (start < 0) return out;
  const chunk = text.slice(start, start + 40000);
  const re = /"k": "([a-z_A-Z]+)",\s*"v": "((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(chunk))) {
    if (!(m[1] in out)) out[m[1]] = m[2];
  }
  return out;
}

export function parseWorkerLog(text, file) {
  const lines = text.split('\n');
  const firstTs = lines[0]?.match(TS)?.[1];
  let lastTs = firstTs;
  const gh = githubContext(text);
  const jobName = text.match(/"jobDisplayName": "((?:[^"\\]|\\.)*)"/)?.[1] || 'unknown';

  const steps = [];
  let cur = null;
  let result = null;
  let finishedAt = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const ts = line.match(TS)?.[1];
    if (ts) lastTs = ts;
    if (!line.includes('StepsRunner]') && !line.includes('ExecutionContext]') && !line.includes('JobRunner]')) continue;

    let m;
    if ((m = line.match(/Processing step: DisplayName='(.*)'$/))) {
      if (cur && !cur.finishedAt) cur.finishedAt = toIso(ts);
      cur = { name: m[1], startedAt: toIso(ts), finishedAt: null, result: null, errors: [] };
      steps.push(cur);
    } else if (line.includes('Publish step telemetry for current step {')) {
      // JSON object spans the following lines, terminated by a line "}."
      const buf = ['{'];
      let j = i + 1;
      for (; j < lines.length && j < i + 400; j++) {
        if (lines[j] === '}.') break;
        buf.push(lines[j]);
      }
      buf.push('}');
      i = j;
      try {
        const t = JSON.parse(buf.join('\n'));
        if (cur) {
          if (t.result) cur.result = t.result[0].toUpperCase() + t.result.slice(1);
          if (Array.isArray(t.errorMessages)) cur.errors.push(...t.errorMessages.map((e) => String(e).trim()));
          if (t.startTime) cur.startedAt = t.startTime;
          if (t.finishTime) cur.finishedAt = t.finishTime;
        }
      } catch {}
    } else if ((m = line.match(/current step result '(\w+)'/))) {
      if (cur) {
        cur.result ||= m[1];
        cur.finishedAt ||= toIso(ts);
      }
    } else if ((m = line.match(/Job result after all job steps finish: (\w+)/))) {
      result = m[1];
      finishedAt = toIso(ts);
    }
  }

  const runUrl = gh.server_url && gh.repository && gh.run_id
    ? `${gh.server_url}/${gh.repository}/actions/runs/${gh.run_id}${gh.run_attempt && gh.run_attempt !== '1' ? `/attempts/${gh.run_attempt}` : ''}`
    : null;

  const prNumber = (gh.ref || '').match(/^refs\/pull\/(\d+)\//)?.[1] || null;
  const prUrl = prNumber && gh.server_url && gh.repository ? `${gh.server_url}/${gh.repository}/pull/${prNumber}` : null;

  const branch = gh.head_ref || (gh.ref || '').replace(/^refs\/heads\//, '');

  return {
    id: path.basename(file, '.log'),
    file,
    job: jobName,
    workflow: gh.workflow || null,
    repository: gh.repository || null,
    runId: gh.run_id || null,
    runNumber: gh.run_number || null,
    runAttempt: gh.run_attempt || null,
    event: gh.event_name || null,
    actor: gh.actor || null,
    branch: branch || null,
    prNumber,
    prUrl,
    sha: gh.sha || null,
    runUrl,
    startedAt: toIso(firstTs),
    finishedAt,
    lastActivityAt: toIso(lastTs),
    result, // null while running (or if the worker died)
    steps,
  };
}

export async function getJobs(runnerDir, limit = 100) {
  const diag = path.join(runnerDir, '_diag');
  let files;
  try {
    files = (await fs.readdir(diag)).filter((f) => /^Worker_.*\.log$/.test(f)).sort().reverse().slice(0, limit);
  } catch {
    return [];
  }
  const jobs = [];
  for (const f of files) {
    const full = path.join(diag, f);
    try {
      const st = await fs.stat(full);
      const hit = cache.get(full);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        jobs.push(hit.job);
        continue;
      }
      const job = parseWorkerLog(await fs.readFile(full, 'utf8'), full);
      cache.set(full, { mtimeMs: st.mtimeMs, size: st.size, job });
      jobs.push(job);
    } catch {}
  }
  return jobs;
}
