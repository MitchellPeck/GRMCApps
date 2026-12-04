// ── helpers ─────────────────────────────────────────────────────────────────
async function api(path, opts) {
  opts = opts || {};
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok) throw new Error((data && data.error) || ('Request failed (' + res.status + ')'));
  return data;
}
function esc(s) { return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(function () { t.hidden = true; }, 4000);
}
function setBtn(b, loading, label) {
  if (loading) { b.disabled = true; b.innerHTML = '<span class="spin"></span> ' + (label || 'Working…'); }
  else { b.disabled = false; b.textContent = b.getAttribute('data-default') || b.textContent; }
}
function when(local) {
  // "YYYY-MM-DD HH:MM" wall clock → "Sun Dec 6, 9:30 am"
  const d = new Date(local.replace(' ', 'T'));
  if (isNaN(d)) return local;
  const day = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined });
  const time = local.slice(11) === '00:00' ? '' : ', ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }).toLowerCase();
  return day + time;
}
const FIELD = { name: 'name', startLocal: 'time', endLocal: 'end', allDay: 'all-day', location: 'location' };
function fmtVal(f, v) {
  if (v === null || v === '') return '(none)';
  if (f === 'startLocal' || f === 'endLocal') return when(v);
  if (f === 'allDay') return v ? 'yes' : 'no';
  return v;
}
function section(title, count, inner) {
  return '<div class="card todo-section"><div class="ct">' + esc(title) + (count ? ' <span class="badge-count">' + count + '</span>' : '') + '</div>' +
    (inner || '<div class="empty">Nothing to do</div>') + '</div>';
}
async function act(path, body) {
  try { await api(path, { method: 'POST', body: body || {} }); await loadStatus(); }
  catch (e) { toast(e.message); }
}

// ── To do ───────────────────────────────────────────────────────────────────
let status = null;

async function loadStatus() {
  try { status = await api('/api/status'); } catch (e) { document.getElementById('todo').innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>'; return; }
  const s = status;
  document.getElementById('last-check').textContent = s.running ? 'Checking…' : s.lastRun ? 'Last checked ' + new Date(s.lastRun.at).toLocaleString() : 'Not checked yet';
  let banner = '';
  if (s.lastRun && !s.lastRun.ok) banner += '<div class="alert alert-err">The last check didn\'t finish: ' + esc(s.lastRun.error) + '. Downloads are off until a check succeeds.</div>';
  else if (!s.lastRun) banner += '<div class="alert alert-info">Set up Settings and Calendars, then press <b>Check now</b>.</div>';
  if (s.mappingChanged) banner += '<div class="alert alert-warn">The calendar mapping changed. Press <b>Check now</b> before downloading.</div>';
  if (s.unnamedLocations) banner += '<div class="alert alert-warn">' + s.unnamedLocations + ' Breeze location' + (s.unnamedLocations === 1 ? '' : 's') + ' need a name — see Calendars &amp; locations.</div>';
  document.getElementById('banner').innerHTML = banner;

  let html = '';
  // New events
  let inner = s.newEvents.map(function (n) {
    return '<div class="item"><div class="what"><b>' + esc(n.breezeName) + '</b> → PCO “' + esc(n.pcoCalendarName) + '”<small>' + n.count + ' event' + (n.count === 1 ? '' : 's') + ' not in Planning Center yet</small></div>' +
      '<div class="acts"><button class="btn btn-primary btn-sm" data-dl="' + esc(n.calendarId) + '"' + (s.canDownload ? '' : ' disabled') + '>Download .ics</button></div></div>';
  }).join('');
  inner += s.waiting.map(function (w) {
    return '<div class="item"><div class="what">Sent, waiting to appear in PCO: ' + w.count + '<small>' + esc(w.breezeName) + ' file from ' + new Date(w.createdAt).toLocaleDateString() + '</small></div>' +
      '<div class="acts"><button class="btn btn-secondary btn-sm" data-release="' + w.downloadId + '">Didn\'t import this file</button></div></div>';
  }).join('');
  html += section('New events to import', s.newEvents.reduce(function (a, n) { return a + n.count; }, 0), inner);

  if (s.sentNotFound.length) html += section('Sent but not found in PCO', s.sentNotFound.length, s.sentNotFound.map(function (x) {
    return '<div class="item"><div class="what">' + esc(x.name) + '<small>' + when(x.startLocal) + ' · sent ' + new Date(x.sentAt).toLocaleDateString() + ' — was the file imported?</small></div>' +
      '<div class="acts"><button class="btn btn-secondary btn-sm" data-again="' + esc(x.breezeId) + '">Send again</button></div></div>';
  }).join(''));

  html += section('Changed in Breeze — fix in PCO', s.changed.length, s.changed.map(function (c) {
    const what = c.unmapped ? 'its Breeze calendar is no longer synced — it may still be in Breeze; Done stops tracking it' : c.removed ? 'removed from Breeze' : c.diffs.map(function (d) { return FIELD[d.field] + ' ' + esc(fmtVal(d.field, d.from)) + ' → ' + esc(fmtVal(d.field, d.to)); }).join('; ');
    return '<div class="item"><div class="what"><b>' + esc(c.name) + '</b>, ' + when(c.startLocal) + '<small class="diff">' + what + '</small></div><div class="acts">' +
      (c.pcoUrl ? '<a class="btn btn-secondary btn-sm" target="_blank" rel="noopener" href="' + esc(c.pcoUrl) + '">Open in PCO</a>' : '') +
      '<button class="btn btn-primary btn-sm" data-done="' + esc(c.breezeId) + '">Done</button></div></div>';
  }).join(''));

  html += section('Needs a look', s.needsLook.length + s.formsNeedsLook.length,
    s.needsLook.map(function (n) {
      return '<div class="item"><div class="what"><b>' + esc(n.name) + '</b>, ' + when(n.startLocal) + '<small>Breeze event — is one of these the same event in PCO?</small><ul class="cands">' +
        n.candidates.map(function (c) {
          return '<li>PCO: <a target="_blank" rel="noopener" href="' + esc(c.url) + '">' + esc(c.name) + '</a>, ' + when(c.startLocal) +
            ' <button class="btn btn-primary btn-sm" data-same="' + esc(n.breezeId) + '|' + esc(c.pcoId) + '">Same event</button>' +
            ' <button class="btn btn-secondary btn-sm" data-diff="' + esc(n.breezeId) + '|' + esc(c.pcoId) + '">Different</button></li>';
        }).join('') + '</ul></div></div>';
    }).join('') +
    s.formsNeedsLook.map(function (f) {
      return '<div class="item"><div class="what"><b>' + esc(f.name) + '</b><small>Breeze form — is one of these its PCO signup?</small><ul class="cands">' +
        f.candidates.map(function (c) {
          return '<li>PCO: <a target="_blank" rel="noopener" href="' + esc(c.url) + '">' + esc(c.name) + '</a>' +
            ' <button class="btn btn-primary btn-sm" data-fsame="' + esc(f.formId) + '|' + esc(c.pcoId) + '">Same</button>' +
            ' <button class="btn btn-secondary btn-sm" data-fdiff="' + esc(f.formId) + '|' + esc(c.pcoId) + '">Different</button></li>';
        }).join('') + '</ul></div></div>';
    }).join(''));

  html += section('Registrations to set up in PCO', s.formsMissing.length, s.formsMissing.map(function (f) {
    return '<div class="item"><div class="what"><b>' + esc(f.name) + '</b><small>No PCO signup with this name yet. Create it in Registrations; it clears on the next check.</small></div><div class="acts">' +
      (f.url ? '<a class="btn btn-secondary btn-sm" target="_blank" rel="noopener" href="' + esc(f.url) + '">Open Breeze form</a>' : '') +
      '<button class="btn btn-secondary btn-sm" data-fnot="' + esc(f.formId) + '">Doesn\'t count</button></div></div>';
  }).join(''));

  if (s.formsToSort.length) html += section('New Breeze forms — do they count as registrations?', s.formsToSort.length, s.formsToSort.map(function (f) {
    return '<div class="item"><div class="what">' + (f.url ? '<a target="_blank" rel="noopener" href="' + esc(f.url) + '">' + esc(f.name) + '</a>' : esc(f.name)) + '</div><div class="acts">' +
      '<button class="btn btn-primary btn-sm" data-fyes="' + esc(f.formId) + '">Counts</button>' +
      '<button class="btn btn-secondary btn-sm" data-fnot="' + esc(f.formId) + '">Doesn\'t count</button></div></div>';
  }).join(''));

  document.getElementById('todo').innerHTML = html;
}

async function download(calendarId, btn) {
  setBtn(btn, true, 'Preparing…');
  try {
    const res = await fetch('/api/downloads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ calendarId: calendarId }) });
    if (!res.ok) { let e = {}; try { e = await res.json(); } catch (x) {} throw new Error(e.error || 'Download failed'); }
    const blob = await res.blob();
    const m = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = m ? m[1] : 'breeze.ics';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    toast('Downloaded. Import it in PCO: Calendar → Events → Import iCal.');
  } catch (e) { toast(e.message); }
  await loadStatus();
}

document.getElementById('todo').addEventListener('click', function (ev) {
  const b = ev.target.closest('button'); if (!b) return;
  const d = b.dataset;
  const pair = function (v) { return v.split('|'); };
  if (d.dl) return download(d.dl, b);
  b.disabled = true;
  if (d.release) return act('/api/downloads/' + d.release + '/release');
  if (d.again) return act('/api/events/' + encodeURIComponent(d.again) + '/send-again');
  if (d.done) return act('/api/events/' + encodeURIComponent(d.done) + '/done');
  if (d.same) { const p = pair(d.same); return act('/api/events/' + encodeURIComponent(p[0]) + '/same', { pcoId: p[1] }); }
  if (d.diff) { const p = pair(d.diff); return act('/api/events/' + encodeURIComponent(p[0]) + '/different', { pcoId: p[1] }); }
  if (d.fsame) { const p = pair(d.fsame); return act('/api/forms/' + encodeURIComponent(p[0]) + '/same', { signupId: p[1] }); }
  if (d.fdiff) { const p = pair(d.fdiff); return act('/api/forms/' + encodeURIComponent(p[0]) + '/different', { signupId: p[1] }); }
  if (d.fyes) return act('/api/forms/' + encodeURIComponent(d.fyes) + '/sort', { counts: true });
  if (d.fnot) return act('/api/forms/' + encodeURIComponent(d.fnot) + '/sort', { counts: false });
});

document.getElementById('btn-check').addEventListener('click', async function () {
  const b = this; setBtn(b, true, 'Checking…');
  try { const r = await api('/api/check', { method: 'POST' }); toast(r.ok ? 'Check finished' + (r.linked ? ' — ' + r.linked + ' matched' : '') : r.error); }
  catch (e) { toast(e.message); }
  setBtn(b, false); await loadStatus();
});

// ── Calendars & locations ───────────────────────────────────────────────────
let cals = null;
async function loadCalendars() {
  const el = document.getElementById('cal-list');
  try { cals = await api('/api/calendars'); } catch (e) { el.innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>'; return; }
  document.getElementById('cal-msg').innerHTML = cals.errors.map(function (e) { return '<div class="alert alert-warn">' + esc(e) + '</div>'; }).join('');
  if (!cals.breeze.length) { el.innerHTML = '<div class="empty">Connect Breeze in Settings to see its calendars.</div>'; return; }
  const opts = function (sel) {
    return '<option value="">— choose a PCO calendar —</option>' + cals.pco.map(function (p) {
      return '<option value="' + esc(p.id) + '"' + (p.id === sel ? ' selected' : '') + '>' + esc(p.name) + '</option>';
    }).join('') + (sel && !cals.pco.some(function (p) { return p.id === sel; }) ? '<option value="' + esc(sel) + '" selected>(saved) ' + esc(sel) + '</option>' : '');
  };
  el.innerHTML = cals.breeze.map(function (c, i) {
    return '<div class="map-row"><div><b>' + esc(c.name) + '</b></div>' +
      '<label class="check"><input type="checkbox" data-i="' + i + '" class="m-use"' + (c.ignored ? '' : ' checked') + '> Sync</label>' +
      '<select data-i="' + i + '" class="m-pco">' + opts(c.pcoCalendarId) + '</select></div>';
  }).join('');
}
document.getElementById('btn-cal').addEventListener('click', async function () {
  if (!cals) return;
  const b = this; setBtn(b, true, 'Saving…');
  const rows = cals.breeze.map(function (c, i) {
    const use = document.querySelector('.m-use[data-i="' + i + '"]').checked;
    const sel = document.querySelector('.m-pco[data-i="' + i + '"]');
    const pcoId = sel.value;
    const pcoName = pcoId ? sel.options[sel.selectedIndex].text.replace(/^\(saved\) /, '') : '';
    return { id: c.id, name: c.name, pcoCalendarId: pcoId, pcoCalendarName: pcoName, ignored: !use };
  });
  const missing = rows.filter(function (r) { return !r.ignored && !r.pcoCalendarId; });
  if (missing.length) { setBtn(b, false); toast('Choose a PCO calendar for ' + missing.map(function (r) { return r.name; }).join(', ')); return; }
  try { await api('/api/calendars', { method: 'PUT', body: rows }); toast('Mapping saved. Press Check now to read these calendars.'); }
  catch (e) { toast(e.message); }
  setBtn(b, false); loadCalendars();
});

async function loadLocations() {
  const el = document.getElementById('loc-list');
  let rows;
  try { rows = await api('/api/locations'); } catch (e) { el.innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>'; return; }
  if (!rows.length) { el.innerHTML = '<div class="empty">Locations appear here after the first check.</div>'; return; }
  el.innerHTML = rows.map(function (r) {
    return '<div class="loc-row"><span class="muted">Breeze #' + esc(r.id) + '</span><input type="text" data-loc="' + esc(r.id) + '" value="' + esc(r.name) + '" placeholder="e.g. Sanctuary">' +
      '<button class="btn btn-secondary btn-sm" data-locsave="' + esc(r.id) + '">Save</button></div>';
  }).join('');
}
document.getElementById('loc-list').addEventListener('click', async function (ev) {
  const b = ev.target.closest('button[data-locsave]'); if (!b) return;
  const id = b.dataset.locsave;
  const input = document.querySelector('input[data-loc="' + CSS.escape(id) + '"]');
  try { await api('/api/locations/' + encodeURIComponent(id), { method: 'PUT', body: { name: input.value } }); toast('Saved'); }
  catch (e) { toast(e.message); }
});

// ── Settings ────────────────────────────────────────────────────────────────
// The connections are a hub administrator's (the server refuses anyone else):
// for everyone else those boxes are greyed out and left out of what Save sends.
const CONNECTION_BOXES = ['s-sub', 's-bkey', 's-pid', 's-psec'];
let isHubAdmin = null; // not asked yet
async function lockConnections() {
  if (isHubAdmin === null) {
    try { isHubAdmin = !!(await api('/api/me')).isAdmin; } catch (e) { isHubAdmin = false; }
  }
  document.getElementById('set-admin-note').hidden = isHubAdmin;
  CONNECTION_BOXES.forEach(function (id) { document.getElementById(id).disabled = !isHubAdmin; });
}
async function loadSettings() {
  await lockConnections();
  let s;
  try { s = await api('/api/settings'); } catch (e) { document.getElementById('set-msg').innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>'; return; }
  document.getElementById('s-sub').value = s.breezeSubdomain;
  document.getElementById('s-tz').value = s.timezone;
  document.getElementById('s-hz').value = s.horizonMonths;
  document.getElementById('s-bkey-hint').textContent = s.hasBreeze ? 'Saved — leave blank to keep it' : 'Not set';
  document.getElementById('s-pid-hint').textContent = s.hasPco ? 'Saved (' + s.pcoAppIdHint + ') — leave blank to keep it' : 'Not set';
}
document.getElementById('btn-set').addEventListener('click', async function () {
  const b = this; setBtn(b, true, 'Saving…');
  const body = {
    breezeSubdomain: isHubAdmin ? document.getElementById('s-sub').value.trim() || undefined : undefined,
    breezeApiKey: isHubAdmin ? document.getElementById('s-bkey').value : undefined,
    pcoAppId: isHubAdmin ? document.getElementById('s-pid').value : undefined,
    pcoSecret: isHubAdmin ? document.getElementById('s-psec').value : undefined,
    timezone: document.getElementById('s-tz').value.trim() || undefined,
    horizonMonths: parseInt(document.getElementById('s-hz').value, 10) || undefined,
  };
  try {
    await api('/api/settings', { method: 'PUT', body: body });
    ['s-bkey', 's-pid', 's-psec'].forEach(function (id) { document.getElementById(id).value = ''; });
    document.getElementById('set-msg').innerHTML = '<div class="alert alert-ok">Saved</div>';
    loadSettings();
  } catch (e) { document.getElementById('set-msg').innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>'; }
  setBtn(b, false);
});

// ── tabs ────────────────────────────────────────────────────────────────────
function switchTab(id) {
  document.querySelectorAll('.tab').forEach(function (t) { t.classList.toggle('active', t.dataset.tab === id); });
  document.querySelectorAll('.panel').forEach(function (p) { p.classList.toggle('active', p.id === 'p-' + id); });
  if (id === 'todo') loadStatus();
  if (id === 'calendars') { loadCalendars(); loadLocations(); }
  if (id === 'settings') loadSettings();
  if (id === 'people') { loadPeople(); upTimers = upTimers || {}; loadMembership(); loadBirthdays(); loadGroups(); showMerge(); loadPhotos(); loadFieldMap(); }
}
document.querySelectorAll('.tab').forEach(function (t) { t.addEventListener('click', function () { switchTab(t.dataset.tab); }); });
// Open a tab from the address (e.g. #people) so it can be bookmarked.
if (/^#(people|calendars|settings)$/.test(location.hash)) switchTab(location.hash.slice(1)); else loadStatus();

// ── People ──────────────────────────────────────────────────────────────────
function list(items) { return items && items.length ? items.map(esc).join(', ') : '<span class="muted">none</span>'; }

async function loadPeople() {
  let s;
  try { s = await api('/api/people/status'); } catch (e) { document.getElementById('pp-body').innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>'; return; }
  const lr = s.lastRun;
  document.getElementById('pp-head').textContent = 'People — ' + (s.running ? 'syncing…' : lr ? 'last synced ' + new Date(lr.at).toLocaleString() + (lr.ok ? ' (' + lr.changed + ' change' + (lr.changed === 1 ? '' : 's') + ')' : '') : 'not synced yet');
  document.getElementById('pp-line').textContent = 'Syncing: ' + (s.syncing ? 'on' : 'off') + ' · ' + s.counts.breeze + ' in Breeze · ' + s.counts.linked + ' linked to Planning Center · ' + s.counts.review + ' to look at';
  // The shared .btn style sets display, so the hidden attribute alone isn't enough.
  document.getElementById('pp-start').style.display = s.syncing ? 'none' : '';
  document.getElementById('pp-pause').style.display = s.syncing ? '' : 'none';
  let banner = '';
  if (!s.syncing) banner += '<div class="alert alert-info">Nothing is written to Planning Center until you press <b>Start syncing</b>. Sync now only reads and matches.</div>';
  if (lr && !lr.ok) banner += '<div class="alert alert-err">The last sync didn\'t finish: ' + esc(lr.error) + '</div>';
  if (s.heldAll) banner += '<div class="alert alert-warn">Nothing was written: ' + esc(s.heldAll) + '. Check "Waiting for your OK", then <button class="btn btn-sm-gold" data-approverun="1">Approve all</button> (they\'re written on the next sync).</div>';
  document.getElementById('pp-banner').innerHTML = banner;

  let html = '';
  html += section('Needs a look', s.needsLook.filter(function (n) { return !n.decided; }).length, s.needsLook.map(function (n) {
    const b = n.breeze;
    const who = '<b>' + esc(b.name) + '</b><small>Breeze · emails: ' + list(b.emails) + ' · phones: ' + list(b.phones) + '</small>';
    const cands = n.candidates.map(function (c) {
      return '<li>PCO: <a target="_blank" rel="noopener" href="' + esc(c.url) + '">' + esc(c.name) + '</a> · ' + list(c.emails) + ' · ' + list(c.phones) +
        ' <button class="btn btn-primary btn-sm" data-psame="' + esc(n.breezeId) + '|' + esc(c.pcoId) + '">Same person</button></li>';
    }).join('');
    const state = n.decided === 'create' ? ' <span class="pill pill-info">will be created</span>' : '';
    return '<div class="item"><div class="what">' + who + state + (cands ? '<ul class="cands">' + cands + '</ul>' : '<small>Not found in Planning Center.</small>') + '</div><div class="acts">' +
      '<button class="btn btn-secondary btn-sm" data-pcreate="' + esc(n.breezeId) + '">Create new in PCO</button>' +
      '<button class="btn btn-secondary btn-sm" data-pskip="' + esc(n.breezeId) + '">Skip</button></div></div>';
  }).join(''));
  html += section('Waiting for your OK', s.held.length, s.held.map(function (h) {
    return '<div class="item"><div class="what"><b>' + esc(h.name) + '</b> — ' + esc(h.reason) + '<small>' + h.summary.map(esc).join('<br>') + '</small></div><div class="acts">' +
      '<button class="btn btn-primary btn-sm" data-papprove="' + esc(h.breezeId) + '">Approve</button>' +
      '<button class="btn btn-secondary btn-sm" data-pdiscard="' + esc(h.breezeId) + '">Keep Planning Center as is</button></div></div>';
  }).join(''));
  if (s.errors.length) html += section('Errors', s.errors.length, s.errors.map(function (e) {
    return '<div class="item"><div class="what"><b>' + esc(e.name) + '</b><small>' + esc(e.message) + '</small></div></div>';
  }).join(''));
  if (s.warnings.length) html += section('Warnings', s.warnings.length, s.warnings.map(function (w) { return '<div class="item"><div class="what">' + esc(w) + '</div></div>'; }).join(''));
  html += section('Recent changes', 0, s.recent.map(function (c) {
    return '<div class="item"><div class="what">' + esc(c.name) + ': ' + esc(c.what) + (c.to !== null ? ' → ' + esc(c.to) : '') + '<small>' + new Date(c.at).toLocaleString() + '</small></div></div>';
  }).join(''));
  document.getElementById('pp-body').innerHTML = html;
}

document.getElementById('p-people').addEventListener('click', function (ev) {
  const b = ev.target.closest('button'); if (!b) return;
  const d = b.dataset;
  const go = async function (path, body) {
    b.disabled = true;
    try { await api(path, { method: 'POST', body: body || {} }); } catch (e) { toast(e.message); }
    loadPeople();
  };
  if (d.psame) { const p = d.psame.split('|'); return go('/api/people/review/' + encodeURIComponent(p[0]), { same: p[1] }); }
  if (d.pcreate) return go('/api/people/review/' + encodeURIComponent(d.pcreate), { create: true });
  if (d.pskip) return go('/api/people/review/' + encodeURIComponent(d.pskip), { skip: true });
  if (d.papprove) return go('/api/people/held/' + encodeURIComponent(d.papprove) + '/approve');
  if (d.pdiscard) return go('/api/people/held/' + encodeURIComponent(d.pdiscard) + '/discard');
  if (d.approverun) return go('/api/people/held/approve-run');
});

[['pp-sync', '/api/people/sync', 'Syncing…'], ['pp-start', '/api/people/start', 'Starting…'], ['pp-pause', '/api/people/pause', 'Pausing…']].forEach(function (x) {
  document.getElementById(x[0]).addEventListener('click', async function () {
    const b = this; setBtn(b, true, x[2]);
    try { const r = await api(x[1], { method: 'POST' }); if (r && r.error) toast(r.error); else if (x[0] === 'pp-sync') toast(r.ok ? 'Sync finished' : r.error); }
    catch (e) { toast(e.message); }
    setBtn(b, false); loadPeople();
  });
});

// Membership status
let msData = null;
var upTimers; // set in switchTab: opening the page at #people runs before this line
async function loadMembership() {
  const el = document.getElementById('ms-list');
  showUpdate('membership', 'ms-msg');
  try { msData = await api('/api/people/membership'); } catch (e) { msData = null; el.innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>'; return; }
  el.innerHTML = '<datalist id="ms-choices">' + msData.choices.map(function (c) { return '<option value="' + esc(c) + '">'; }).join('') + '</datalist>' +
    msData.options.map(function (o, i) {
      return '<div class="loc-row"><span>' + esc(o.value) + ' <small class="muted">' + o.count + (o.count === 1 ? ' person' : ' people') + '</small></span>' +
        '<input type="text" list="ms-choices" class="ms-v" data-i="' + i + '" aria-label="Planning Center membership for ' + esc(o.value) + '" value="' + esc(o.pco) + '" placeholder="(leave unchanged)"><span></span></div>';
    }).join('');
}
// One "update everyone" at a time per kind: membership, birthdate, child.
async function showUpdate(kind, id) {
  clearTimeout(upTimers[kind]);
  let p;
  try { p = (await api('/api/people/update'))[kind]; } catch (e) { upTimers[kind] = setTimeout(function () { showUpdate(kind, id); }, 5000); return; }
  if (!p) return;
  const n = function (c, t) { return c ? '<br>' + c + ' ' + t : ''; };
  const head = p.running ? 'Updating… ' + p.checked + ' of ' + p.total + ' checked' : p.error ? 'Stopped: ' + esc(p.error) + '. Press the button again to continue.' : p.problems.length ? 'Finished, but some weren\'t accepted.' : 'Finished.';
  document.getElementById(id).innerHTML = '<div class="alert ' + (p.error || p.problems.length ? 'alert-warn' : 'alert-info') + '">' + head +
    '<br>' + p.updated + ' changed, ' + p.already + ' already correct' + n(p.kept, 'kept as you set them in Planning Center') + n(p.removed, 'of those had their birthday removed (none in Breeze)') + n(p.roles, 'household roles corrected') +
    n(p.unmapped, { membership: 'left unchanged (no membership chosen for their status)', birthdate: 'left unchanged (Breeze\'s birthday isn\'t a date)', child: 'left unchanged' }[kind]) +
    n(p.missing, 'no longer in Planning Center') + p.problems.map(function (x) { return '<br>' + esc(x); }).join('') + '</div>';
  if (p.running) upTimers[kind] = setTimeout(function () { showUpdate(kind, id); }, 2000);
}
async function saveMs(b, andUpdate) {
  if (!msData) return;
  const rows = msData.options.map(function (o, i) { return { breezeValue: o.value, pcoValue: document.querySelector('.ms-v[data-i="' + i + '"]').value }; });
  if (andUpdate && !confirm('Set the Planning Center membership of everyone linked from Breeze to match these choices? People with no Breeze status will have their membership cleared.')) return;
  setBtn(b, true, 'Saving…');
  try {
    await api('/api/people/membership', { method: 'PUT', body: rows });
    if (andUpdate) { await api('/api/people/update/membership', { method: 'POST' }); showUpdate('membership', 'ms-msg'); } else toast('Saved');
  } catch (e) { toast(e.message); }
  setBtn(b, false);
}
document.getElementById('ms-update').addEventListener('click', function () { saveMs(this, true); });
document.getElementById('ms-save').addEventListener('click', function () { saveMs(this, false); });

// Birthdays
var bdData;
async function loadBirthdays() {
  const el = document.getElementById('bd-list');
  showUpdate('birthdate', 'bd-msg');
  let v;
  try { v = await api('/api/people/birthdays'); } catch (e) { el.innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>'; return; }
  bdData = v;
  el.innerHTML = '<p><b>' + v.count + ' of ' + v.total + '</b> people have a birthday in Breeze.</p>' +
    v.examples.map(function (x) { return '<div>' + esc(x.name) + ': ' + esc(x.birthday.replace(/^(\d+)-0?(\d+)-0?(\d+)$/, '$2/$3/$1')) + '</div>'; }).join('');
}
document.getElementById('bd-update').addEventListener('click', async function () {
  if (!bdData) return;
  if (!confirm('Set ' + bdData.count + ' birthdays from Breeze, and remove the Planning Center birthday of the other ' + (bdData.total - bdData.count) + ' people, who have none in Breeze?')) return;
  setBtn(this, true, 'Starting…');
  try { await api('/api/people/update/birthdate', { method: 'POST' }); showUpdate('birthdate', 'bd-msg'); } catch (e) { toast(e.message); }
  setBtn(this, false);
});

// Adults and children
var grData;
async function loadGroups() {
  showUpdate('child', 'gr-msg');
  try { grData = await api('/api/people/groups'); } catch (e) { grData = null; document.getElementById('gr-list').innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>'; return; }
  drawGroups();
}
function pick(cls, opts, sel, label) {
  return '<select class="' + cls + '" aria-label="' + label + '">' + opts.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (o[0] === sel ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select>';
}
function drawGroups() {
  const c = grData.counts, kinds = [['adult', 'Adult'], ['other', 'Other adult'], ['child', 'Child']];
  document.getElementById('gr-list').innerHTML = grData.rules.map(function (r, i) {
    const f = grData.fields.find(function (x) { return x.id === r.field; }) || { values: [] };
    return '<div class="gr-row" data-i="' + i + '"><span>If</span>' + pick('gr-f', grData.fields.map(function (x) { return [x.id, x.name]; }), r.field, 'Breeze field') + '<span>is</span>' +
      '<input type="text" class="gr-v" aria-label="Value" list="gr-o' + i + '" value="' + esc(r.value) + '" placeholder="(anything filled in)"><datalist id="gr-o' + i + '">' +
      f.values.map(function (v) { return '<option value="' + esc(v) + '">'; }).join('') + '</datalist><span>→</span>' + pick('gr-g', kinds, r.group, 'Adult or child') +
      '<button class="btn btn-secondary btn-sm" data-grdel="' + i + '" aria-label="Remove rule">Remove</button></div>';
  }).join('') + '<div class="gr-row"><span>Everyone else</span>' + pick('gr-else', kinds.concat([['leave', 'Leave unchanged']]), grData.otherwise, 'Everyone else') +
    '<button class="btn btn-secondary btn-sm" data-gradd="1">Add rule</button></div>' +
    '<p class="muted">' + (grData.saved ? 'Saved rules' : 'Suggested rules (not saved yet)') + ': ' + groupCounts(c) + (c.leave ? ', ' + c.leave + ' left unchanged' : '') + '.</p>';
}
function groupCounts(c) { return c.adult + ' adults, ' + c.other + ' other adults, ' + c.child + ' children'; }
function readGroups() {
  grData.rules = Array.from(document.querySelectorAll('.gr-row[data-i]')).map(function (r) {
    return { field: r.querySelector('.gr-f').value, value: r.querySelector('.gr-v').value.trim(), group: r.querySelector('.gr-g').value };
  });
  grData.otherwise = document.querySelector('.gr-else').value;
}
document.getElementById('gr-list').addEventListener('click', function (ev) {
  const b = ev.target.closest('button'); if (!b) return;
  readGroups();
  if (b.dataset.gradd) grData.rules.push({ field: grData.fields[0].id, value: '', group: 'child' }); else grData.rules.splice(Number(b.dataset.grdel), 1);
  drawGroups();
});
document.getElementById('gr-list').addEventListener('change', function (ev) {
  if (ev.target.classList.contains('gr-f')) { readGroups(); drawGroups(); } // offer the new field's values
});
async function saveGr(b, andUpdate) {
  if (!grData) return;
  readGroups();
  setBtn(b, true, 'Saving…');
  try {
    await api('/api/people/groups', { method: 'PUT', body: { rules: grData.rules, otherwise: grData.otherwise } });
    await loadGroups();
    const c = grData.counts;
    if (andUpdate && confirm('Update Planning Center: ' + groupCounts(c) + '?')) {
      await api('/api/people/update/child', { method: 'POST' });
      showUpdate('child', 'gr-msg');
    }
  } catch (e) { toast(e.message); }
  setBtn(b, false);
}
document.getElementById('gr-update').addEventListener('click', function () { saveGr(this, true); });
document.getElementById('gr-save').addEventListener('click', function () { saveGr(this, false); });

// Duplicate households
var dhData;
async function showMerge() {
  clearTimeout(upTimers.merge);
  let p;
  try { p = (await api('/api/people/households/merge')).progress; } catch (e) { upTimers.merge = setTimeout(showMerge, 5000); return; }
  if (!p) return;
  document.getElementById('dh-msg').innerHTML = '<div class="alert ' + (p.error || p.problems.length ? 'alert-warn' : 'alert-info') + '">' +
    (p.running ? 'Merging… ' : p.error ? 'Stopped: ' + esc(p.error) + '. ' : 'Finished. ') + p.merged + ' of ' + p.total + ' merged' +
    (p.extras.length && !p.running ? '<details><summary>' + p.extras.length + ' extra profiles left over</summary>These people have two profiles in Planning Center. Open the extra one and merge it into the other, keeping the other.' +
      p.extras.map(function (x) { return '<br><a target="_blank" rel="noopener" href="https://people.planningcenteronline.com/people/AC' + encodeURIComponent(x.id) + '">' + esc(x.name) + '</a>'; }).join('') + '</details>' : '') + p.problems.map(function (x) { return '<br>' + esc(x); }).join('') + '</div>';
  if (p.running) { upTimers.merge = setTimeout(showMerge, 2000); dhData = dhData || true; } else if (dhData) findDup(); // show what's left
}
async function findDup() {
  const b = document.getElementById('dh-find'), el = document.getElementById('dh-list');
  setBtn(b, true, 'Looking…');
  try { dhData = await api('/api/people/households/duplicates'); drawDup(); } catch (e) { el.innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>'; }
  setBtn(b, false);
}
function drawDup() {
  const who = function (h) { return '<b>' + esc(h.name || 'Unnamed household') + '</b>: ' + h.members.map(function (m) { return esc(m.name || 'Someone'); }).join(', '); };
  const rows = function (kind) {
    return dhData[kind].map(function (p, i) {
      return '<div class="item"><div class="what">Keep ' + who(p.keep) + '<small>Merge in ' + who(p.dup) + '</small></div><div class="acts">' +
        '<button class="btn btn-primary btn-sm" data-dhmerge="' + i + '" data-kind="' + kind + '" data-default="Merge">Merge</button>' +
        '<button class="btn btn-secondary btn-sm" data-dhboth="' + i + '" data-kind="' + kind + '" data-default="Keep both">Keep both</button></div></div>';
    }).join('');
  };
  const e = dhData.exact.length, m = dhData.possible.length;
  document.getElementById('dh-list').innerHTML = !e && !m ? '<div class="empty">No duplicate households found.</div>' :
    (e ? '<details open><summary><b>' + e + ' exact</b> (same household, same people)</summary>' + rows('exact') + '</details>' : '') +
    (m ? '<details open><summary><b>' + m + ' to check</b> (some people in common; could be right, like a child with two homes)</summary>' + rows('possible') + '</details>' : '');
  document.getElementById('dh-all').hidden = !e;
}
async function mergeDup(b, pairs) {
  setBtn(b, true, 'Starting…');
  try {
    await api('/api/people/households/merge', { method: 'POST', body: { pairs: pairs.map(function (p) { return { keep: p.keep.id, dup: p.dup.id }; }) } });
    showMerge();
  } catch (e) { toast(e.message); }
  setBtn(b, false);
}
document.getElementById('dh-find').addEventListener('click', findDup);
document.getElementById('dh-all').addEventListener('click', function () {
  if (confirm('Merge ' + dhData.exact.length + ' duplicate household' + (dhData.exact.length === 1 ? '' : 's') + '? Each duplicate is deleted from Planning Center.')) mergeDup(this, dhData.exact);
});
document.getElementById('dh-list').addEventListener('click', async function (ev) {
  const b = ev.target.closest('button'); if (!b) return;
  const p = dhData[b.dataset.kind][Number(b.dataset.dhmerge || b.dataset.dhboth)];
  if (b.dataset.dhmerge) { if (confirm('Merge these two households? The duplicate is deleted from Planning Center.')) mergeDup(b, [p]); return; }
  try { await api('/api/people/households/distinct', { method: 'POST', body: { keep: p.keep.id, dup: p.dup.id } }); findDup(); } catch (e) { toast(e.message); }
});

// Photos
var phTimer; // var for the same reason as upTimers
async function loadPhotos() {
  clearTimeout(phTimer);
  let v;
  const msg = document.getElementById('ph-msg'), sel = document.getElementById('ph-one');
  try { v = await api('/api/people/photos'); } catch (e) { msg.innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>'; return; }
  const p = v.progress, was = sel.value;
  if (document.activeElement !== sel)
    sel.innerHTML = v.people.map(function (x) { return '<option value="' + esc(x.breezeId) + '"' + (x.breezeId === was ? ' selected' : '') + '>' + esc(x.name) + '</option>'; }).join('');
  let html = '<b>' + v.copied + ' of ' + v.withPhoto + '</b> Breeze photos copied' + (v.on ? ' · new and changed photos copy automatically' : '');
  if (p && p.running) html += '<br>Copying… ' + p.done + ' of ' + p.total;
  else if (p && p.error) html += '<br>Stopped: ' + esc(p.error);
  if (v.failed.length) html += '<details><summary>' + v.failed.length + ' couldn\'t be copied</summary>' + v.failed.map(function (f) { return esc(f.name) + ': ' + esc(f.error); }).join('<br>') + '</details>';
  msg.innerHTML = '<div class="alert ' + (v.failed.length || (p && p.error) ? 'alert-warn' : 'alert-info') + '">' + html + '</div>';
  if (p && p.running) phTimer = setTimeout(loadPhotos, 2000);
}
async function copyPhotos(b, body) {
  setBtn(b, true, 'Starting…');
  try { await api('/api/people/photos/copy', { method: 'POST', body: body }); } catch (e) { toast(e.message); }
  setBtn(b, false); loadPhotos();
}
document.getElementById('ph-copy1').addEventListener('click', function () {
  const id = document.getElementById('ph-one').value;
  if (id) copyPhotos(this, { one: id }); else toast('Nobody linked has a photo in Breeze yet');
});
document.getElementById('ph-all').addEventListener('click', function () {
  if (confirm('Copy every Breeze photo to Planning Center? This replaces the photos there, including ones people chose themselves.')) copyPhotos(this, { everyone: true });
});

// Field mapping
let fieldData = null;
async function loadFieldMap() {
  const el = document.getElementById('fm-list');
  try { fieldData = await api('/api/people/fields'); } catch (e) { el.innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>'; return; }
  document.getElementById('fm-msg').innerHTML = fieldData.errors.map(function (e) { return '<div class="alert alert-warn">' + esc(e) + '</div>'; }).join('');
  el.innerHTML = fieldData.fields.map(function (f, i) {
    return '<div class="map-row"><div><b>' + (f.type === 'birthdate' ? 'Birthday</b> <small class="muted">called “' + esc(f.breezeName) + '” in Breeze' : esc(f.breezeName) + '</b> <small class="muted">' + esc(f.type)) + '</small></div><div></div>' +
      '<select class="fm-t" data-i="' + i + '">' + fieldData.targets.map(function (t) {
        return '<option value="' + esc(t.value) + '"' + (t.value === f.target ? ' selected' : '') + '>' + esc(t.label) + '</option>';
      }).join('') + '</select></div>';
  }).join('');
  const sel = document.getElementById('vm-field');
  sel.innerHTML = fieldData.fields.filter(function (f) { return f.options.length && f.target !== 'membership'; })
    .map(function (f) { return '<option value="' + esc(f.breezeFieldId) + '">' + esc(f.breezeName) + '</option>'; }).join('');
  loadValues();
  try { document.getElementById('vm-skip').value = (await api('/api/people/skip-statuses')).join(', '); } catch (e) { /* leave blank */ }
}
document.getElementById('fm-save').addEventListener('click', async function () {
  if (!fieldData) return;
  const b = this; setBtn(b, true, 'Saving…');
  const rows = fieldData.fields.map(function (f, i) {
    return { breezeFieldId: f.breezeFieldId, breezeName: f.breezeName, target: document.querySelector('.fm-t[data-i="' + i + '"]').value };
  });
  try { await api('/api/people/fields', { method: 'PUT', body: rows }); toast('Saved. Changes reach Planning Center on the next sync — a big change waits for your OK.'); }
  catch (e) { toast(e.message); }
  setBtn(b, false); loadFieldMap();
});

let valueData = null;
async function loadValues() {
  const id = document.getElementById('vm-field').value;
  const el = document.getElementById('vm-list');
  if (!id) { el.innerHTML = '<div class="empty">No pick-list fields.</div>'; return; }
  try { valueData = await api('/api/people/values/' + encodeURIComponent(id)); } catch (e) { el.innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>'; return; }
  const dl = '<datalist id="vm-choices">' + valueData.choices.map(function (c) { return '<option value="' + esc(c) + '">'; }).join('') + '</datalist>';
  el.innerHTML = dl + valueData.options.map(function (o, i) {
    return '<div class="loc-row"><span>' + esc(o) + '</span><input type="text" list="vm-choices" class="vm-v" data-i="' + i + '" value="' + esc(valueData.map[o] || '') + '" placeholder="(leave unchanged)"><span></span></div>';
  }).join('');
}
document.getElementById('vm-field').addEventListener('change', loadValues);
document.getElementById('vm-save').addEventListener('click', async function () {
  const b = this; setBtn(b, true, 'Saving…');
  try {
    const id = document.getElementById('vm-field').value;
    if (id && valueData) {
      const rows = valueData.options.map(function (o, i) { return { breezeValue: o, pcoValue: document.querySelector('.vm-v[data-i="' + i + '"]').value }; });
      await api('/api/people/values/' + encodeURIComponent(id), { method: 'PUT', body: rows });
    }
    const skip = document.getElementById('vm-skip').value.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
    await api('/api/people/skip-statuses', { method: 'PUT', body: skip });
    toast('Saved');
  } catch (e) { toast(e.message); }
  setBtn(b, false);
});
