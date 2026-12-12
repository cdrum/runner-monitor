const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let S = null; // latest /api/state
const expanded = new Set();
let jobFilter = 'all';
let activeTab = 'overview';

// ---------- formatting ----------
function bytes(n) {
  if (n == null || !Number.isFinite(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}
function dur(sec) {
  if (sec == null || !Number.isFinite(sec)) return '—';
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
  return `${Math.floor(sec / 86400)}d ${Math.floor((sec % 86400) / 3600)}h`;
}
function ago(iso) {
  if (!iso) return '—';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}
const when = (iso) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const secsBetween = (a, b) => (a ? ((b ? Date.parse(b) : Date.now()) - Date.parse(a)) / 1000 : null);
const jobState = (j) => (j.status === 'completed' ? j.result : j.status);

// ---------- API ----------
async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Monitor': '1' }, body: JSON.stringify(body) });
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json() : await res.text();
  if (!res.ok) {
    const err = new Error(data.error || res.statusText);
    err.code = data.code;
    throw err;
  }
  return data;
}

function toast(msg, isErr = false) {
  const t = document.createElement('div');
  t.className = `toast${isErr ? ' err' : ''}`;
  t.textContent = msg;
  $('#toasts').append(t);
  setTimeout(() => t.remove(), isErr ? 8000 : 4000);
}

function dialog({ title, body, ok = 'OK', danger = false, input = null }) {
  const d = $('#dialog');
  $('#dialog-title').textContent = title;
  $('#dialog-body').innerHTML = `<p>${body}</p>${input ? `<input id="dialog-input" placeholder="${esc(input)}" autocomplete="off" spellcheck="false">` : ''}`;
  const okBtn = $('#dialog-ok');
  okBtn.textContent = ok;
  okBtn.className = `btn ${danger ? 'danger' : 'primary'}`;
  d.returnValue = '';
  d.showModal();
  return new Promise((resolve) => {
    d.addEventListener('close', () => resolve(d.returnValue === 'ok' ? (input ? $('#dialog-input').value : true) : null), { once: true });
  });
}

/** Run an action; if the runner is busy, ask before forcing. */
async function act(path, body = {}, btn) {
  if (btn) btn.disabled = true;
  try {
    const r = await api(path, body);
    toast(r.message || 'Done');
  } catch (e) {
    if (e.code === 'BUSY' && (await dialog({ title: 'A job is running', body: `${esc(e.message)} Continue anyway?`, ok: 'Stop anyway', danger: true }))) {
      return act(path, { ...body, force: true }, btn);
    }
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
    refresh();
  }
}

// ---------- derived ----------
function runnerPill(r) {
  if (!r.configured) return '<span class="pill warn">Not configured</span>';
  if (!r.running) return '<span class="pill err">Offline</span>';
  if (r.busy) return '<span class="pill info busy">Running a job</span>';
  if (r.lastError) return '<span class="pill warn">Reconnecting</span>';
  return '<span class="pill ok">Idle · ready</span>';
}
const modeLabel = { service: 'Background service', monitor: 'Started by monitor', terminal: 'Terminal session', stopped: 'Stopped' };

function issues() {
  const out = [];
  const { docker, runners, system, latestRelease, settings } = S;
  if (!docker.running) {
    out.push({ level: 'err', title: 'Docker is not running', text: settings.watchdog.keepDockerRunning ? 'The watchdog will try to start it. Container jobs fail until it is up.' : 'Jobs that use containers or service containers will fail.', btn: docker.providers.length ? ['Start Docker', () => act('/api/docker/start')] : null });
  } else if (docker.autoStart === false) {
    out.push({ level: 'warn', title: 'Docker Desktop won’t start at login', text: 'Turn on “Start Docker Desktop when you sign in” in Docker Desktop → Settings → General, or keep the watchdog enabled.' });
  }
  for (const r of runners) {
    if (r.configured && !r.running) out.push({ level: r.stoppedByUser ? 'warn' : 'err', title: `Runner ${r.name} is offline`, text: r.stoppedByUser ? 'You stopped it. Jobs targeting it will queue on GitHub.' : 'Jobs will queue on GitHub until it comes back.', btn: ['Start', (b) => act(`/api/runners/${r.id}/start`, {}, b)] });
    if (r.running && r.mode === 'terminal') out.push({ level: 'warn', title: `${r.name} is running in a terminal window`, text: 'It stops if that terminal closes or the machine restarts. Install it as a background service so it starts at login.', btn: ['Install as service', (b) => act(`/api/runners/${r.id}/install-service`, {}, b)] });
    if (r.running && r.mode === 'monitor' && !settings.watchdog.keepRunnersRunning) out.push({ level: 'info', title: `${r.name} depends on the monitor`, text: 'It was started by the monitor but won’t come back after a reboot. Consider installing it as a service.', btn: ['Install as service', (b) => act(`/api/runners/${r.id}/install-service`, {}, b)] });
    if (r.lastError) out.push({ level: 'warn', title: `${r.name} is having trouble reaching GitHub`, text: `${r.lastError.message} (${ago(r.lastError.at)})` });
  }
  const sl = system.sleep;
  if (sl && !sl.sleepDisabled && !sl.preventedNow && !settings.watchdog.preventSleep) {
    out.push({ level: 'warn', title: 'This Mac may go to sleep', text: `System sleep is set to ${sl.sleepMinutes} min. A sleeping runner can’t pick up jobs.`, btn: ['Keep awake', () => saveSettings({ watchdog: { preventSleep: true } })] });
  }
  if (sl?.onBattery) out.push({ level: 'warn', title: 'Running on battery', text: 'Plug in for reliable builds; macOS may sleep regardless of settings on battery.' });
  if (system.disk && system.disk.free / 1e9 < settings.watchdog.diskWarnGb) {
    out.push({ level: 'warn', title: `Low disk space: ${bytes(system.disk.free)} free`, text: 'Builds and Docker images may fail to write.', btn: docker.running ? ['Prune Docker', pruneDocker] : null });
  }
  const outdated = runners.filter((r) => r.version && latestRelease?.version && r.version !== latestRelease.version);
  if (outdated.length) out.push({ level: 'info', title: `Runner update available: ${latestRelease.version}`, text: `${outdated.map((r) => `${r.name} is on ${r.version}`).join(', ')}. Runners update themselves automatically when GitHub requires it.` });
  return out;
}

// ---------- renderers ----------
function meter(label, used, total, valueText) {
  const pct = total ? Math.min(100, (used / total) * 100) : 0;
  const cls = pct > 90 ? 'err' : pct > 75 ? 'warn' : '';
  return `<div class="meter"><div class="meter-top"><span>${label}</span><span>${valueText}</span></div><div class="bar"><i class="${cls}" style="width:${pct.toFixed(1)}%"></i></div></div>`;
}

function renderHeader() {
  const { system, runners, docker } = S;
  const list = issues();
  const worst = list.some((i) => i.level === 'err') ? 'err' : list.some((i) => i.level === 'warn') ? 'warn' : 'ok';
  $('#brand-dot').className = `brand-dot ${worst}`;
  const busy = runners.filter((r) => r.busy).length;
  const online = runners.filter((r) => r.running).length;
  $('#host-line').textContent = `${system.hostname} · ${online}/${runners.length} runner${runners.length === 1 ? '' : 's'} online${busy ? ` · ${busy} busy` : ''} · Docker ${docker.running ? 'up' : 'down'}`;
  $('#updated').innerHTML = `${S.remote.listening ? `<span class="pill ok" title="${esc(S.remote.url)}">Tailscale</span> ` : ''}Updated ${new Date(S.now).toLocaleTimeString()}`;
  const color = { ok: '%2322a06b', warn: '%23d69e2e', err: '%23e53e3e' }[worst];
  $('#favicon').href = `data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><circle cx='8' cy='8' r='6' fill='${color}'/></svg>`;
  document.title = `${busy ? '● ' : ''}Runner Monitor — ${system.hostname}`;
}

function renderAttention() {
  const list = issues();
  const el = $('#attention');
  if (!list.length) {
    el.innerHTML = `<div class="alert ok"><span class="icon">✓</span><div class="msg"><b>All good</b><span>Runners are online, Docker is up and the machine is set up to stay awake.</span></div></div>`;
    return;
  }
  const icon = { err: '!', warn: '▲', info: 'i' };
  el.innerHTML = list.map((i, n) => `<div class="alert ${i.level}"><span class="icon">${icon[i.level]}</span><div class="msg"><b>${esc(i.title)}</b><span>${esc(i.text)}</span></div>${i.btn ? `<button class="btn sm" data-issue="${n}">${esc(i.btn[0])}</button>` : ''}</div>`).join('');
  $$('[data-issue]', el).forEach((b) => (b.onclick = () => list[Number(b.dataset.issue)].btn[1](b)));
}

function renderCards() {
  const { runners, docker, system } = S;
  const runnerCards = runners.map((r) => `
    <div class="card">
      <div class="card-title"><div><div class="label">Runner</div><div class="big">${esc(r.name)}</div></div><div style="margin-left:auto">${runnerPill(r)}</div></div>
      <dl class="kv">
        <dt>Serves</dt><dd>${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.url.replace('https://github.com/', ''))}</a>` : '—'}</dd>
        <dt>Mode</dt><dd>${modeLabel[r.mode]}${r.service.installed && r.mode !== 'service' ? ' (service installed)' : ''}</dd>
        <dt>Uptime</dt><dd>${r.running ? dur(r.uptime) : '—'}</dd>
        <dt>Version</dt><dd>${esc(r.version || '—')}</dd>
        <dt>Work folder</dt><dd>${bytes(r.workBytes)}</dd>
      </dl>
      <div class="actions">
        ${r.running
          ? `<button class="btn sm" data-ract="restart" data-id="${r.id}">Restart</button><button class="btn sm danger" data-ract="stop" data-id="${r.id}">Stop</button>`
          : `<button class="btn sm primary" data-ract="start" data-id="${r.id}" ${r.configured ? '' : 'disabled'}>Start</button>`}
        ${r.service.installed
          ? `<button class="btn sm" data-ract="uninstall-service" data-id="${r.id}" data-confirm="Remove the background service? The runner will stop and won’t start at login.">Remove service</button>`
          : `<button class="btn sm" data-ract="install-service" data-id="${r.id}" ${r.configured ? '' : 'disabled'}>Install as service</button>`}
      </div>
    </div>`).join('');

  const noRunner = runners.length ? '' : `<div class="card"><div class="card-title"><div><div class="label">Runner</div><div class="big">None yet</div></div></div><p class="muted">No runner installs found on this machine.</p><button class="btn primary sm" data-goto="setup">Add a runner</button></div>`;

  const dockerCard = `
    <div class="card">
      <div class="card-title"><div><div class="label">Docker</div><div class="big">${esc(docker.engine || (docker.providers[0] || 'Docker').replace('-', ' '))}</div></div><div style="margin-left:auto">${docker.running ? '<span class="pill ok">Running</span>' : '<span class="pill err">Not running</span>'}</div></div>
      ${docker.running ? `
        <dl class="kv">
          <dt>Version</dt><dd>${esc(docker.version)}</dd>
          <dt>Resources</dt><dd>${docker.cpus} CPUs · ${bytes(docker.memBytes)} RAM</dd>
          <dt>Containers</dt><dd>${docker.containersRunning} running / ${docker.containersTotal} total</dd>
          <dt>Images</dt><dd>${docker.images}</dd>
        </dl>
        ${docker.disk ? `<div class="label small muted" style="margin:-2px 0 4px;font-weight:600">Disk usage</div><dl class="kv">${docker.disk.map((d) => `<dt>${esc(d.type)}</dt><dd>${esc(d.size)} <span class="muted">· ${esc(d.reclaimable)} reclaimable</span></dd>`).join('')}</dl>` : ''}
        ${docker.containers.length ? `<div class="small muted" style="margin:-4px 0 10px">${docker.containers.map((c) => `<div>▸ ${esc(c.name)} <span>${esc(c.image)}</span> — ${esc(c.status)}</div>`).join('')}</div>` : ''}
        <div class="actions"><button class="btn sm" id="prune-btn">Free up space…</button></div>`
      : `<p class="muted small">${esc(docker.error || '')}</p>
        <div class="actions">${docker.providers.length ? '<button class="btn sm primary" id="docker-start">Start Docker</button>' : '<a class="btn sm" href="https://docs.docker.com/desktop/" target="_blank" rel="noopener">Install Docker</a>'}</div>`}
    </div>`;

  const sl = system.sleep;
  const sleepText = !sl ? '—' : sl.preventedByMonitor ? 'Kept awake by monitor' : sl.sleepDisabled ? 'Never sleeps' : sl.preventedNow ? `Awake (another app is preventing sleep; otherwise sleeps after ${sl.sleepMinutes} min)` : `Sleeps after ${sl.sleepMinutes} min`;
  const hostCard = `
    <div class="card">
      <div class="card-title"><div><div class="label">Host</div><div class="big">${esc(system.hostname)}</div></div><div style="margin-left:auto"><span class="pill plain">${esc(system.platform === 'darwin' ? 'macOS' : system.platform)} · ${esc(system.arch)}</span></div></div>
      ${meter('CPU', system.cpuPercent ?? 0, 100, `${system.cpuPercent ?? '—'}% · load ${system.loadAvg[0].toFixed(1)}`)}
      ${meter('Memory', system.memory.used, system.memory.total, `${bytes(system.memory.used)} / ${bytes(system.memory.total)}`)}
      ${system.disk ? meter('Disk', system.disk.total - system.disk.free, system.disk.total, `${bytes(system.disk.free)} free`) : ''}
      <dl class="kv">
        <dt>CPU</dt><dd>${esc(system.cpuModel)} (${system.cpuCount} cores)</dd>
        <dt>Uptime</dt><dd>${dur(system.uptime)}</dd>
        <dt>Sleep</dt><dd>${esc(sleepText)}</dd>
      </dl>
      ${sl ? `<label class="check"><input type="checkbox" id="keep-awake" ${S.settings.watchdog.preventSleep ? 'checked' : ''}> Keep this machine awake while the monitor runs</label>` : ''}
    </div>`;

  $('#status-cards').innerHTML = runnerCards + noRunner + dockerCard + hostCard;
  wireCommon($('#status-cards'));
  $('#docker-start')?.addEventListener('click', (e) => act('/api/docker/start', {}, e.target));
  $('#prune-btn')?.addEventListener('click', pruneDocker);
  $('#keep-awake')?.addEventListener('change', (e) => saveSettings({ watchdog: { preventSleep: e.target.checked } }));
}

function wireCommon(root) {
  $$('[data-ract]', root).forEach((b) => (b.onclick = async () => {
    if (b.dataset.confirm && !(await dialog({ title: 'Are you sure?', body: esc(b.dataset.confirm), ok: 'Continue', danger: true }))) return;
    act(`/api/runners/${b.dataset.id}/${b.dataset.ract}`, {}, b);
  }));
  $$('[data-goto]', root).forEach((b) => (b.onclick = () => showTab(b.dataset.goto)));
}

async function pruneDocker() {
  const v = await dialog({ title: 'Free up Docker space', body: 'Removes stopped containers, unused networks, dangling images and build cache. Type <b>volumes</b> to also delete unused volumes (databases in stopped containers will be lost), or leave empty.', ok: 'Prune', danger: true, input: 'optional: volumes' });
  if (v === null) return;
  toast('Pruning… this can take a minute.');
  act('/api/docker/prune', { volumes: v.trim().toLowerCase() === 'volumes' });
}

function stepList(j) {
  const start = Date.parse(j.startedAt);
  const end = Date.parse(j.finishedAt || j.lastActivityAt) || Date.now();
  const total = Math.max(1, (j.status === 'running' ? Date.now() : end) - start);
  if (!j.steps.length) return '<p class="muted small">No steps recorded yet.</p>';
  return `<ul class="steps">${j.steps.map((s) => {
    const st = s.result || (j.status === 'running' ? 'running' : 'interrupted');
    const s0 = Date.parse(s.startedAt), s1 = s.finishedAt ? Date.parse(s.finishedAt) : (j.status === 'running' ? Date.now() : s0);
    const left = ((s0 - start) / total) * 100, width = ((s1 - s0) / total) * 100;
    const isFail = st === 'Failed';
    const errs = s.errors.filter((e) => e && e !== 'Process completed with exit code 1.' || isFail);
    return `<li class="${esc(st)}"><span class="res ${esc(st)}">${resIcon(st)}</span><span>${esc(s.name)}</span><span class="track"><i class="${esc(st)}" style="left:${left.toFixed(2)}%;width:${Math.max(0, width).toFixed(2)}%"></i></span><span class="dur">${st === 'Skipped' ? 'skipped' : dur((s1 - s0) / 1000)}</span>
      ${isFail && errs.length ? `<div class="step-err">${esc(errs.join('\n').trim())}</div>` : ''}
      ${!isFail && errs.length ? `<div class="step-warn">⚠ ${errs.length} annotation${errs.length > 1 ? 's' : ''}: ${esc(errs[0].split('\n')[0].slice(0, 160))}${errs.length > 1 ? '…' : ''}</div>` : ''}
    </li>`;
  }).join('')}</ul>`;
}
const resIcon = (st) => ({ Succeeded: '✓', Failed: '✕', Skipped: '', running: '•', Canceled: '–', Cancelled: '–', interrupted: '?' })[st] ?? '?';

function jobRows(jobs, { compact = false } = {}) {
  if (!jobs.length) return '<div class="empty">No jobs yet. They’ll appear here as soon as GitHub sends one to this machine.</div>';
  const multi = S.runners.length > 1;
  return `<table class="jobs"><thead><tr><th></th><th>Job</th>${compact ? '' : '<th class="hide-sm">Branch</th>'}<th class="hide-sm">Started</th><th>Duration</th></tr></thead><tbody>${jobs.map((j) => {
    const st = jobState(j);
    const failed = j.steps.find((s) => s.result === 'Failed');
    const open = expanded.has(j.id);
    return `<tr class="job-row" data-job="${esc(j.id)}">
      <td><span class="res ${esc(st)}" title="${esc(st)}">${resIcon(st)}</span></td>
      <td><div class="job-name">${esc(j.job)}</div><div class="job-sub">${esc(j.workflow || '')} #${esc(j.runNumber ?? '?')}${j.prNumber ? ` · ${j.prUrl ? `<a class="pr-link" href="${esc(j.prUrl)}" target="_blank" rel="noopener">PR #${esc(j.prNumber)}</a>` : `PR #${esc(j.prNumber)}`}` : ''}${j.runAttempt && j.runAttempt !== '1' ? ` (attempt ${esc(j.runAttempt)})` : ''} · ${esc(j.repository || '')}${multi ? ` · on ${esc(j.runnerName)}` : ''}${failed ? ` · <span style="color:var(--err)">failed at “${esc(failed.name)}”</span>` : ''}${st === 'interrupted' ? ' · <span>no result recorded (runner stopped mid-job?)</span>' : ''}</div></td>
      ${compact ? '' : `<td class="hide-sm"><div class="job-sub" style="color:var(--text)">${esc(j.branch || '—')}</div><div class="job-sub">${esc(j.event || '')}${j.actor ? ` by ${esc(j.actor)}` : ''}</div></td>`}
      <td class="hide-sm num" title="${esc(when(j.startedAt))}">${ago(j.startedAt)}</td>
      <td class="num">${dur(secsBetween(j.startedAt, j.finishedAt || (j.status === 'running' ? null : j.lastActivityAt)))}</td>
    </tr>
    ${open ? `<tr class="detail"><td colspan="${compact ? 4 : 5}">
      ${stepList(j)}
      <div class="actions" style="margin-top:12px">
        ${j.runUrl ? `<a class="btn sm" href="${esc(j.runUrl)}" target="_blank" rel="noopener">Open run on GitHub ↗</a>` : ''}
        <button class="btn sm" data-joblog="${esc(j.id)}" data-runner="${esc(j.runnerId)}">View diagnostic log</button>
        ${j.sha ? `<span class="muted small">commit <code>${esc(j.sha.slice(0, 7))}</code></span>` : ''}
      </div>
    </td></tr>` : ''}`;
  }).join('')}</tbody></table>`;
}

function wireJobRows(root) {
  $$('a.pr-link', root).forEach((a) => (a.onclick = (e) => e.stopPropagation()));
  $$('tr.job-row', root).forEach((tr) => (tr.onclick = () => {
    const id = tr.dataset.job;
    expanded.has(id) ? expanded.delete(id) : expanded.add(id);
    renderJobs();
  }));
  $$('[data-joblog]', root).forEach((b) => (b.onclick = (e) => {
    e.stopPropagation();
    openLog(b.dataset.runner, 'job', b.dataset.joblog);
  }));
}

function renderJobs() {
  const jobs = S.jobs;
  // current job
  const running = jobs.filter((j) => j.status === 'running');
  $('#current-job').innerHTML = running.map((j) => {
    const cur = [...j.steps].reverse().find((s) => !s.result);
    return `<div class="card current" style="margin-bottom:16px">
      <div class="card-head"><h2><span class="res running">•</span> Now running: ${esc(j.job)}</h2><span class="muted small">${esc(j.workflow || '')} #${esc(j.runNumber ?? '')} · ${esc(j.branch || '')} · ${dur(secsBetween(j.startedAt))} elapsed${S.runners.length > 1 ? ` · ${esc(j.runnerName)}` : ''}</span></div>
      ${cur ? `<p class="small" style="margin:0 0 10px">Current step: <b>${esc(cur.name)}</b></p>` : ''}
      ${stepList(j)}
      ${j.runUrl ? `<div class="actions" style="margin-top:10px"><a class="btn sm" href="${esc(j.runUrl)}" target="_blank" rel="noopener">Watch live on GitHub ↗</a></div>` : ''}
    </div>`;
  }).join('');

  // stats (last 7 days)
  const week = jobs.filter((j) => j.result && Date.now() - Date.parse(j.startedAt) < 7 * 86400000);
  const ok = week.filter((j) => j.result === 'Succeeded').length;
  const durs = week.map((j) => secsBetween(j.startedAt, j.finishedAt)).filter((x) => x != null).sort((a, b) => a - b);
  const median = durs.length ? durs[Math.floor(durs.length / 2)] : null;
  const lastFail = jobs.find((j) => j.result === 'Failed');
  $('#stats').innerHTML = `<div class="stats">
    <div class="stat"><div class="v">${week.length}</div><div class="l">jobs · 7 days</div></div>
    <div class="stat"><div class="v">${week.length ? Math.round((ok / week.length) * 100) + '%' : '—'}</div><div class="l">success rate</div></div>
    <div class="stat"><div class="v">${dur(median)}</div><div class="l">median duration</div></div>
    <div class="stat"><div class="v">${lastFail ? ago(lastFail.startedAt) : '—'}</div><div class="l">last failure</div></div>
  </div>`;

  $('#recent-jobs').innerHTML = jobRows(jobs.slice(0, 8), { compact: true });
  wireJobRows($('#recent-jobs'));

  const filtered = jobs.filter((j) => jobFilter === 'all' || (jobFilter === 'failed' ? j.result && j.result !== 'Succeeded' : j.result === 'Succeeded'));
  $('#job-table').innerHTML = jobRows(filtered);
  wireJobRows($('#job-table'));
}

function renderFeed() {
  $('#feed').innerHTML = S.events.length
    ? S.events.slice(0, 40).map((e) => `<li><span class="d ${esc(e.level)}"></span><span>${esc(e.message)}</span><time title="${esc(new Date(e.time).toLocaleString())}">${ago(e.time)}</time></li>`).join('')
    : '<li class="empty">Nothing yet.</li>';
}

function renderChecklist() {
  const { docker, runners, system, settings } = S;
  const sl = system.sleep;
  const items = [
    [runners.some((r) => r.running) ? 'ok' : runners.length ? 'err' : 'warn', 'A runner is registered and online', runners.length ? `${runners.filter((r) => r.running).length} of ${runners.length} online` : 'Use the form to register one.'],
    [runners.length && runners.every((r) => r.service.installed) ? 'ok' : settings.watchdog.keepRunnersRunning ? 'warn' : 'err', 'Runners start automatically', runners.every((r) => r.service.installed) ? 'All runners are installed as services.' : 'Install runners as services so they survive reboots (the watchdog also restarts them while the monitor runs).'],
    [docker.running ? 'ok' : 'err', 'Docker is running', docker.running ? `${docker.engine} ${docker.version}` : docker.cliInstalled ? 'Installed but not running.' : 'Install Docker Desktop, OrbStack or Colima for container jobs.'],
    [docker.autoStart === false ? 'warn' : 'ok', 'Docker starts at login', docker.autoStart === false ? 'Enable it in Docker Desktop settings.' : settings.watchdog.keepDockerRunning ? 'Watchdog starts Docker if it stops.' : 'Unknown — check your Docker settings.'],
    [!sl || sl.sleepDisabled || settings.watchdog.preventSleep ? 'ok' : 'warn', 'Machine stays awake', !sl ? 'n/a' : sl.sleepDisabled ? 'System sleep is off.' : settings.watchdog.preventSleep ? 'Kept awake by the monitor.' : `Sleeps after ${sl.sleepMinutes} min idle.`],
    [system.disk && system.disk.free / 1e9 > settings.watchdog.diskWarnGb ? 'ok' : 'warn', 'Enough free disk', system.disk ? `${bytes(system.disk.free)} free` : '—'],
    [sl?.onBattery ? 'warn' : 'ok', 'On mains power', sl?.onBattery ? 'Running on battery.' : 'Plugged in.'],
  ];
  $('#checklist').innerHTML = items.map(([lvl, t, s]) => `<li><span class="ic ${lvl}">${lvl === 'ok' ? '✓' : lvl === 'warn' ? '!' : '✕'}</span><div>${esc(t)}<span class="sub">${esc(s)}</span></div></li>`).join('');
}

const watchdogFields = [
  ['keepDockerRunning', 'Keep Docker running', 'Start Docker automatically if it stops or isn’t running.'],
  ['keepRunnersRunning', 'Keep runners online', 'Restart runners that stop unexpectedly (not ones you stopped here).'],
  ['preventSleep', 'Keep this machine awake', 'Hold a no-sleep assertion while the monitor runs (macOS).'],
];
const notifyFields = [
  ['jobFailed', 'Job failed', 'Desktop notification when a job fails or is cancelled.'],
  ['jobSucceeded', 'Job succeeded', 'Desktop notification for every successful job.'],
  ['dockerDown', 'Docker went down', ''],
  ['runnerDown', 'Runner went offline', ''],
];
function toggleHtml(group, [key, title, sub], val) {
  return `<label class="toggle"><div><b>${esc(title)}</b>${sub ? `<span>${esc(sub)}</span>` : ''}</div><span class="switch"><input type="checkbox" data-group="${group}" data-key="${key}" ${val ? 'checked' : ''}><i></i></span></label>`;
}

function renderSettings() {
  const { settings, runners } = S;
  if (!$('#settings-panel-focus')) {
    $('#watchdog-settings').innerHTML = watchdogFields.map((f) => toggleHtml('watchdog', f, settings.watchdog[f[0]])).join('');
    $('#notify-settings').innerHTML = notifyFields.map((f) => toggleHtml('notifications', f, settings.notifications[f[0]])).join('');
    $$('[data-group]').forEach((i) => (i.onchange = () => saveSettings({ [i.dataset.group]: { [i.dataset.key]: i.checked } })));
  }
  if (document.activeElement !== $('#disk-warn')) $('#disk-warn').value = settings.watchdog.diskWarnGb;
  if (document.activeElement !== $('#scan-dirs')) $('#scan-dirs').value = settings.scanDirs.join('\n');

  $('#runner-maint').innerHTML = runners.length ? runners.map((r) => `
    <div class="maint">
      <div class="row gap"><span class="t">${esc(r.name)}</span>${runnerPill(r)}</div>
      <div class="p">${esc(r.dir)}</div>
      <div class="actions">
        <button class="btn sm" data-maint="clean-temp" data-id="${r.id}">Clear _work/_temp</button>
        <button class="btn sm" data-maint="clean-diag" data-id="${r.id}">Delete diag logs &gt; 7 days</button>
        <button class="btn sm" data-maint="forget" data-id="${r.id}">Stop monitoring</button>
        <button class="btn sm danger" data-maint="unregister" data-id="${r.id}">Remove from GitHub…</button>
      </div>
    </div>`).join('') : '<p class="muted">No runners yet.</p>';
  $$('[data-maint]').forEach((b) => (b.onclick = async () => {
    const a = b.dataset.maint, id = b.dataset.id;
    if (a === 'unregister') {
      const token = await dialog({ title: 'Remove runner from GitHub', body: 'This deregisters the runner and removes its service. Get a <b>removal token</b> from GitHub: Settings → Actions → Runners → the runner → Remove. The folder stays on disk.', ok: 'Remove', danger: true, input: 'Removal token' });
      if (token) act(`/api/runners/${id}/unregister`, { token }, b);
      return;
    }
    if (a === 'clean-diag' && !(await dialog({ title: 'Delete old diagnostic logs?', body: 'Job history older than 7 days will disappear from this dashboard.', ok: 'Delete', danger: true }))) return;
    if (a === 'forget' && !(await dialog({ title: 'Stop monitoring this runner?', body: 'Nothing is deleted or stopped. Remove the folder from “Folders scanned” too, or it may be rediscovered.', ok: 'Stop monitoring' }))) return;
    act(`/api/runners/${id}/${a}`, {}, b);
  }));
}

async function saveSettings(patch) {
  try {
    await api('/api/settings', patch);
    toast('Settings saved');
  } catch (e) {
    toast(e.message, true);
  }
  refresh();
}

function renderRemote() {
  const r = S.remote;
  let html;
  if (!r.enabled) {
    html = `<p class="muted small">Off — the dashboard is only reachable from this machine. To open it from your other devices, set <code>TAILSCALE_IP=auto</code> (or the machine’s 100.x address) and an <code>AUTH_TOKEN</code> in the monitor’s <code>.env</code>, then restart the monitor.</p>`;
  } else if (r.listening) {
    html = `<dl class="kv"><dt>Status</dt><dd><span class="pill ok">Listening</span></dd>
      <dt>URL</dt><dd><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.url)}</a></dd>
      ${r.dnsName && r.ip ? `<dt>IP</dt><dd>${esc(r.ip)}</dd>` : ''}
      <dt>Access</dt><dd>${r.tokenRequired ? 'Token required (open the URL with <code>?token=…</code> once per device)' : '<span style="color:var(--warn)">No token — anyone on your tailnet can control this runner. Set AUTH_TOKEN in .env.</span>'}</dd></dl>`;
  } else {
    html = `<dl class="kv"><dt>Status</dt><dd><span class="pill warn">Waiting</span></dd><dt>Detail</dt><dd>${esc(r.error || 'Starting…')}</dd></dl><p class="muted small">Retries every 30 seconds.</p>`;
  }
  $('#remote-info').innerHTML = html;
}

function renderLogRunnerSelect() {
  const sel = $('#log-runner');
  const want = S.runners.map((r) => r.id).join();
  if (sel.dataset.ids === want) return;
  const cur = sel.value;
  sel.innerHTML = S.runners.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
  sel.dataset.ids = want;
  if (cur) sel.value = cur;
}

function render() {
  renderHeader();
  renderAttention();
  renderCards();
  renderJobs();
  renderFeed();
  renderChecklist();
  renderSettings();
  renderRemote();
  renderLogRunnerSelect();
}

// ---------- logs ----------
let logJob = null;
async function loadLog() {
  const source = $('#log-source').value;
  const runner = $('#log-runner').value;
  const pre = $('#log-view');
  const params = new URLSearchParams({ source: logJob ? 'job' : source, runner: runner || '', lines: '800' });
  if (logJob) params.set('job', logJob);
  try {
    const text = await api(`/api/logs?${params}`);
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
    pre.textContent = text || '(empty)';
    if ($('#log-follow').checked && atBottom) pre.scrollTop = pre.scrollHeight;
  } catch (e) {
    pre.textContent = e.message;
  }
}
function openLog(runnerId, source, jobId) {
  logJob = source === 'job' ? jobId : null;
  $('#log-runner').value = runnerId;
  if (source !== 'job') $('#log-source').value = source;
  $('#log-follow').checked = false;
  showTab('logs');
  loadLog().then(() => ($('#log-view').scrollTop = $('#log-view').scrollHeight));
}

// ---------- tabs & wiring ----------
function showTab(name) {
  activeTab = name;
  $$('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === name));
  try { localStorage.setItem('tab', name); } catch {}
  history.replaceState(null, '', `#${name}`);
  if (name === 'logs') loadLog();
  if (name === 'setup') loadSetupDefaults();
}
$$('.tabs button').forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
$$('[data-goto]').forEach((b) => (b.onclick = () => showTab(b.dataset.goto)));
$$('#job-filter button').forEach((b) => (b.onclick = () => {
  jobFilter = b.dataset.f;
  $$('#job-filter button').forEach((x) => x.classList.toggle('active', x === b));
  renderJobs();
}));
$('#log-source').onchange = () => { logJob = null; loadLog(); };
$('#log-runner').onchange = () => loadLog();
$('#log-refresh').onclick = () => loadLog();
$('#disk-warn').onchange = (e) => saveSettings({ watchdog: { diskWarnGb: Math.max(1, Number(e.target.value) || 20) } });
$('#save-scan').onclick = () => saveSettings({ scanDirs: $('#scan-dirs').value.split('\n').map((s) => s.trim()).filter(Boolean) });

let setupLoaded = false;
async function loadSetupDefaults() {
  if (setupLoaded) return;
  setupLoaded = true;
  const d = await api('/api/setup/defaults');
  const f = $('#setup-form');
  f.name.value = d.name;
  f.parentDir.value = d.parentDir;
  $('#setup-platform').textContent = `Downloads the ${d.platform} runner`;
  const hint = () => ($('#setup-dir-hint').textContent = `→ ${f.parentDir.value.replace(/\/$/, '')}/actions-runner-${f.name.value || '…'}`);
  f.name.oninput = hint;
  f.parentDir.oninput = hint;
  hint();
}

$('#setup-form').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  const btn = f.querySelector('button[type=submit]');
  const body = { url: f.url.value, token: f.token.value, name: f.name.value, labels: f.labels.value, parentDir: f.parentDir.value, asService: f.asService.checked };
  const logEl = $('#setup-log');
  try {
    btn.disabled = true;
    const { taskId } = await api('/api/setup/create', body);
    f.token.value = '';
    logEl.classList.remove('hidden');
    const poll = async () => {
      const t = await api(`/api/tasks/${taskId}`);
      logEl.textContent = t.log.join('\n');
      logEl.scrollTop = logEl.scrollHeight;
      if (t.status === 'running') return setTimeout(poll, 1000);
      btn.disabled = false;
      setupLoaded = false;
      toast(t.status === 'done' ? 'Runner is set up and running' : `Setup failed: ${t.error}`, t.status !== 'done');
      refresh();
    };
    poll();
  } catch (err) {
    btn.disabled = false;
    toast(err.message, true);
  }
};

$('#existing-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await api('/api/runners/add-existing', { dir: e.target.dir.value });
    toast(r.message);
    e.target.reset();
    refresh();
  } catch (err) {
    toast(err.message, true);
  }
};

// ---------- polling ----------
let failing = 0;
async function refresh() {
  try {
    S = await api('/api/state');
    failing = 0;
    render();
  } catch (e) {
    failing++;
    $('#updated').textContent = 'Monitor server unreachable';
    $('#brand-dot').className = 'brand-dot err';
  }
}
setInterval(() => { if (!document.hidden) refresh(); }, 3000);
setInterval(() => { if (!document.hidden && activeTab === 'logs' && $('#log-follow').checked) loadLog(); }, 3000);
{
  let t = location.hash.slice(1);
  try { t ||= localStorage.getItem('tab'); } catch {}
  if (t && $(`[data-panel="${CSS.escape(t)}"]`)) showTab(t);
}
refresh();
