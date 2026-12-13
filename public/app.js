const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let S = null; // latest /api/state
let skew = 0; // server clock minus this device's clock
let jobFilter = 'all';
let pickedJob = null; // key of the job shown in the Jobs detail panel
let autoPicked = false; // it was picked by default, not by a click
let activeTab = 'overview';

// ---------- formatting ----------
const now = () => Date.now() + skew;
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
  const s = (now() - Date.parse(iso)) / 1000;
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' });
}
const when = (iso) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const secsBetween = (a, b) => (a ? ((b ? Date.parse(b) : now()) - Date.parse(a)) / 1000 : null);
const countWord = (n) => ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'][n] ?? String(n);
const listNames = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`);
const machineWord = () => (S.system.platform === 'darwin' ? 'Mac' : 'machine');

/**
 * Replace an element's content only when it changed, so polling doesn't disturb
 * scrolling or text selection. Keyboard focus returns to the same control.
 */
function setHTML(el, html) {
  if (el.lastHTML === html) return;
  const focused = el.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  el.innerHTML = el.lastHTML = html;
  if (focused) $(`[data-key="${CSS.escape(focused)}"]`, el)?.focus({ preventScroll: true });
}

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

/** Resolves to null when dismissed, otherwise { text, checked }. `body` and `check` are HTML. */
function dialog({ title, body, ok = 'OK', danger = false, input = null, check = null }) {
  const d = $('#dialog');
  $('#dialog-title').textContent = title;
  $('#dialog-body').innerHTML = `<p class="muted">${body}</p>
    ${input ? `<input id="dialog-input" placeholder="${esc(input)}" aria-label="${esc(input)}" autocomplete="off" spellcheck="false">` : ''}
    ${check ? `<label class="check"><input type="checkbox" id="dialog-check"><span>${check}</span></label>` : ''}`;
  const okBtn = $('#dialog-ok');
  okBtn.textContent = ok;
  okBtn.className = `btn ${danger ? 'danger' : 'primary'}`;
  d.returnValue = '';
  d.showModal();
  return new Promise((resolve) => {
    d.addEventListener('close', () => resolve(d.returnValue === 'ok' ? { text: $('#dialog-input')?.value.trim() ?? '', checked: Boolean($('#dialog-check')?.checked) } : null), { once: true });
  });
}
$('#dialog-cancel').onclick = () => $('#dialog').close('cancel');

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

/** Resolves to whether the settings were saved. */
async function saveSettings(patch) {
  try {
    await api('/api/settings', patch);
    toast('Settings saved');
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  } finally {
    refresh();
  }
}

// ---------- derived ----------
const modeLabel = { service: 'Background service', monitor: 'Started by the monitor', terminal: 'Running in a terminal', stopped: 'Not running' };
const runningJob = (r) => S.jobs.find((j) => j.runnerId === r.id && j.status === 'running');
/** Runners that are down, leaving out ones the monitor is starting, restarting or removing. */
const offlineRunners = () => S.runners.filter((r) => r.configured && !r.running && !r.transition);

/** { lamp, ink, label, sub } for a runner's current state. */
function runnerState(r) {
  if (!r.configured) return { lamp: 'warn', ink: 't-warn', label: 'Not configured', sub: 'Finish setting it up' };
  if (!r.running && r.transition) return { lamp: 'warn', ink: 't-warn', label: r.transition, sub: 'This can take a minute' };
  if (!r.running) return { lamp: 'bad', ink: 't-bad', label: 'Offline', sub: r.stoppedByUser ? 'You stopped it' : 'Not running' };
  if (r.busy) {
    const j = runningJob(r);
    return { lamp: 'run', ink: 't-run', label: 'Running a job', sub: j ? `${j.job}, ${dur(secsBetween(j.startedAt))}` : 'Starting' };
  }
  if (r.lastError) return { lamp: 'warn', ink: 't-warn', label: 'Reconnecting', sub: 'Can’t reach GitHub' };
  return { lamp: 'ok', ink: 't-ok', label: 'Ready', sub: 'Waiting for a job' };
}

/** Things that need attention, apart from offline runners (the headline and the table cover those). */
function notices() {
  const out = [];
  const { docker, runners, system, settings } = S;
  if (!docker.running) {
    out.push({ level: 'bad', title: 'Docker is not running', text: settings.watchdog.keepDockerRunning ? 'The watchdog will try to start it. Container jobs fail until it is up.' : 'Jobs that use containers or service containers will fail.', btn: docker.providers.length ? ['Start Docker', (b) => act('/api/docker/start', {}, b)] : null });
  } else if (docker.autoStart === false) {
    out.push({ level: 'warn', title: 'Docker Desktop won’t start at login', text: 'In Docker Desktop, open Settings, General and turn on “Start Docker Desktop when you sign in”, or keep the watchdog on.' });
  }
  for (const r of runners) {
    if (r.running && r.mode === 'terminal') out.push({ level: 'warn', title: `${r.name} is running in a terminal window`, text: 'It stops if that terminal closes or the machine restarts. Install it as a background service so it starts at login.', btn: ['Install as service', (b) => act(`/api/runners/${r.id}/install-service`, {}, b)] });
    if (r.running && r.mode === 'monitor' && !settings.watchdog.keepRunnersRunning) out.push({ level: 'info', title: `${r.name} depends on the monitor`, text: 'It was started by the monitor and won’t come back after a reboot unless you install it as a service.', btn: ['Install as service', (b) => act(`/api/runners/${r.id}/install-service`, {}, b)] });
    if (r.lastError) out.push({ level: 'warn', title: `${r.name} is having trouble reaching GitHub`, text: `${r.lastError.message} (${ago(r.lastError.at)})` });
  }
  const sl = system.sleep;
  if (sl && !sl.sleepDisabled && !sl.preventedNow && !settings.watchdog.preventSleep) {
    out.push({ level: 'warn', title: `This ${machineWord()} may go to sleep`, text: `System sleep is set to ${sl.sleepMinutes} min. A sleeping runner can’t pick up jobs.`, btn: ['Keep awake', () => saveSettings({ watchdog: { preventSleep: true } })] });
  }
  if (sl?.onBattery) out.push({ level: 'warn', title: 'Running on battery', text: 'Plug in for reliable builds. On battery, macOS may sleep whatever the settings say.' });
  if (system.disk && system.disk.free / 1e9 < settings.watchdog.diskWarnGb) {
    out.push({ level: 'warn', title: `Low disk space: ${bytes(system.disk.free)} free`, text: 'Builds and Docker images may fail to write.', btn: docker.running ? ['Free up space…', pruneDocker] : null });
  }
  return out;
}

// Job ids are log file names, so two runners that start jobs in the same second share one.
const jobKey = (j) => `${j.runnerId}/${j.id}`;
const jobState = (j) => (j.status === 'completed' ? j.result : j.status);
/** Color family for a job or step result. */
const kind = (st) => ({ Succeeded: 'ok', Failed: 'bad', running: 'run' })[st] ?? 'off';
const resultWord = (st) => ({ running: 'Running', interrupted: 'Interrupted', Cancelled: 'Canceled' })[st] ?? st;
const jobEnd = (j) => j.finishedAt || (j.status === 'running' ? null : j.lastActivityAt);
const jobSecs = (j) => secsBetween(j.startedAt, jobEnd(j));
const runLabel = (j) => `${j.workflow || 'Workflow'} #${j.runNumber ?? '?'}`;
const failedStep = (j) => j.steps.find((s) => s.result === 'Failed');

function stepsOf(j) {
  return j.steps.map((s) => {
    const st = s.result || (j.status === 'running' ? 'running' : 'interrupted');
    const start = Date.parse(s.startedAt);
    const end = s.finishedAt ? Date.parse(s.finishedAt) : j.status === 'running' ? now() : start;
    const errors = s.errors.filter((e) => e && (st === 'Failed' || e !== 'Process completed with exit code 1.'));
    return { name: s.name, st, kind: kind(st), start, secs: Math.max(0, (end - start) / 1000), errors };
  });
}
const stepTime = (s) => (s.st === 'Skipped' ? 'Skipped' : dur(s.secs));
const stepClass = (s) => ({ run: 'now', bad: 'bad', off: 'off' })[s.kind] ?? '';
const annotations = (s) => `${s.errors.length} annotation${s.errors.length > 1 ? 's' : ''}${s.errors.length > 1 ? ', starting with' : ':'} “${esc(s.errors[0].split('\n')[0].slice(0, 160))}”`;
const errorBoxes = (steps) => steps.filter((s) => s.st === 'Failed').map((s) => `<div class="error-box"><b>${esc(s.name)} failed</b>${s.errors.length ? `<pre>${esc(s.errors.join('\n').trim())}</pre>` : ''}</div>`).join('');

// ---------- overview ----------
function renderHeader() {
  const { system, runners, remote } = S;
  const offline = offlineRunners();
  const levels = notices().map((n) => n.level);
  const worst = levels.includes('bad') || offline.some((r) => !r.stoppedByUser) ? 'err' : levels.includes('warn') || offline.length ? 'warn' : 'ok';
  const busy = runners.filter((r) => r.busy).length;
  $('#updated').className = 'updated';
  setHTML($('#updated'), `${remote.listening ? `<span class="on" title="${esc(remote.url)}">On Tailscale</span>` : ''}<span>Updated ${new Date(S.now).toLocaleTimeString()}</span>`);
  const color = { ok: '%2322a06b', warn: '%23d69e2e', err: '%23e53e3e' }[worst];
  $('#favicon').href = `data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><circle cx='8' cy='8' r='6' fill='${color}'/></svg>`;
  document.title = `${busy ? '● ' : ''}Runner Monitor — ${system.hostname}`;
  $$('.machine-word').forEach((el) => (el.textContent = machineWord()));
}

function headline() {
  const { runners } = S;
  const total = runners.length;
  const online = runners.filter((r) => r.running).length;
  const busy = runners.filter((r) => r.busy).length;
  if (!total) return 'No runners yet';
  if (total === 1) return `Your runner is ${!online ? 'offline' : busy ? 'online and running a job' : 'online'}`;
  const count = online === total ? `All ${total} runners online` : `${online} of ${total} runners online`;
  return busy ? `${count}, ${countWord(busy)} running ${busy === 1 ? 'a job' : 'jobs'}` : count;
}

function subline(list) {
  const { runners, docker, system, settings } = S;
  if (!runners.length) return 'Add one to start taking jobs from GitHub.';
  const offline = offlineRunners();
  const say = (rs, why, until) => {
    if (!rs.length) return '';
    const it = rs.length === 1 ? 'it' : 'them';
    return `${listNames(rs.map((r) => r.name))} ${why(rs.length === 1 ? 'is' : 'are', it)}. Jobs that target ${it} wait on GitHub ${until(it)}.`;
  };
  const text = [
    say(offline.filter((r) => !r.stoppedByUser), (is) => `${is} offline`, (it) => (settings.watchdog.keepRunnersRunning ? `while the watchdog tries to restart ${it}` : `until you start ${it}`)),
    say(offline.filter((r) => r.stoppedByUser), (is, it) => `${is} offline because you stopped ${it}`, (it) => `until you start ${it}`),
  ].filter(Boolean).join(' ');
  if (text || list.length) return text;
  if (runners.some((r) => !r.running)) return '';
  return docker.running && system.sleep ? `Docker is up and this ${machineWord()} is set to stay awake.` : docker.running ? 'Docker is up.' : '';
}

let noticeList = [];
function renderNotices() {
  noticeList = notices();
  $('#headline').textContent = headline();
  const sub = subline(noticeList);
  $('#subline').textContent = sub;
  $('#subline').classList.toggle('hidden', !sub);
  setHTML($('#notices'), noticeList.map((n, i) => `<li><span class="lamp ${n.level}" aria-hidden="true"></span><div class="msg"><b>${esc(n.title)}</b><span>${esc(n.text)}</span></div>${n.btn ? `<button class="btn" data-notice="${i}" data-key="notice:${esc(n.title)}">${esc(n.btn[0])}</button>` : ''}</li>`).join(''));
}

const HOUR = 3600000;
function laneHTML(r) {
  const end = now(), start = end - HOUR;
  const at = (t) => Math.max(0, Math.min(100, ((t - start) / HOUR) * 100));
  const jobs = S.jobs.filter((j) => j.runnerId === r.id && (Date.parse(jobEnd(j)) || end) > start).reverse();
  const blocks = jobs.map((j) => {
    const left = at(Date.parse(j.startedAt));
    const width = at(Date.parse(jobEnd(j)) || end) - left;
    const st = jobState(j);
    return `<i class="job k-${kind(st)}${width > 11 ? ` named${width > 18 ? ' wide' : ''}` : width < 1.5 ? ' thin' : ''}" style="left:${Math.min(left, 99.4).toFixed(2)}%;width:${width.toFixed(2)}%${width > 11 && kind(st) === 'off' ? ';color:var(--ink);line-height:20px' : ''}" title="${esc(`${j.job}, ${runLabel(j)}: ${resultWord(st).toLowerCase()}, ${dur(jobSecs(j))}`)}">${width > 11 ? esc(j.job) : ''}</i>`;
  }).join('');
  const tally = {};
  for (const j of jobs) { const w = resultWord(jobState(j)).toLowerCase(); tally[w] = (tally[w] || 0) + 1; }
  const label = jobs.length ? `${jobs.length} job${jobs.length > 1 ? 's' : ''} in the last hour: ${Object.entries(tally).map(([w, n]) => `${n} ${w}`).join(', ')}` : 'No jobs in the last hour';
  const up = r.running && r.uptime != null ? `<i class="up" style="left:${at(end - r.uptime * 1000).toFixed(2)}%"></i>` : '';
  return `<div class="lane" role="img" aria-label="${esc(label)}"><i class="tick" style="left:25%"></i><i class="tick" style="left:50%"></i><i class="tick" style="left:75%"></i>${up}${blocks}</div>`;
}

const repoLink = (url) => (url ? `<a class="sub" href="${esc(url)}" target="_blank" rel="noopener">${esc(url.replace('https://github.com/', ''))}</a>` : '');
// A fixed phase keeps the pulse steady when polling replaces the element.
const lampHTML = (k) => `<span class="lamp ${k}" aria-hidden="true"${k === 'run' ? ` style="animation-delay:-${Date.now() % 1800}ms"` : ''}></span>`;

function renderFleet() {
  const { runners, latestRelease } = S;
  if (!runners.length) {
    setHTML($('#fleet-table'), '<div class="empty stack-sm"><p>No runner folders were found on this machine.</p><button class="btn primary" data-goto="setup">Add a runner</button></div>');
    setHTML($('#fleet-foot'), '');
    return;
  }
  setHTML($('#fleet-table'), `<table class="fleet-t stacks">
    <thead><tr><th scope="col" class="c-name">Runner</th><th scope="col" class="c-state">State</th><th scope="col" class="c-lane"><div class="axis"><span>1h ago</span><span style="left:25%">45 min</span><span style="left:50%">30 min</span><span style="left:75%">15 min</span><span>Now</span></div></th><th scope="col" class="c-up">Uptime</th><th scope="col" class="c-work">Work</th><th scope="col" class="c-act">Control</th></tr></thead>
    <tbody>${runners.map((r) => {
      const st = runnerState(r);
      const btn = (a, label, cls = '', off = false) => `<button class="btn ${cls}" data-ract="${a}" data-id="${esc(r.id)}" data-key="${esc(r.id)}:${a}" aria-label="${label} ${esc(r.name)}"${off ? ' disabled' : ''}>${label}</button>`;
      return `<tr>
        <th scope="row" class="c-name"><span class="name">${esc(r.name)}</span>${repoLink(r.url)}</th>
        <td class="c-state"><div class="state">${lampHTML(st.lamp)}<div><b class="${st.ink}">${st.label}</b><span class="sub">${esc(st.sub)}</span></div></div></td>
        <td class="c-lane">${laneHTML(r)}</td>
        <td class="c-up nowrap${r.running ? '' : ' down'}">${r.running ? dur(r.uptime) : 'Stopped'}</td>
        <td class="c-work nowrap">${bytes(r.workBytes)}</td>
        <td class="c-act"><div class="actions">${r.running ? btn('restart', 'Restart') + btn('stop', 'Stop', 'danger') : btn('start', 'Start', 'primary', !r.configured || Boolean(r.transition))}</div></td>
      </tr>`;
    }).join('')}</tbody></table>`);

  const latest = latestRelease?.version;
  const outdated = latest ? runners.filter((r) => r.version && r.version !== latest) : [];
  const versions = [...new Set(outdated.map((r) => r.version))];
  const who = outdated.length === runners.length && versions.length === 1 && runners.length > 1
    ? `All ${countWord(runners.length)} are on ${versions[0]} and update`
    : `${listNames(outdated.map((r) => `${r.name} (${r.version})`))} update${outdated.length === 1 ? 's' : ''}`;
  setHTML($('#fleet-foot'), `<div class="legend"><span><i class="k-run"></i>Running</span><span><i class="k-ok"></i>Succeeded</span><span><i class="k-bad"></i>Failed</span><span><i class="k-off"></i>Canceled</span><span><i class="up"></i>Online</span></div>
    ${outdated.length ? `<span>Runner ${esc(latest)} is available. ${esc(who)} ${outdated.length === 1 ? 'itself' : 'themselves'} when GitHub requires it.</span>` : ''}`);
}

function renderLiveJobs() {
  setHTML($('#current-job'), S.jobs.filter((j) => j.status === 'running').map((j) => {
    const steps = stepsOf(j);
    const cur = steps.findLast((s) => s.kind === 'run');
    const total = steps.reduce((n, s) => n + s.secs, 0) || 1;
    const timed = steps.filter((s) => s.st !== 'Skipped' && s.secs >= 1);
    const longest = timed.reduce((a, b) => (b.secs > (a?.secs ?? 0) ? b : a), null);
    const notes = steps.filter((s) => s.st !== 'Failed' && s.errors.length);
    return `<section class="live">
      <div class="live-head"><div><h2>${esc(j.job)} ${cur ? `is on ${esc(cur.name)}` : steps.length ? 'is between steps' : 'is starting'}</h2><p class="muted">${esc(runLabel(j))}${j.branch ? ` on ${esc(j.branch)}` : ''}, running for ${dur(jobSecs(j))} on ${esc(j.runnerName)}</p></div>
      ${j.runUrl ? `<a class="btn" data-key="watch:${esc(jobKey(j))}" href="${esc(j.runUrl)}" target="_blank" rel="noopener">Watch on GitHub</a>` : ''}</div>
      ${timed.length ? `<div class="strip" role="img" aria-label="${esc(`Time spent in each step so far. The longest is ${longest.name}, at ${dur(longest.secs)}.`)}">${timed.map((s) => {
        const named = s.secs / total > 0.09;
        return `<i class="k-${s.kind}${named ? ' named' : ''}" style="flex:${s.secs.toFixed(1)} 1 0" title="${esc(`${s.name}, ${dur(s.secs)}`)}">${named ? esc(s.name) + (s === cur ? `, ${dur(s.secs)}` : '') : ''}</i>`;
      }).join('')}</div>` : ''}
      ${errorBoxes(steps)}
      ${steps.length ? `<ol class="steps">${steps.map((s) => `<li class="${stepClass(s)}"><span class="dot ${s.kind}" aria-hidden="true"></span><span class="n">${esc(s.name)}</span><span class="nowrap">${stepTime(s)}</span></li>`).join('')}</ol>` : '<p class="muted">No steps recorded yet.</p>'}
      ${notes.length ? `<div class="notes">${notes.map((s) => `<p>${esc(s.name)} left ${annotations(s)}.</p>`).join('')}</div>` : ''}
    </section>`;
  }).join(''));
}

function meter(label, pct, text) {
  const cls = pct > 90 ? 'bad' : pct > 75 ? 'warn' : '';
  return `<div><div class="meter-top"><span>${label}</span><span class="${cls ? `t-${cls}` : ''}">${text}</span></div><div class="bar"><i class="${cls}" style="width:${Math.max(0, Math.min(100, pct || 0)).toFixed(1)}%"></i></div></div>`;
}

function renderMachine() {
  const { system, settings } = S;
  const sl = system.sleep;
  const sleepText = !sl ? '' : sl.preventedByMonitor ? ', kept awake by the monitor' : sl.sleepDisabled ? ', never sleeps' : sl.preventedNow ? `, awake for now (another app is preventing sleep; otherwise sleeps after ${sl.sleepMinutes} min)` : `, sleeps after ${sl.sleepMinutes} min`;
  const m = system.memory, d = system.disk;
  setHTML($('#machine'), `<div><h2>${esc(system.hostname)}</h2><p class="muted small">${esc(system.cpuModel)}, ${system.cpuCount} cores. Up ${dur(system.uptime)}${sleepText}.</p></div>
    <div class="meters">
      ${meter('CPU', system.cpuPercent ?? 0, `${system.cpuPercent ?? '—'}%, load ${system.loadAvg[0].toFixed(1)}`)}
      ${meter('Memory', (m.used / m.total) * 100, `${bytes(m.used)} of ${bytes(m.total)}`)}
      ${d ? meter('Disk', ((d.total - d.free) / d.total) * 100, `${bytes(d.free)} free`) : ''}
    </div>
    ${sl ? `<label class="check"><input type="checkbox" id="keep-awake" data-key="keep-awake"${settings.watchdog.preventSleep ? ' checked' : ''}> Keep awake while the monitor runs</label>` : ''}`);
}

/** Docker prints sizes like "108.1GB (99%)". */
function dockerSize(s) {
  const m = String(s ?? '').match(/^([\d.]+)\s*([kKMGT]?B)/);
  return m ? { n: Number(m[1]) * { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 }[m[2].toUpperCase()], text: `${m[1]} ${m[2]}` } : { n: 0, text: '0 B' };
}
const diskLabel = { 'Local Volumes': 'Volumes', 'Build Cache': 'Build cache' };

function renderDocker() {
  const d = S.docker;
  const name = d.engine || { 'docker-desktop': 'Docker Desktop', orbstack: 'OrbStack', colima: 'Colima' }[d.providers[0]] || 'Docker';
  if (!d.running) {
    setHTML($('#docker'), `<div class="block-head"><h2>${esc(name)}</h2><b class="t-bad">Not running</b></div>
      ${d.error ? `<p class="muted small wrap">${esc(d.error)}</p>` : ''}
      <div class="actions">${d.providers.length ? '<button class="btn primary" data-docker="start" data-key="docker-start">Start Docker</button>' : '<a class="btn" href="https://docs.docker.com/desktop/" target="_blank" rel="noopener">Install Docker</a>'}</div>`);
    return;
  }
  const up = d.containers.map((c) => `${c.name} (${c.status.toLowerCase()})`);
  // "Unused" is Docker's own figure. Cleanup frees less, because it keeps tagged images and named volumes.
  const disk = (d.disk || []).map((x) => {
    const unused = dockerSize(x.reclaimable);
    return `<dt>${esc(diskLabel[x.type] || x.type)}</dt><dd>${esc(dockerSize(x.size).text)}${unused.n ? `<span class="muted">, ${esc(unused.text)} unused</span>` : ''}</dd>`;
  }).join('');
  setHTML($('#docker'), `<div class="block-head"><h2>${esc(name)}</h2><b class="t-ok">Running</b></div>
    <p class="muted small wrap">Version ${esc(d.version)} with ${d.cpus} CPUs and ${bytes(d.memBytes)} of RAM. ${d.containersRunning} of ${d.containersTotal} container${d.containersTotal === 1 ? '' : 's'} running${up.length ? `: ${esc(listNames(up))}` : ''}.</p>
    ${disk ? `<dl class="kv small">${disk}</dl>` : ''}
    <div class="actions"><button class="btn" data-docker="prune" data-key="docker-prune">Free up space…</button></div>`);
}

async function pruneDocker() {
  // Since Docker 23, `docker system prune --volumes` leaves named volumes alone.
  const keepsNamed = parseInt(S.docker.version, 10) >= 23;
  const v = await dialog({
    title: 'Free up Docker space',
    body: 'Removes stopped containers, unused networks, untagged images and unused build cache. Tagged images stay, even when nothing uses them.',
    check: keepsNamed
      ? 'Also delete unused volumes that have no name. Their data can’t be recovered. Named volumes stay.'
      : 'Also delete all unused volumes. Their data can’t be recovered, including databases that belong to stopped containers.',
    ok: 'Free up space',
    danger: true,
  });
  if (!v) return;
  toast('Freeing up space. This can take a minute.');
  act('/api/docker/prune', { volumes: v.checked });
}

function renderFeed() {
  setHTML($('#feed'), S.events.length
    ? S.events.slice(0, 40).map((e) => `<li>${e.level === 'error' || e.level === 'warn' ? `<span class="nowrap ${e.level === 'error' ? 't-bad' : 't-warn'}" aria-label="${e.level === 'error' ? 'Problem' : 'Warning'}"><b>!</b></span>` : ''}<span class="msg">${esc(e.message)}</span><time datetime="${esc(e.time)}" title="${esc(new Date(e.time).toLocaleString())}">${ago(e.time)}</time></li>`).join('')
    : '<li class="muted">Nothing yet.</li>');
}

function renderRecent() {
  const { jobs } = S;
  const week = jobs.filter((j) => j.result && now() - Date.parse(j.startedAt) < 7 * 86400000);
  const ok = week.filter((j) => j.result === 'Succeeded').length;
  const times = week.map((j) => secsBetween(j.startedAt, j.finishedAt)).filter((x) => x != null).sort((a, b) => a - b);
  const lastFail = jobs.find((j) => j.result === 'Failed');
  const stats = week.length ? `${week.length} job${week.length === 1 ? '' : 's'} in the last 7 days. ${Math.round((ok / week.length) * 100)}% succeeded, with a median time of ${dur(times[Math.floor(times.length / 2)])}.` : jobs.length ? 'No finished jobs in the last 7 days.' : '';
  $('#stats').textContent = [stats, lastFail ? `The last failure started ${when(lastFail.startedAt)}.` : ''].filter(Boolean).join(' ');
  $('#stats').classList.toggle('hidden', !jobs.length);
  setHTML($('#recent-jobs'), jobs.length ? `<table class="recent-t stacks">
    <thead><tr><th scope="col" class="c-res">Result</th><th scope="col" class="c-job">Job</th><th scope="col" class="c-when">Started</th><th scope="col" class="c-took">Took</th></tr></thead>
    <tbody>${jobs.slice(0, 8).map((j) => `<tr>${resultCell(j)}${jobCell(j)}${timeCells(j)}</tr>`).join('')}</tbody></table>` : emptyJobs);
}

// ---------- jobs ----------
const emptyJobs = '<p class="empty">No jobs yet. They appear here as soon as GitHub sends one to this machine.</p>';
const resultCell = (j) => `<td class="c-res"><span class="result t-${kind(jobState(j))}">${esc(resultWord(jobState(j)))}</span></td>`;
function jobCell(j, selected) {
  const failed = failedStep(j);
  return `<th scope="row" class="c-job"><button class="job-btn" data-job="${esc(jobKey(j))}" data-key="job:${esc(jobKey(j))}"${selected === undefined ? '' : ` aria-pressed="${selected}"`}><b>${esc(j.job)}</b><span class="sub">${esc(runLabel(j))}${j.prNumber ? `, PR #${esc(j.prNumber)}` : ''} on ${esc(j.runnerName)}</span>${failed ? `<span class="sub t-bad">Failed at ${esc(failed.name)}</span>` : ''}</button></th>`;
}
const timeCells = (j) => `<td class="c-when nowrap" title="${esc(when(j.startedAt))}">${ago(j.startedAt)}</td><td class="c-took nowrap">${dur(jobSecs(j))}</td>`;

function renderJobs() {
  const list = S.jobs.filter((j) => jobFilter === 'all' || (jobFilter === 'failed' ? j.result && j.result !== 'Succeeded' : j.result === 'Succeeded'));
  let sel = list.find((j) => jobKey(j) === pickedJob);
  if (!sel && list.length) {
    sel = list[0];
    // Keep showing this job when a newer one arrives.
    if (activeTab === 'jobs') {
      pickedJob = jobKey(sel);
      autoPicked = true;
    }
  }
  setHTML($('#job-table'), list.length ? `<table class="jobs-t stacks">
    <thead><tr><th scope="col" class="c-res">Result</th><th scope="col" class="c-job">Job</th><th scope="col" class="c-branch">Branch</th><th scope="col" class="c-when">Started</th><th scope="col" class="c-took">Took</th></tr></thead>
    <tbody>${list.map((j) => `<tr class="${j === sel ? 'picked' : ''}">${resultCell(j)}${jobCell(j, j === sel)}<td class="c-branch"><span class="branch">${esc(j.branch || '—')}</span><span class="sub">${esc(j.event || '')}${j.actor ? ` by ${esc(j.actor)}` : ''}</span></td>${timeCells(j)}</tr>`).join('')}</tbody></table>`
    : S.jobs.length ? '<p class="empty">No jobs match this filter.</p>' : emptyJobs);
  renderJobDetail(sel);
}

function renderJobDetail(j) {
  if (!j) return setHTML($('#job-detail'), '');
  const st = jobState(j);
  const took = dur(jobSecs(j));
  const verb = { running: `has been running for ${took}`, Succeeded: `succeeded in ${took}`, Failed: `failed after ${took}`, Canceled: `was canceled after ${took}`, Cancelled: `was canceled after ${took}`, Skipped: 'was skipped', interrupted: 'was interrupted' }[st] ?? `finished: ${st}`;
  const steps = stepsOf(j);
  const start = Date.parse(j.startedAt);
  const total = Math.max(1, (Date.parse(jobEnd(j)) || now()) - start);
  setHTML($('#job-detail'), `<button class="btn only-narrow" data-back data-key="back">Back to all jobs</button>
    <div><h2>${esc(j.job)} ${esc(verb)}</h2>
      <p class="muted">${[j.repository, j.branch].filter(Boolean).map(esc).join(', ')}</p>
      <p class="muted">${esc(runLabel(j))}${j.runAttempt && j.runAttempt !== '1' ? `, attempt ${esc(j.runAttempt)}` : ''}${j.event ? `, ${esc(j.event)}${j.actor ? ` by ${esc(j.actor)}` : ''}` : ''}</p>
      <p class="muted">Started ${esc(when(j.startedAt))} on ${esc(j.runnerName)}${j.sha ? `, commit <code>${esc(j.sha.slice(0, 7))}</code>` : ''}</p></div>
    <div class="actions">
      ${j.runUrl ? `<a class="btn" data-key="run" href="${esc(j.runUrl)}" target="_blank" rel="noopener">Open run on GitHub</a>` : ''}
      ${j.prUrl ? `<a class="btn" data-key="pr" href="${esc(j.prUrl)}" target="_blank" rel="noopener">PR #${esc(j.prNumber)}</a>` : ''}
      <button class="btn" data-joblog="${esc(jobKey(j))}" data-key="joblog">View log</button>
    </div>
    ${st === 'interrupted' ? '<p>No result was recorded. The runner probably stopped mid-job.</p>' : ''}
    ${errorBoxes(steps)}
    ${steps.length ? `<ol class="timeline">${steps.map((s) => `<li class="${stepClass(s)}"><span class="n">${esc(s.name)}</span><span class="track" aria-hidden="true">${s.st === 'Skipped' ? '' : `<i class="k-${s.kind}" style="left:${Math.min(98, Math.max(0, ((s.start - start) / total) * 100)).toFixed(1)}%;width:${((s.secs * 100000) / total).toFixed(1)}%"></i>`}</span><span class="d">${stepTime(s)}</span>${s.st !== 'Failed' && s.errors.length ? `<span class="note">${annotations(s)}</span>` : ''}</li>`).join('')}</ol>` : '<p class="muted">No steps recorded yet.</p>'}`);
}

function openJob(key) {
  pickedJob = key;
  autoPicked = false;
  if (activeTab !== 'jobs') {
    setJobFilter('all');
    showTab('jobs');
  }
  $('#jobs-layout').classList.add('open');
  $('#job-detail').scrollTop = 0;
  renderJobs();
  // On narrow screens the detail sits above the list.
  if (matchMedia('(max-width: 1080px)').matches) {
    $('#job-detail').scrollIntoView({ block: 'start' });
    $('#job-detail').focus({ preventScroll: true });
  }
}
function setJobFilter(f) {
  jobFilter = f;
  $$('#job-filter button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.f === f));
}

// ---------- add runner ----------
function renderChecklist() {
  const { docker, runners, system, settings } = S;
  const sl = system.sleep;
  const online = runners.filter((r) => r.running).length;
  const services = runners.length > 0 && runners.every((r) => r.service.installed);
  const items = [
    [online ? 'ok' : runners.length ? 'bad' : 'warn', 'A runner is online', runners.length ? `${online} of ${runners.length} online` : 'Use the form to register one'],
    [services ? 'ok' : settings.watchdog.keepRunnersRunning ? 'warn' : 'bad', 'Runners start automatically', services ? 'All are installed as services' : 'Install runners as services so they survive a reboot. The watchdog only restarts them while the monitor runs.'],
    [docker.running ? 'ok' : 'bad', 'Docker is running', docker.running ? `${docker.engine} ${docker.version}` : docker.cliInstalled ? 'Installed but not running' : 'Install Docker Desktop, OrbStack or Colima for container jobs'],
    [docker.autoStart === false ? 'warn' : 'ok', 'Docker starts at login', docker.autoStart === false ? 'Turn it on in Docker Desktop’s settings' : settings.watchdog.keepDockerRunning ? 'The watchdog starts Docker if it stops' : 'Unknown, so check your Docker settings'],
    [!sl || sl.sleepDisabled || settings.watchdog.preventSleep ? 'ok' : 'warn', 'Stays awake', !sl ? 'Not checked on this system' : sl.sleepDisabled ? 'System sleep is off' : settings.watchdog.preventSleep ? 'Kept awake by the monitor' : `Sleeps after ${sl.sleepMinutes} min idle`],
    [system.disk && system.disk.free / 1e9 > settings.watchdog.diskWarnGb ? 'ok' : 'warn', 'Enough free disk', system.disk ? `${bytes(system.disk.free)} free` : 'Unknown'],
    [sl?.onBattery ? 'warn' : 'ok', 'On mains power', sl?.onBattery ? 'Running on battery' : 'Plugged in'],
  ];
  const open = items.filter(([lvl]) => lvl !== 'ok').length;
  $('#checklist-title').textContent = open ? `${countWord(open)[0].toUpperCase()}${countWord(open).slice(1)} thing${open === 1 ? '' : 's'} to fix` : `This ${machineWord()} is ready`;
  $('#checklist-sub').textContent = open ? `${items.length - open} of ${items.length} checks for a dependable runner pass.` : `All ${items.length} checks for a dependable runner pass.`;
  setHTML($('#checklist'), items.map(([lvl, t, s]) => `<li>${lvl === 'ok' ? '<svg viewBox="0 0 18 18" role="img" aria-label="Passes"><path d="M3 9.5l4 4 8-9"/></svg>' : `<span class="lamp ${lvl}" role="img" aria-label="Needs attention"></span>`}<div><b>${esc(t)}</b><span class="sub">${esc(s)}</span></div></li>`).join(''));
}

// ---------- settings ----------
const toggleFields = {
  watchdog: [
    ['keepDockerRunning', 'Keep Docker running', 'Starts Docker if it stops.'],
    ['keepRunnersRunning', 'Keep runners online', 'Restarts runners that stop unexpectedly, but not ones you stopped here.'],
    ['preventSleep', 'Keep this machine awake', 'Prevents sleep while the monitor runs (macOS).'],
  ],
  notifications: [
    ['jobFailed', 'Job failed', 'When a job fails or is canceled.'],
    ['jobSucceeded', 'Job succeeded', 'Every time a job succeeds.'],
    ['dockerDown', 'Docker went down', 'When Docker stops responding.'],
    ['runnerDown', 'Runner went offline', 'When a runner stops unexpectedly.'],
  ],
};
const togglesHTML = (group) => toggleFields[group].map(([key, title, sub]) => `<div class="toggle"><div><b id="t-${key}">${esc(title)}</b><span class="sub">${esc(sub)}</span></div><button class="switch" role="switch" aria-checked="${Boolean(S.settings[group][key])}" aria-labelledby="t-${key}" data-toggle="${group}.${key}" data-key="${key}"></button></div>`).join('');

function renderSettings() {
  const { settings, runners } = S;
  setHTML($('#watchdog-settings'), togglesHTML('watchdog'));
  setHTML($('#notify-settings'), togglesHTML('notifications'));
  if (document.activeElement !== $('#disk-warn')) $('#disk-warn').value = settings.watchdog.diskWarnGb;
  if (!scanDirty) $('#scan-dirs').value = settings.scanDirs.join('\n');

  setHTML($('#runner-maint'), runners.length ? `<table class="maint-t stacks">
    <thead><tr><th scope="col" class="c-name">Runner</th><th scope="col" class="c-clean">Free up space</th><th scope="col" class="c-remove">Service and removal</th></tr></thead>
    <tbody>${runners.map((r) => {
      const st = runnerState(r);
      const btn = (a, label, cls = '', attr = 'maint', off = false) => `<button class="btn ${cls}" data-${attr}="${a}" data-id="${esc(r.id)}" data-key="${esc(r.id)}:${a}"${off ? ' disabled' : ''}>${label}</button>`;
      return `<tr>
        <th scope="row" class="c-name"><span class="name">${esc(r.name)}</span> <span class="state-word ${st.ink}">${st.label}</span><span class="sub">${modeLabel[r.mode]}${r.service.installed && r.mode !== 'service' ? ', service installed' : ''}${r.version ? `, version ${esc(r.version)}` : ''}</span><span class="sub">${esc(r.dir)}</span></th>
        <td class="c-clean"><div class="actions">${btn('clean-temp', 'Clear temp files')}${btn('clean-diag', 'Delete old logs')}</div></td>
        <td class="c-remove"><div class="actions">${r.service.installed ? btn('uninstall-service', 'Remove service', '', 'ract') : btn('install-service', 'Install as service', '', 'ract', !r.configured)}${btn('forget', 'Stop monitoring')}${btn('unregister', 'Remove from GitHub…', 'danger')}</div></td>
      </tr>`;
    }).join('')}</tbody></table>` : '<p class="empty">No runners yet.</p>');
}

async function maintain(a, id, btn) {
  if (a === 'unregister') {
    const v = await dialog({ title: 'Remove runner from GitHub', body: 'This deregisters the runner and removes its service. Get a <b>removal token</b> on GitHub: open Settings, Actions, Runners, choose the runner, then Remove. The folder stays on disk.', ok: 'Remove', danger: true, input: 'Removal token' });
    if (v?.text) act(`/api/runners/${id}/unregister`, { token: v.text }, btn);
    return;
  }
  if (a === 'clean-diag' && !(await dialog({ title: 'Delete old diagnostic logs?', body: 'Job history older than 7 days will disappear from this dashboard.', ok: 'Delete old logs', danger: true }))) return;
  if (a === 'forget' && !(await dialog({ title: 'Stop monitoring this runner?', body: 'Nothing is deleted or stopped. Remove the folder from “Folders scanned” too, or it may be found again.', ok: 'Stop monitoring' }))) return;
  act(`/api/runners/${id}/${a}`, {}, btn);
}

function renderRemote() {
  const r = S.remote;
  let html;
  if (!r.enabled) {
    html = '<p class="muted">Off. The dashboard only opens on this machine. To reach it from your other devices, set <code>TAILSCALE_IP=auto</code> (or the machine’s 100.x address) and an <code>AUTH_TOKEN</code> in the monitor’s <code>.env</code>, then restart the monitor.</p>';
  } else if (r.listening) {
    html = `<dl class="kv"><dt>Status</dt><dd><b class="t-ok">Listening</b></dd>
      <dt>Address</dt><dd><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.url)}</a></dd>
      ${r.dnsName && r.ip ? `<dt>IP</dt><dd>${esc(r.ip)}</dd>` : ''}
      <dt>Access</dt><dd>${r.tokenRequired ? 'Token required. Open the address with <code>?token=…</code> once on each device.' : '<span class="t-warn">No token, so anyone on your tailnet can control these runners. Set <code>AUTH_TOKEN</code> in <code>.env</code>.</span>'}</dd></dl>`;
  } else {
    html = `<dl class="kv"><dt>Status</dt><dd><b class="t-warn">Waiting</b></dd><dt>Detail</dt><dd>${esc(r.error || 'Starting…')}</dd></dl><p class="muted small">Retries every 30 seconds.</p>`;
  }
  setHTML($('#remote-info'), html);
}

// ---------- logs ----------
const sourceLabel = { output: 'console output', listener: 'listener diagnostics', worker: 'latest job diagnostics', events: 'Monitor activity' };
let logRunner = '';
let logSource = 'output';
let logJob = null; // id of the job on logRunner whose log is shown, if any

function renderLogPickers() {
  if (!S.runners.some((r) => r.id === logRunner)) logRunner = S.runners[0]?.id || '';
  const perRunner = logSource !== 'events' || logJob;
  setHTML($('#log-runner'), S.runners.map((r) => {
    const st = runnerState(r);
    return `<button data-logrunner="${esc(r.id)}" data-key="log:${esc(r.id)}" aria-pressed="${Boolean(perRunner && r.id === logRunner)}"><span class="lamp ${st.lamp}" style="animation:none" aria-hidden="true"></span><span>${esc(r.name)}</span><span class="sub">${st.label === 'Running a job' ? 'Running' : st.label}</span></button>`;
  }).join('') || '<p class="muted small">No runners yet.</p>');
  $$('#log-source button').forEach((b) => b.setAttribute('aria-pressed', !logJob && b.dataset.source === logSource));
  const name = S.runners.find((r) => r.id === logRunner)?.name || 'Runner';
  const j = logJob && S.jobs.find((x) => x.id === logJob && x.runnerId === logRunner);
  $('#log-title').textContent = logJob ? `${name}, log for ${j ? `${j.job}, ${runLabel(j)}` : logJob}` : logSource === 'events' ? sourceLabel.events : `${name}, ${sourceLabel[logSource]}`;
}

/** Color a log without changing its text, so copying still gives the raw lines. */
function paintLog(text) {
  return text.split('\n').map((line) => {
    const cls = /^(# \/|\.path=)/.test(line) ? 'l-dim'
      : /\bERR(OR)?\b|result: Failed/.test(line) ? 'l-bad'
      : /\bWARN(ING)?\b|result: Cancell?ed/.test(line) ? 'l-off'
      : /result: Succeeded|^√|\bSUCCESS\b/.test(line) ? 'l-ok'
      : /Running job: /.test(line) ? 'l-run' : '';
    const m = line.match(/^(\[?\d{4}-\d\d-\d\d[T ][\d:.]+Z?:?)(.*)$/);
    const body = m ? m[2] : line;
    return `${m ? `<span class="l-dim">${esc(m[1])}</span>` : ''}${cls ? `<span class="${cls}">${esc(body)}</span>` : esc(body)}`;
  }).join('\n');
}

let logRequest = 0;
async function loadLog({ toEnd = false } = {}) {
  const pre = $('#log-view');
  const mine = ++logRequest;
  const params = new URLSearchParams({ source: logJob ? 'job' : logSource, runner: logRunner, lines: '800' });
  if (logJob) params.set('job', logJob);
  let html;
  try {
    html = paintLog((await api(`/api/logs?${params}`)) || '(empty)');
  } catch (e) {
    html = esc(e.message);
  }
  if (mine !== logRequest) return; // another log was chosen meanwhile
  const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
  setHTML(pre, html);
  // Monitor activity lists the newest entry first.
  if (toEnd) pre.scrollTop = logSource === 'events' && !logJob ? 0 : pre.scrollHeight;
  else if ($('#log-follow').checked && atBottom && (logSource !== 'events' || logJob)) pre.scrollTop = pre.scrollHeight;
}
function showLog({ runner = logRunner, source = logSource, job = null }) {
  logRunner = runner;
  logSource = source;
  logJob = job;
  renderLogPickers();
  return loadLog({ toEnd: true });
}

// ---------- render ----------
function render() {
  renderHeader();
  renderNotices();
  renderFleet();
  renderLiveJobs();
  renderRecent();
  renderMachine();
  renderDocker();
  renderFeed();
  renderJobs();
  renderChecklist();
  renderSettings();
  renderRemote();
  renderLogPickers();
}

// ---------- tabs & wiring ----------
function showTab(name) {
  const changed = activeTab !== name;
  activeTab = name;
  $$('.tabs button').forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle('active', on);
    on ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current');
  });
  $$('.panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === name));
  try { localStorage.setItem('tab', name); } catch {}
  history.replaceState(null, '', `#${name}`);
  if (changed) scrollTo(0, 0);
  if (name === 'jobs' && changed && S) {
    if (autoPicked) pickedJob = null; // start from the newest job again
    renderJobs();
  }
  if (name === 'logs' && S) loadLog({ toEnd: true });
  if (name === 'setup') loadSetupDefaults();
}

const confirmService = 'The runner stops and won’t start at login until you install the service again.';
// Most controls are re-rendered by polling, so clicks are handled here.
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b || b.disabled) return;
  const d = b.dataset;
  if (d.tab) showTab(d.tab);
  else if (d.goto) showTab(d.goto);
  else if (d.notice) noticeList[Number(d.notice)]?.btn?.[1](b);
  else if (d.ract) {
    if (d.ract === 'uninstall-service' && !(await dialog({ title: 'Remove the background service?', body: confirmService, ok: 'Remove service', danger: true }))) return;
    act(`/api/runners/${d.id}/${d.ract}`, {}, b);
  } else if (d.maint) maintain(d.maint, d.id, b);
  else if (d.docker === 'start') act('/api/docker/start', {}, b);
  else if (d.docker === 'prune') pruneDocker();
  else if (d.toggle) {
    const [group, key] = d.toggle.split('.');
    const on = b.getAttribute('aria-checked') !== 'true';
    b.setAttribute('aria-checked', on); // now, so that a quick second click undoes the first
    if (!(await saveSettings({ [group]: { [key]: on } }))) $(`[data-toggle="${d.toggle}"]`).setAttribute('aria-checked', S.settings[group][key]);
  } else if (d.f) {
    setJobFilter(d.f);
    renderJobs();
  } else if (d.job) openJob(d.job);
  else if ('back' in d) {
    $('#jobs-layout').classList.remove('open');
    const row = $(`#job-table [data-job="${CSS.escape(pickedJob || '')}"]`);
    row?.scrollIntoView({ block: 'center' });
    row?.focus({ preventScroll: true });
  } else if (d.joblog) {
    const j = S.jobs.find((x) => jobKey(x) === d.joblog);
    showTab('logs');
    showLog({ runner: j.runnerId, job: j.id });
  } else if (d.logrunner) showLog({ runner: d.logrunner, source: logSource === 'events' ? 'output' : logSource });
  else if (d.source) showLog({ source: d.source });
});
document.addEventListener('change', async (e) => {
  if (e.target.id !== 'keep-awake') return;
  if (!(await saveSettings({ watchdog: { preventSleep: e.target.checked } }))) $('#keep-awake').checked = S.settings.watchdog.preventSleep;
});
$('#log-refresh').onclick = () => loadLog();
$('#disk-warn').onchange = (e) => saveSettings({ watchdog: { diskWarnGb: Math.max(1, Number(e.target.value) || 20) } });
let scanDirty = false; // unsaved edits that polling must not overwrite
$('#scan-dirs').oninput = () => (scanDirty = true);
$('#save-scan').onclick = async () => {
  const text = $('#scan-dirs').value;
  const saved = await saveSettings({ scanDirs: text.split('\n').map((s) => s.trim()).filter(Boolean) });
  if (saved && $('#scan-dirs').value === text) scanDirty = false;
};

let setupLoaded = false;
async function loadSetupDefaults() {
  if (setupLoaded) return;
  setupLoaded = true;
  const f = $('#setup-form').elements;
  const hint = () => {
    $('#setup-dir-hint').textContent = `Creates ${f.namedItem('parentDir').value.replace(/\/$/, '')}/actions-runner-${f.namedItem('name').value || '…'}`;
    const labels = f.namedItem('labels').value.split(',').map((s) => s.trim()).filter(Boolean);
    $('#setup-runs-on').textContent = `runs-on: ${labels.length ? `[self-hosted, ${labels.join(', ')}]` : 'self-hosted'}`;
  };
  $('#setup-form').oninput = hint;
  try {
    const d = await api('/api/setup/defaults');
    f.namedItem('name').value = d.name;
    f.namedItem('parentDir').value = d.parentDir;
    $('#setup-platform').textContent = `Downloads the ${d.platform} runner, registers it and starts it.`;
    hint();
  } catch (e) {
    setupLoaded = false;
    toast(e.message, true);
  }
}

$('#setup-form').onsubmit = async (e) => {
  e.preventDefault();
  const form = e.target;
  const f = Object.fromEntries(['url', 'token', 'name', 'labels', 'parentDir', 'asService'].map((n) => [n, form.elements.namedItem(n)]));
  const btn = $('button[type=submit]', form);
  const body = { url: f.url.value, token: f.token.value, name: f.name.value, labels: f.labels.value, parentDir: f.parentDir.value, asService: f.asService.checked };
  const logEl = $('#setup-log');
  try {
    btn.disabled = true;
    const { taskId } = await api('/api/setup/create', body);
    f.token.value = '';
    logEl.classList.remove('hidden');
    let misses = 0;
    const poll = async () => {
      let t;
      try {
        t = await api(`/api/tasks/${taskId}`);
        misses = 0;
      } catch (err) {
        // fetch throws a TypeError when the monitor can't be reached; give it a minute to return.
        if (err instanceof TypeError && ++misses < 20) return setTimeout(poll, 3000);
        btn.disabled = false;
        return toast(`Lost track of the setup: ${err.message}. It may still finish, so check the Overview page before trying again.`, true);
      }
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
    const r = await api('/api/runners/add-existing', { dir: $('#existing-dir').value });
    toast(r.message);
    e.target.reset();
    refresh();
  } catch (err) {
    toast(err.message, true);
  }
};

// ---------- polling ----------
// Don't replace a control between mouse down and mouse up. Opening a context menu can
// swallow the mouse up, so only plain presses count, and only for a short time.
let pressedAt = 0;
const pressing = () => Date.now() - pressedAt < 2000;
addEventListener('pointerdown', (e) => { if (e.button === 0 && !e.ctrlKey) pressedAt = Date.now(); }, true);
for (const t of ['pointerup', 'pointercancel']) addEventListener(t, () => setTimeout(() => (pressedAt = 0)), true);

async function refresh() {
  const first = !S;
  let next;
  try {
    next = await api('/api/state');
  } catch {
    $('#updated').className = 'updated lost';
    setHTML($('#updated'), '<span>Monitor not responding</span>');
    if (first) $('#headline').textContent = 'Can’t reach the monitor';
    return;
  }
  S = next;
  skew = Date.parse(S.now) - Date.now();
  if (!pressing() || first) render();
  if (first && activeTab === 'logs') loadLog({ toEnd: true });
}
setInterval(() => { if (!document.hidden) refresh(); }, 3000);
setInterval(() => { if (!document.hidden && S && activeTab === 'logs' && $('#log-follow').checked) loadLog(); }, 3000);
{
  let t = location.hash.slice(1);
  try { t ||= localStorage.getItem('tab'); } catch {}
  if (t && $(`[data-panel="${CSS.escape(t)}"]`)) showTab(t);
}
refresh();
