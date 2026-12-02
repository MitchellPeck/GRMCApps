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
async function loadSettings() {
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
    breezeSubdomain: document.getElementById('s-sub').value.trim() || undefined,
    breezeApiKey: document.getElementById('s-bkey').value,
    pcoAppId: document.getElementById('s-pid').value,
    pcoSecret: document.getElementById('s-psec').value,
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
}
document.querySelectorAll('.tab').forEach(function (t) { t.addEventListener('click', function () { switchTab(t.dataset.tab); }); });
loadStatus();
