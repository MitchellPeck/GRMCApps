// ── HTTP helpers ────────────────────────────────────────────────────────────
// Always resolves to an object with a boolean `ok`. Without this, a 500 (or a
// proxy's HTML error page) came back as a payload with no `ok` field at all,
// and any caller testing `res.ok === false` read the failure as success — which
// is how a delete that never happened could still close its dialog and report
// nothing. A failed request is now indistinguishable from `{ok:false}`.
//
// A network failure (offline, server down) resolves the same way, with a
// plain-language error, so no caller is left with a spinner that never clears.
var OFFLINE_ERROR = 'Couldn’t reach the server. Check your internet connection and try again.';
async function api(path, { method = 'GET', body } = {}) {
  var res;
  try {
    res = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) { return { ok: false, offline: true, error: OFFLINE_ERROR }; }
  return normalizeApiResult(res);
}
async function normalizeApiResult(res){
  var data = null;
  try { data = await res.json(); } catch(e){ data = null; }
  // Someone else is editing this meeting: show it read-only from now on.
  if (data && data.locked && typeof lockedBy === 'function') lockedBy({ name: data.holder || '' });
  if(data && typeof data.ok === 'boolean') return data;
  if(res.ok) return data && typeof data === 'object' ? data : { ok: true };
  // No message of the server's own (a crash, a proxy's error page): say so
  // plainly and keep the status for whoever looks at the console.
  if (data && (data.error || data.message)) return { ok: false, error: String(data.error || data.message) };
  console.warn('Request failed', res.status, res.statusText);
  return { ok: false, error: 'Something went wrong on the server. Please try again in a moment.' };
}

async function apiForm(path, formData) {
  var res;
  try { res = await fetch(path, { method: 'POST', body: formData }); }
  catch (e) { return { ok: false, offline: true, error: OFFLINE_ERROR }; }
  return normalizeApiResult(res);
}
function esc(s){ return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function v(id){ var el=document.getElementById(id); return el ? el.value.trim() : ''; }
function setBtn(id, loading, label){
  var b = document.getElementById(id); if(!b) return;
  if(loading){ b.disabled=true; b.innerHTML='<span class="spin"></span> '+(label||'Working...'); }
  else { b.disabled=false; b.textContent=b.getAttribute('data-default')||label||'Submit'; }
}
function msg(id, kind, text){
  var el=document.getElementById(id); if(!el) return;
  if(kind==='err') text=plainError(text);
  el.innerHTML = text ? '<div class="alert alert-'+kind+'">'+esc(text)+'</div>' : '';
}
// Errors from the services behind the app (the transcriber, the AI) arrive in
// their own technical words. Say what happened and what to do instead; the
// original goes to the console for whoever looks after the app.
function plainError(text){
  text=String(text==null ? '' : text);
  var plain=null;
  if(/whisper|transcription service|docker/i.test(text))
    plain='The service that types up recordings isn’t responding right now. The recording is safe. Ask whoever set up this app to check it, then try again.';
  else if(/x-api-key|invalid api key|authentication_error|401/i.test(text))
    plain='The AI’s key isn’t working. Ask whoever set up this app to check it under Settings › Technical setup.';
  else if(/did not respond within/i.test(text))
    plain='The AI took too long to answer. Nothing is lost; try again in a few minutes.';
  else if(/could not reach claude|fetch failed|overloaded|rate.?limit|ECONN|ETIMEDOUT|socket hang up|\b5\d\d\b/i.test(text))
    plain='The AI service is busy or couldn’t be reached. Nothing is lost; try again in a few minutes.';
  else if(/^Claude returned|reply was cut off/i.test(text))
    plain='The AI’s answer came back garbled. Nothing is lost; please try again.';
  if(plain===null) return text;
  if(typeof console!=='undefined' && console.warn) console.warn('Service error:', text);
  return plain;
}
function fmtDate(s){ if(!s) return ''; try { return new Date(s).toLocaleString(); } catch(e){ return s; } }

// ── Modal ───────────────────────────────────────────────────────────────────
// One shared dialog for every edit flow. Fields are declared as data; onSave
// receives the collected values plus a done(errorOrNull) callback so it can
// keep the modal open and show a server error.
var modalEsc = null;
// The word that unlocks any destructive modal action. Compared case-insensitively.
var DANGER_WORD = 'DELETE';

var modalReturnFocus=null; // where focus goes back to when the dialog closes
function closeModal(){
  var root=document.getElementById('modal-root');
  var wasOpen=!!(root && root.innerHTML);
  if(root) root.innerHTML='';
  if(modalEsc){ document.removeEventListener('keydown', modalEsc); modalEsc=null; }
  if(wasOpen && modalReturnFocus && document.contains(modalReturnFocus)){ try { modalReturnFocus.focus(); } catch(e){} }
  modalReturnFocus=null;
}

function modalFieldHtml(f){
  var id='mf-'+f.id;
  if(f.type==='checkbox'){
    return '<div class="field modal-check"><input type="checkbox" id="'+id+'"'+(f.value?' checked':'')+'>'
      +'<label for="'+id+'" style="margin:0">'+esc(f.label)+'</label></div>';
  }
  var input;
  if(f.type==='textarea'){
    input='<textarea id="'+id+'" placeholder="'+esc(f.placeholder||'')+'">'+esc(f.value||'')+'</textarea>';
  } else if(f.type==='select'){
    input='<select id="'+id+'">'+(f.options||[]).map(function(o){
      return '<option value="'+esc(o.value)+'"'+(String(o.value)===String(f.value)?' selected':'')+'>'+esc(o.label)+'</option>';
    }).join('')+'</select>';
  } else {
    input='<input type="text" id="'+id+'" value="'+esc(f.value||'')+'" placeholder="'+esc(f.placeholder||'')+'">';
  }
  return '<div class="field"><label for="'+id+'">'+esc(f.label)+'</label>'+input+'</div>';
}

function openModal(opts){
  var returnTo=document.activeElement;
  closeModal();
  modalReturnFocus=returnTo;
  var root=document.getElementById('modal-root');
  if(!root) return;
  var fields=opts.fields||[];
  var h='<div class="modal-backdrop" id="modal-backdrop"><div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">'
    +'<h3 id="modal-title">'+esc(opts.title)+'</h3>'
    +'<div id="modal-msg"></div>'
    +fields.map(modalFieldHtml).join('');
  if(opts.danger){
    h+='<div class="modal-danger"><div class="hint">'+esc(opts.danger.hint)+'</div>'
      +'<div class="field"><label for="mf-danger-confirm">Type <strong>'+DANGER_WORD+'</strong> to confirm</label>'
      +'<input type="text" id="mf-danger-confirm" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="'+DANGER_WORD+'"></div>'
      +'<button class="btn btn-danger" id="modal-danger-btn" data-default="'+esc(opts.danger.label)+'" disabled>'+esc(opts.danger.label)+'</button></div>';
  }
  // A dialog with nothing to save (a pure delete) offers only Cancel beside its
  // danger button; a Save there did nothing but get stuck on "Saving...".
  h+='<div class="modal-actions">'
    +'<button class="btn btn-secondary" id="modal-cancel">Cancel</button>'
    +(opts.onSave ? '<button class="btn btn-primary" id="modal-save" data-default="'+esc(opts.saveLabel||'Save')+'">'+esc(opts.saveLabel||'Save')+'</button>' : '')
    +'</div></div></div>';
  root.innerHTML=h;

  function values(){
    var out={};
    fields.forEach(function(f){
      var el=document.getElementById('mf-'+f.id);
      if(!el) return;
      out[f.id] = f.type==='checkbox' ? el.checked : el.value;
    });
    return out;
  }
  function done(err){
    if(err){
      setBtn('modal-save', false); setBtn('modal-danger-btn', false);
      // A failed action must never leave the danger gate open: re-apply the
      // typed-confirmation check after the reset.
      dangerGate();
      msg('modal-msg','err',err);
      return;
    }
    closeModal();
  }
  function save(){
    var vals=values();
    var missing=fields.filter(function(f){ return f.required && !String(vals[f.id]||'').trim(); })[0];
    if(missing){ msg('modal-msg','err',missing.label+' is required.'); return; }
    msg('modal-msg','',''); setBtn('modal-save', true, 'Saving...');
    opts.onSave(vals, done);
  }

  // The danger gate. This deliberately does NOT ask the user to retype the
  // record's name: titles come out of AI agenda extraction carrying em dashes,
  // curly quotes and double spaces, and a character-exact match made those
  // records impossible to delete at all. One fixed, plain-ASCII word is
  // typeable no matter what the record is called. `dangerGate` is re-run from
  // `done()` too, so a failed action can never leave the gate open.
  var confirmEl=null, dangerBtn=null;
  function dangerReady(){
    return !!(opts.danger && confirmEl && confirmEl.value.trim().toUpperCase()===DANGER_WORD);
  }
  function dangerGate(){
    if(dangerBtn) dangerBtn.disabled = !dangerReady();
  }
  function runDanger(){
    if(!dangerReady()) return;
    msg('modal-msg','','');
    setBtn('modal-danger-btn', true, 'Deleting...');
    opts.danger.onConfirm(done);
  }

  var saveBtn=document.getElementById('modal-save');
  if(saveBtn) saveBtn.addEventListener('click', save);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-backdrop').addEventListener('click', function(e){
    if(e.target && e.target.id==='modal-backdrop') closeModal();
  });
  modalEsc=function(e){
    if(e.key==='Escape'){ closeModal(); return; }
    // Tab stays inside the dialog.
    if(e.key==='Tab'){
      var f=Array.prototype.filter.call(root.querySelectorAll('button, input, textarea, select'), function(x){ return !x.disabled; });
      if(!f.length) return;
      var first=f[0], last=f[f.length-1];
      if(e.shiftKey && document.activeElement===first){ e.preventDefault(); last.focus(); }
      else if(!e.shiftKey && document.activeElement===last){ e.preventDefault(); first.focus(); }
      return;
    }
    if(e.key!=='Enter' || !e.target || e.target.tagName==='TEXTAREA') return;
    // Enter inside the confirmation box means "do the dangerous thing", never
    // "save". Routing it to save() silently saved the meeting and closed the
    // dialog, which read as "delete does not work".
    if(e.target===confirmEl){ e.preventDefault(); runDanger(); return; }
    if(opts.onSave) save();
  };
  document.addEventListener('keydown', modalEsc);

  if(opts.danger){
    confirmEl=document.getElementById('mf-danger-confirm');
    dangerBtn=document.getElementById('modal-danger-btn');
    confirmEl.addEventListener('input', dangerGate);
    dangerBtn.addEventListener('click', runDanger);
  }

  var first=fields[0];
  if(first){ var fe=document.getElementById('mf-'+first.id); if(fe) fe.focus(); }
  else if(confirmEl) confirmEl.focus();
}

// Minimal, safe Markdown → HTML (headings, bullets, bold, paragraphs).
// A report line may end with a time-range marker (see ranges.ts):
// "<!--t:m12:742.0-1450.5-->". It becomes a play button and the time range.
// "12:40", or "1:02:05" past the hour, as ranges.ts formats them.
function fmtSpanTime(s){
  var t=Math.max(0, Math.floor(s)), h=Math.floor(t/3600), m=Math.floor((t%3600)/60), r=t%60;
  var ss=(r<10?'0':'')+r;
  return h ? h+':'+(m<10?'0':'')+m+':'+ss : m+':'+ss;
}
var RANGE_MARKER=/\s*<!--t:([mi])(\d+):(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)-->\s*$/;
function rangeParts(ln){
  var m=ln.match(RANGE_MARKER);
  if(!m) return { text: ln, before: '', after: '' };
  var start=Number(m[3]), end=Number(m[4]), span=fmtSpanTime(start)+'–'+fmtSpanTime(end);
  return {
    text: ln.slice(0, m.index),
    before: '<button type="button" class="sec-play" data-src="'+m[1]+'" data-rec="'+m[2]+'" data-start="'+m[3]+'" data-end="'+m[4]+'" title="Play '+span+'">&#9654;</button> ',
    after: ' <span class="sec-time">'+span+'</span>'
  };
}
function renderMarkdown(md){
  var lines = String(md||'').split(/\r?\n/), out=[], inList=false;
  function closeList(){ if(inList){ out.push('</ul>'); inList=false; } }
  function inline(t){
    return esc(t).replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>')
                 .replace(/`(.+?)`/g,'<code>$1</code>');
  }
  for(var i=0;i<lines.length;i++){
    var rp=rangeParts(lines[i]), ln=rp.text;
    var h=ln.match(/^(#{1,4})\s+(.*)$/);
    if(h){ closeList(); out.push('<h'+h[1].length+'>'+rp.before+inline(h[2])+rp.after+'</h'+h[1].length+'>'); continue; }
    var b=ln.match(/^\s*[-*]\s+(.*)$/);
    if(b){
      if(!inList){ out.push('<ul>'); inList=true; }
      var box=b[1].match(/^\[ \]\s+(.*)$/);
      out.push(box ? '<li class="todo">'+rp.before+'&#9744; '+inline(box[1])+rp.after+'</li>' : '<li>'+rp.before+inline(b[1])+rp.after+'</li>');
      continue;
    }
    if(ln.trim()===''){ closeList(); continue; }
    closeList(); out.push('<p>'+inline(ln)+'</p>');
  }
  closeList();
  return out.join('');
}

// ── Edit lock ───────────────────────────────────────────────────────────────
// One editor per meeting. The page takes the lock when it opens a meeting,
// keeps it alive every 30 seconds, and lets go when you leave. Anyone else sees
// the meeting read-only; their own heartbeat takes the lock once it lapses.
var LOCK_HEARTBEAT_MS=30000, lockTimer=null;
var lockMeetingId=null;   // the meeting whose lock this page holds or wants
// This tab, so two tabs of the same person don't release each other's lock.
var TAB_ID=Math.random().toString(36).slice(2, 12)+Date.now().toString(36);
var lockActivity=false;   // typed something since the last heartbeat
document.addEventListener('input', function(e){
  if(e.target && e.target.closest && e.target.closest('#detail-body')) lockActivity=true;
}, true);
// A recording running on this page keeps the lock, however long nobody types.
function pageRecording(){
  return !!((meetingRec && meetingRec.meetingId===lockMeetingId) || activeRec);
}
// Someone else has the meeting. Redraw read-only, but keep whatever was typed
// and not yet saved on screen so it can be copied.
function lockedBy(holder){
  if(!state.meeting) return;
  var was=readOnly();
  state.lock={ held:false, holder: holder||{} };
  if(was) return;
  // A line being edited goes into the minutes (unsaved) so it stays on screen.
  if(commitOpenLine) commitOpenLine();
  var drafts=captureDrafts();
  state.lockDrafts=Object.keys(drafts).length>0;
  var mid=state.meeting.id;
  renderDetail(); restoreDrafts(drafts);
  // Drop anything shown that the server never accepted, keeping the drafts.
  api('/api/meetings/'+mid).then(function(det){
    if(!det.ok || !det.meeting || !state.meeting || state.meeting.id!==mid) return;
    var d=captureDrafts();
    loadMeetingState(det); state.lock={ held:false, holder: holder||{} };
    renderDetail(); restoreDrafts(d);
  });
}
// Text typed into fields that differs from what was last loaded.
function captureDrafts(){
  var out={};
  document.querySelectorAll('#detail-body textarea[id], #detail-body input[type="text"][id], #detail-body input:not([type])[id]').forEach(function(el){
    if(el.value!==el.defaultValue) out[el.id]=el.value;
  });
  return out;
}
function restoreDrafts(d){
  Object.keys(d).forEach(function(id){ var el=document.getElementById(id); if(el) el.value=d[id]; });
}
function lockHeartbeat(){
  var mid=lockMeetingId!=null ? lockMeetingId : (state.meeting && state.meeting.id);
  if(mid==null) return;
  var body={ active: lockActivity, recording: pageRecording(), tab: TAB_ID };
  lockActivity=false;
  api('/api/meetings/'+mid+'/lock', { method:'POST', body: body }).then(function(res){
    if(!res.ok || !state.meeting || state.meeting.id!==mid) return;
    var wasReadOnly=readOnly();
    if(!res.held){ if(!wasReadOnly) lockedBy(res.holder); return; }
    state.lock={ held: true, holder: res.holder };
    if(wasReadOnly){ state.lockNotice='You can edit now.'; refreshMeeting(mid); }
  });
}
function startLockHeartbeat(){
  stopLockHeartbeat();
  lockMeetingId=state.meeting ? state.meeting.id : null;
  lockHeartbeat();
  lockTimer=setInterval(lockHeartbeat, LOCK_HEARTBEAT_MS);
}
function stopLockHeartbeat(){ if(lockTimer){ clearInterval(lockTimer); lockTimer=null; } }
function releaseMeetingLock(){
  if(lockMeetingId==null || !state.lock || !state.lock.held) return;
  try { fetch('/api/meetings/'+lockMeetingId+'/lock?tab='+TAB_ID, { method:'DELETE', keepalive:true }); } catch(e){}
  state.lock=null; lockMeetingId=null;
}
window.addEventListener('pagehide', function(){
  if(reportDirty) saveReportNow(true);
  if(!pageRecording()) releaseMeetingLock();
});
// Read-only chips and toggles swallow the click before their own handlers.
document.addEventListener('click', function(e){
  if(!readOnly()) return;
  var chip=e.target && e.target.closest ? e.target.closest('#detail-body .chip') : null;
  if(chip){ e.preventDefault(); e.stopPropagation(); }
}, true);
function readOnly(){ return !!(state.lock && !state.lock.held); }

// While someone else edits: a banner, and every control disabled except
// listening, printing and links.
function applyReadOnly(){
  var body=document.getElementById('detail-body'); if(!body) return;
  var old=document.getElementById('lock-banner'); if(old) old.remove();
  if(state.lockNotice && !readOnly()){
    var ok=document.createElement('div'); ok.className='alert alert-ok'; ok.id='lock-notice';
    ok.textContent=state.lockNotice; state.lockNotice='';
    body.insertBefore(ok, body.firstChild);
  }
  body.classList.toggle('readonly', readOnly());
  if(!readOnly()) return;
  var h=state.lock.holder||{}, who=h.name||h.email||'Someone else';
  var b=document.createElement('div'); b.className='alert alert-warn'; b.id='lock-banner';
  b.textContent='Being edited by '+who+', who has this meeting open. Until they close it you can read, listen and print, but not change anything. It unlocks by itself, and this page updates when it does.'
    +(state.lockDrafts ? ' What you were typing is still on screen: copy anything you haven’t saved.' : '');
  body.insertBefore(b, body.firstChild);
  body.querySelectorAll('input, textarea, select, button').forEach(function(el){
    if(el.matches('.sec-play, .spk-play, #btn-report-print, #mtg-nav-select, .rec-topic, [id^="mp-"]')) return;
    // A recording running on this page can always be stopped and saved.
    if(activeRec && activeRec.btn===el) return;
    if(meetingRec && el.id==='btn-meeting-rec') return;
    el.readOnly=true;
    if(el.tagName!=='TEXTAREA' && !(el.tagName==='INPUT' && /^(text|)$/.test(el.type))) el.disabled=true;
  });
}

// ── App state ───────────────────────────────────────────────────────────────
var state = { people: [], peopleById: {}, meeting: null, attendeeIds: [], items: [] };

// ── Tabs / views ────────────────────────────────────────────────────────────
function switchTab(id){
  document.querySelectorAll('.tab').forEach(function(t){ t.classList.remove('active'); });
  document.querySelectorAll('.panel').forEach(function(p){ p.classList.remove('active'); });
  var t=document.querySelector('[data-tab="'+id+'"]'); if(t) t.classList.add('active');
  var p=document.getElementById('p-'+id); if(p) p.classList.add('active');
  if(id==='meetings') loadMeetings();
  if(id==='people') loadPeople();
  if(id==='settings') loadSettings();
}
document.querySelectorAll('.tab').forEach(function(t){
  t.addEventListener('click', function(){ switchTab(t.getAttribute('data-tab')); });
});
// `tab` picks which list tab to land on (a link to the People library from
// inside a meeting); anything else, like the back button's click event, means
// the meetings list.
function showList(tab){
  tab = typeof tab==='string' ? tab : 'meetings';
  if(!reportDirty && !reportSaving){ leaveMeeting(tab); return; }
  flushReportSave().then(function(ok){
    if(ok || confirm("Your last change to the minutes hasn't saved. Leave anyway?")) leaveMeeting(tab);
  });
}
function leaveMeeting(tab){
  stopRecording();
  stopPolling();
  // Summarize the item left open, so nothing is lost on the way out; let go of
  // the lock after, or that request would take it straight back.
  var leaving=Promise.resolve();
  if(state.openItemId && state.items){
    var open=state.items.filter(function(x){return x.id===state.openItemId;})[0];
    if(open) leaving=summarizeIfNeeded(open);
  }
  // A whole-meeting recording carries on from the list: keep its lock alive.
  if(!pageRecording()){
    stopLockHeartbeat();
    leaving.then(releaseMeetingLock, releaseMeetingLock);
  }
  document.getElementById('view-detail').style.display='none';
  document.getElementById('view-list').style.display='block';
  switchTab(tab||'meetings');
}
function showDetail(){
  document.getElementById('view-list').style.display='none';
  document.getElementById('view-detail').style.display='block';
}
document.getElementById('btn-back').addEventListener('click', showList);

// ── Identity ────────────────────────────────────────────────────────────────
// The technical setup (API key, voice recognition) is a hub administrator's:
// the server refuses anyone else, so for them it is shown but can't be changed.
var isHubAdmin=false, voiceCheckRunning=false;
function applyAdminSetup(){
  var note=document.getElementById('admin-only-note'); if(note) note.hidden=isHubAdmin;
  ['s-anthropic','btn-save-settings','s-voice-mode'].forEach(function(id){
    var el=document.getElementById(id); if(el) el.disabled=!isHubAdmin;
  });
  var check=document.getElementById('btn-voice-check'); if(check) check.disabled=!isHubAdmin || voiceCheckRunning;
  document.querySelectorAll('[data-voice-level]').forEach(function(b){ b.disabled=!isHubAdmin; });
}
function loadMe(){
  api('/api/me').then(function(m){
    document.getElementById('me-label').textContent = m.name || m.email || '';
    isHubAdmin=!!m.isAdmin;
    applyAdminSetup();
  }).catch(function(){});
}

// ── Meetings list ───────────────────────────────────────────────────────────
function loadMeetings(){
  var el=document.getElementById('meetings-list');
  api('/api/meetings').then(function(res){
    if(!res.ok || !Array.isArray(res.meetings)){
      el.innerHTML='<div class="alert alert-err">Couldn’t load the meetings. '+esc(res.error||'')+' <button class="btn-sm" id="btn-meetings-retry">Try again</button></div>';
      var rb=document.getElementById('btn-meetings-retry'); if(rb) rb.addEventListener('click', loadMeetings);
      return;
    }
    if(!res.meetings.length){ el.innerHTML='<div class="empty">No meetings yet. Press “+ New meeting” to make the first one.</div>'; return; }
    state.meetingList=res.meetings;
    var q=(document.getElementById('m-search')||{}).value||'';
    q=q.trim().toLowerCase();
    var shown=res.meetings.filter(function(m){
      return !q || [m.title, m.meeting_date, m.location].join(' ').toLowerCase().indexOf(q)>=0;
    });
    if(!shown.length){ el.innerHTML='<div class="empty">No meetings match “'+esc(q)+'”.</div>'; return; }
    el.innerHTML = shown.map(function(m){
      var status=meetingStage(m);
      status='<span class="badge '+status[0]+'">'+esc(status[1])+'</span>';
      var meta=[m.meeting_date, m.location].filter(Boolean).map(esc).join(' &middot; ');
      return '<div class="mcard" data-id="'+m.id+'" role="button" tabindex="0" aria-label="Open '+esc(m.title)+'">'
        +'<div class="mhead"><div><div class="mtitle">'+esc(m.title)+'</div>'
        +(meta?'<div class="mmeta">'+meta+'</div>':'')+'</div>'+status+'</div>'
        +'<div class="mstats"><span>'+m.item_count+' topic'+(m.item_count===1?'':'s')+'</span>'
        +'<span>'+m.attendee_count+' present</span>'
        +(m.report_generated_at?'<span>minutes written</span>':'')+'</div></div>';
    }).join('');
    el.querySelectorAll('.mcard').forEach(function(c){
      c.addEventListener('click', function(){ openMeeting(Number(c.getAttribute('data-id'))); });
      c.addEventListener('keydown', function(e){ if(e.key==='Enter' || e.key===' '){ e.preventDefault(); openMeeting(Number(c.getAttribute('data-id'))); } });
    });
  });
}
// Where a meeting on the list stands, from what's in it (not a status someone
// has to remember to set): [badge class, label].
function meetingStage(m){
  var rs=m.recording_status||'idle';
  if(m.report_generated_at || m.report) return ['b-approved','Minutes written'];
  if(rs==='recording') return ['b-rejected','Recording'];
  if(rs==='queued' || rs==='processing') return ['b-pending','Being typed up'];
  if(rs==='error') return ['b-rejected','Recording problem'];
  if(rs==='done') return ['b-changes_requested','Recorded · minutes not written'];
  if(m.item_count) return ['b-pending','Agenda ready'];
  return ['b-pending','Not started'];
}

// The new-meeting form stays tucked away until asked for, so the list of
// meetings is the first thing on the page.
function showNewMeeting(show){
  document.getElementById('new-meeting-card').hidden=!show;
  document.getElementById('btn-show-new').hidden=!!show;
  if(show) document.getElementById('m-title').focus();
}
document.getElementById('btn-show-new').addEventListener('click', function(){ showNewMeeting(true); });
document.getElementById('btn-cancel-new').addEventListener('click', function(){ msg('new-msg','',''); showNewMeeting(false); });
document.getElementById('m-search').addEventListener('input', loadMeetings);
document.getElementById('btn-new-meeting').addEventListener('click', function(){
  if(!v('m-title')){ msg('new-msg','err','A title is required.'); return; }
  setBtn('btn-new-meeting', true, 'Creating...');
  api('/api/meetings', { method:'POST', body:{
    title:v('m-title'), meetingDate:v('m-date'), location:v('m-loc'), description:v('m-desc')
  }}).then(function(res){
    setBtn('btn-new-meeting', false);
    if(!res.ok){ msg('new-msg','err',res.error); return; }
    ['m-title','m-date','m-loc','m-desc'].forEach(function(id){ document.getElementById(id).value=''; });
    msg('new-msg','','');
    showNewMeeting(false);
    openMeeting(res.id);
  }).catch(function(e){ setBtn('btn-new-meeting', false); msg('new-msg','err',e.message); });
});

// ── People library ──────────────────────────────────────────────────────────
function loadPeople(){
  var el=document.getElementById('people-list');
  return api('/api/people?all=1').then(function(res){
    if(!res.ok){ el.innerHTML='<div class="alert alert-err">'+esc(res.error)+'</div>'; return; }
    if(!res.people.length){ el.innerHTML='<div class="empty">No people yet.</div>'; return; }
    el.innerHTML = res.people.map(function(p){
      var sub=[p.title, p.email].filter(Boolean).map(esc).join(' &middot; ');
      return '<div class="person-row'+(p.active?'':' off')+'">'
        +'<div><div class="person-name">'+esc(p.name)+'</div>'
        +(sub?'<div class="person-sub">'+sub+'</div>':'')+'</div>'
        +'<div class="person-actions">'
        +'<span class="person-voice'+(p.learn_voice?'':' off')+'">'+(!p.learn_voice ? 'Voice not learned'
            : p.voice_meetings ? 'Voice learned from '+p.voice_meetings+' meeting'+(p.voice_meetings===1?'':'s') : 'Voice not learned yet')+'</span>'
        +'<button class="btn-sm" data-voice="'+p.id+'" data-learn="'+(!p.learn_voice)+'">'+(p.learn_voice?'Forget voice':'Learn voice')+'</button>'
        +'<button class="btn-sm" data-edit="'+p.id+'">Edit</button>'
        +'<button class="btn-sm" data-toggle="'+p.id+'" data-active="'+(!p.active)+'">'+(p.active?'Hide from attendance':'Show in attendance')+'</button>'
        +'</div></div>';
    }).join('');
    el.querySelectorAll('[data-toggle]').forEach(function(b){
      b.addEventListener('click', function(){
        api('/api/people/'+b.getAttribute('data-toggle')+'/active',
          { method:'POST', body:{ active: b.getAttribute('data-active')==='true' } }).then(loadPeople);
      });
    });
    el.querySelectorAll('[data-voice]').forEach(function(b){
      b.addEventListener('click', function(){
        var learn=b.getAttribute('data-learn')==='true';
        var who=(res.people.filter(function(x){ return String(x.id)===b.getAttribute('data-voice'); })[0]||{}).name||'this person';
        if(!learn && !confirm('Forget '+who+'\u2019s voice? What was learned is deleted, and their voice isn\u2019t learned again until you choose \u201cLearn voice\u201d.')) return;
        api('/api/people/'+b.getAttribute('data-voice')+'/voice', { method:'POST', body:{ learn: learn } }).then(loadPeople);
      });
    });
    el.querySelectorAll('[data-edit]').forEach(function(b){
      b.addEventListener('click', function(){ editPerson(Number(b.getAttribute('data-edit')), res.people); });
    });
  }).catch(function(e){ el.innerHTML='<div class="alert alert-err">'+esc(e.message)+'</div>'; });
}

function editPerson(id, people){
  var p = people.filter(function(x){ return x.id===id; })[0]; if(!p) return;
  openModal({
    title: 'Edit person',
    fields: [
      { id:'name', label:'Name', type:'text', value:p.name, required:true },
      { id:'title', label:'Role / title', type:'text', value:p.title||'', placeholder:'e.g. Treasurer' },
      { id:'email', label:'Email', type:'text', value:p.email||'', placeholder:'name@grmc.org' },
      { id:'active', label:'Show in every meeting’s attendance list', type:'checkbox', value:!!p.active }
    ],
    onSave: function(v, done){
      api('/api/people/'+id, { method:'PUT', body:{
        name:v.name, title:v.title, email:v.email, active:v.active
      }}).then(function(res){
        if(!res.ok){ done(res.error||'Could not save.'); return; }
        done(null);
        loadPeople();
      }).catch(function(e){ done(e.message); });
    }
  });
}

document.getElementById('btn-add-person').addEventListener('click', function(){
  if(!v('pr-name')){ msg('person-msg','err','A name is required.'); return; }
  setBtn('btn-add-person', true, 'Adding...');
  api('/api/people', { method:'POST', body:{ name:v('pr-name'), title:v('pr-title'), email:v('pr-email') } })
    .then(function(res){
      setBtn('btn-add-person', false);
      if(!res.ok){ msg('person-msg','err',res.error); return; }
      ['pr-name','pr-title','pr-email'].forEach(function(id){ document.getElementById(id).value=''; });
      msg('person-msg','ok','Added.');
      loadPeople();
    }).catch(function(e){ setBtn('btn-add-person', false); msg('person-msg','err',e.message); });
});

// ── Settings ────────────────────────────────────────────────────────────────
function loadSettings(){
  api('/api/settings').then(function(res){
    if(!res.ok) return;
    document.getElementById('s-anthropic-hint').innerHTML = res.hasAnthropicKey
      ? 'Saved (' + esc(res.anthropicKeyHint) + '). Enter a new key to replace it.'
      : 'Used to read agendas, summarize topics and write the minutes.';
    renderVoiceSettings(res);
    // Never overwrite text the user is part-way through editing.
    ['s-report-instructions','s-report-example'].forEach(function(id, i){
      var el=document.getElementById(id);
      if(el && document.activeElement!==el) el.value = (i ? res.reportExample : res.reportInstructions) || '';
    });
  });
}
// Voice recognition: the mode, the match level, and the check against past
// meetings that learns voices from them and measures how well matching works.
var voiceCheckTimer=null;
function renderVoiceSettings(res){
  var mode=document.getElementById('s-voice-mode');
  if(mode && document.activeElement!==mode) mode.value=res.voiceMode||'suggest';
  var el=document.getElementById('voice-check'); if(!el) return;
  var c=res.voiceCheck||{status:'idle'};
  var lvl=Math.round((res.voiceThreshold||0)*100);
  var html='<div class="hint">Voices learned for '+(res.voicePeople||0)+' '+(res.voicePeople===1?'person':'people')
    +'. A voice is matched at '+lvl+'% similarity or more.</div>';
  if(c.status==='running'){
    var p=c.progress;
    html+='<div class="voice-check-run"><span class="spin" style="border-color:var(--rule);border-top-color:var(--navy)"></span> Checking past meetings'
      +(p&&p.total ? ' ('+p.done+' of '+p.total+')' : '')+'&hellip; It waits for any recording being processed.</div>';
  } else if(c.status==='error'){
    html+='<div class="alert alert-err">'+esc(c.error||'The check failed.')+'</div>';
  } else if(c.status==='done'){
    html+=voiceCheckHtml(c, res.voiceThreshold);
  }
  el.innerHTML=html;
  var run=document.getElementById('btn-voice-check');
  voiceCheckRunning=c.status==='running';
  if(run){ run.disabled=voiceCheckRunning; run.textContent=c.status==='done' ? 'Check again' : 'Check against past meetings'; }
  el.querySelectorAll('[data-voice-level]').forEach(function(b){
    b.addEventListener('click', function(){
      api('/api/settings', { method:'POST', body:{ voiceThreshold:Number(b.getAttribute('data-voice-level')) } }).then(function(r){
        if(!r.ok){ msg('voice-msg','err',r.error); return; }
        msg('voice-msg','ok','Match level saved.');
        loadSettings();
      });
    });
  });
  applyAdminSetup();
  clearTimeout(voiceCheckTimer);
  if(c.status==='running') voiceCheckTimer=setTimeout(loadSettings, 3000);
}
function voiceCheckHtml(c, current){
  if(!c.voices){
    return '<div class="hint">No named voices to learn from yet. Voices are learned from meetings recorded with the whole-meeting recorder once their minutes are generated, and from names you choose.</div>'
      +voiceSkippedHtml(c);
  }
  var rows=c.rows||[];
  var html='<div class="hint">Learned '+c.voices+' voice'+(c.voices===1?'':'s')+' of '+c.people+' '+(c.people===1?'person':'people')+' from '+c.meetings+' meeting'+(c.meetings===1?'':'s')
    +'. Each meeting was matched against the voices learned from the others, as if it were the newest. Each voice was also tried as a newcomer whose voice was never learned, to see whether it would be given someone else&rsquo;s name:</div>'
    +'<table class="voice-check-table"><thead><tr><th>Match level</th><th>Right</th><th>Wrong</th><th>Left for you</th><th>Newcomers misnamed</th><th></th></tr></thead><tbody>'
    +rows.map(function(r){
      var on=Math.abs(r.threshold-current)<1e-6, rec=c.recommended!=null && Math.abs(r.threshold-c.recommended)<1e-6;
      return '<tr'+(on?' class="on"':'')+'><td>'+Math.round(r.threshold*100)+'%'+(rec?' <span class="chip ok-chip">recommended</span>':'')+'</td>'
        +'<td>'+r.correct+'</td><td'+(r.wrong?' class="bad"':'')+'>'+r.wrong+'</td><td>'+r.missed+'</td>'
        +'<td'+(r.newcomerWrong?' class="bad"':'')+'>'+(r.newcomers ? r.newcomerWrong+' of '+r.newcomers : '&ndash;')+'</td>'
        +'<td>'+(on?'<span class="voice-time">in use</span>':'<button class="btn-sm" data-voice-level="'+r.threshold+'">Use</button>')+'</td></tr>';
    }).join('')+'</tbody></table>';
  html+= c.recommended!=null
    ? '<div class="hint">At the recommended level, almost every name given was right and newcomers were rarely mistaken for someone. If that holds up, you can switch to naming automatically.</div>'
    : '<div class="hint">No level was reliable enough on these meetings yet, so keep it on suggestions. It gets better as more meetings are named.</div>';
  return html+voiceSkippedHtml(c);
}
function voiceSkippedHtml(c){
  var s=c.skipped||[];
  return s.length ? '<details class="voice-skipped"><summary>'+s.length+' meeting'+(s.length===1?'':'s')+' skipped</summary><ul>'
    +s.map(function(x){ return '<li>'+esc(x)+'</li>'; }).join('')+'</ul></details>' : '';
}
document.getElementById('s-voice-mode').addEventListener('change', function(e){
  api('/api/settings', { method:'POST', body:{ voiceMode:e.target.value } }).then(function(r){
    if(!r.ok){ msg('voice-msg','err',r.error); return; }
    msg('voice-msg','ok', e.target.value==='off' ? 'Voice recognition is off.' : e.target.value==='auto'
      ? 'Saved. Recognised voices will be named automatically in meetings processed from now on.'
      : 'Saved. Recognised voices will be suggested on the meeting page.');
  }).catch(function(err){ msg('voice-msg','err',err.message); });
});
document.getElementById('btn-voice-check').addEventListener('click', function(){
  api('/api/voices/check', { method:'POST' }).then(function(r){
    if(!r.ok){ msg('voice-msg','err',r.error); return; }
    loadSettings();
  }).catch(function(err){ msg('voice-msg','err',err.message); });
});
document.getElementById('btn-save-style').addEventListener('click', function(){
  setBtn('btn-save-style', true, 'Saving...');
  api('/api/settings', { method:'POST', body:{
    reportInstructions: document.getElementById('s-report-instructions').value,
    reportExample: document.getElementById('s-report-example').value,
  } }).then(function(res){
    setBtn('btn-save-style', false);
    if(!res.ok){ msg('style-msg','err',res.error); return; }
    msg('style-msg','ok','Saved. The next minutes written will follow it.');
  }).catch(function(e){ setBtn('btn-save-style', false); msg('style-msg','err',e.message); });
});
document.getElementById('btn-save-settings').addEventListener('click', function(){
  setBtn('btn-save-settings', true, 'Saving...');
  api('/api/settings', { method:'POST', body:{ anthropicKey:v('s-anthropic') } })
    .then(function(res){
      setBtn('btn-save-settings', false);
      if(!res.ok){ msg('settings-msg','err',res.error); return; }
      document.getElementById('s-anthropic').value='';
      msg('settings-msg','ok','Saved.');
      loadSettings();
      checkSetup();
    }).catch(function(e){ setBtn('btn-save-settings', false); msg('settings-msg','err',e.message); });
});

// ══════════════════════════════════════════════════════════════════════════
//  MEETING DETAIL
// ══════════════════════════════════════════════════════════════════════════
function personName(id){ var p=state.peopleById[id]; return p ? p.name : '#'+id; }

function openMeeting(id){
  stopRecording();
  stopPolling();
  showDetail();
  document.getElementById('detail-body').innerHTML='<div class="empty">Loading&hellip;</div>';
  Promise.all([ api('/api/people?all=1&meetingId='+id), api('/api/meetings/'+id) ]).then(function(r){
    var peopleRes=r[0], det=r[1];
    if(!det.ok || !det.meeting){ document.getElementById('detail-body').innerHTML='<div class="alert alert-err">'+esc(det.error||'Could not load the meeting.')+'</div>'; return; }
    if(!state.meeting || state.meeting.id!==det.meeting.id){ state.lastFix=null; state.section=null; state.topicFocus=null; state.skipRecording=false; }
    state.people = (peopleRes.ok?peopleRes.people:[]);
    state.peopleById = {}; state.people.forEach(function(p){ state.peopleById[p.id]=p; });
    state.lockDrafts = false;
    adoptMeeting(det.meeting);
    state.attendeeIds = det.attendeeIds;
    state.items = det.items;
    state.meetingRecordings = det.meetingRecordings || [];
    state.meetingSpeakerStats = det.meetingSpeakerStats || [];
    state.voiceMatches = det.voiceMatches || [];
    state.guests = det.guests || [];
    state.report = det.report || null;
    state.lock = det.lock || null;
    if(state.chatFor!==det.meeting.id){ state.chat=[]; state.chatFor=det.meeting.id; state.chatDraft=''; }
    renderDetail();
    loadChat();
    startLockHeartbeat();
    if(anyPendingWork()) startPolling();
  });
}

// Reload the open meeting's data and redraw it, without openMeeting's reset:
// a recording in progress keeps going.
function refreshMeeting(mid){
  api('/api/meetings/'+mid).then(function(det){
    if(!det.ok || !det.meeting || !state.meeting || state.meeting.id!==mid) return;
    var drafts=captureDrafts();
    loadMeetingState(det);
    renderDetail(); restoreDrafts(drafts);
    // Work the change set off (summaries, a report, processing) shows landing.
    if(typeof anyPendingWork==='function' && anyPendingWork()) startPolling();
  });
}
function loadMeetingState(det){
  adoptMeeting(det.meeting); state.attendeeIds=det.attendeeIds; state.items=det.items;
  state.meetingRecordings=det.meetingRecordings||[]; state.meetingSpeakerStats=det.meetingSpeakerStats||[];
  state.voiceMatches=det.voiceMatches||[];
  state.guests=det.guests||[]; state.report=det.report||null;
}

function renderDetail(){
  var m=state.meeting;
  var meta=[m.meeting_date, m.location].filter(Boolean).map(esc).join(' &middot; ');
  var h='';
  // Details: every field, edited in place, and where the meeting stands.
  h+='<section data-sec="details" hidden>'
    +'<div class="card" id="details-card"></div>'
    +'<div class="stats" id="details-stats"></div>'
    +'</section>';

  // People: a roll call, then guests.
  h+='<section data-sec="people" hidden>'
    +'<div class="card"><div class="roll-head"><span class="ct" style="margin:0">Who is here?</span>'
    +'<span id="roll-count" class="roll-count"></span><span style="flex:1"></span>'
    +'<button class="btn-sm" id="btn-roll-all">Everyone present</button> '
    +'<button class="btn-sm" id="btn-roll-clear">Clear</button></div>'
    +'<div id="roll-msg"></div>'
    +'<div class="roll-list" id="attendee-list"></div>'
    +'<div class="hint" style="margin-top:8px">Tap a name to mark them present or absent. Only people marked here can be chosen as presenters or named as speakers.</div>'
    +'<div class="sublbl" style="margin-top:14px">Someone missing from the list?</div>'
    +'<div id="roll-add-msg"></div>'
    +'<div class="guest-add"><input type="text" id="ra-name" placeholder="Their full name" aria-label="Name of a regular member to add">'
    +'<input type="text" id="ra-title" placeholder="Role, e.g. Treasurer (optional)" aria-label="Their role">'
    +'<button class="btn-sm" id="btn-roll-add" data-default="Add and mark present">Add and mark present</button></div>'
    +'<div class="hint">For regular members: they’re added to the People list for every meeting. For one-time visitors, use Guests below.</div></div>'
    +'<div class="card"><div class="ct">Guests</div>'
    +'<div class="hint" style="margin-bottom:6px">Visitors for this meeting only. Guests count as present and can be chosen as presenters or named as speakers.</div>'
    +'<div class="roll-list" id="guest-list"></div>'
    +'<div id="guest-msg"></div>'
    +'<div class="guest-add"><input type="text" id="g-name" placeholder="Guest name">'
    +'<input type="text" id="g-title" placeholder="Role (optional)">'
    +'<button class="btn-sm" id="btn-add-guest" data-default="Add guest">Add guest</button></div>'
    +'</div></section>';

  // Meeting recording
  h+='<section data-sec="recording" hidden>'
    +'<div class="card"><div class="ct">Record the meeting</div>'
    +'<div id="mrec-msg"></div>'
    +'<div class="btn-row rec-main"><button class="btn btn-primary rec-big" id="btn-meeting-rec" data-default="● Start recording">● Start recording</button>'
    +'<span class="rec-status" id="mrec-status"></span></div>'
    +'<ol class="how-to"><li>Press <b>Start recording</b> once, when the meeting begins.</li>'
    +'<li>As each topic comes up, tap it, so the recording is filed under the right topic.</li>'
    +'<li>Press <b>Stop recording</b> when the meeting ends. It’s then typed up for you automatically.</li></ol>'
    +'<div id="rec-topics"></div>'
    +'<div id="mrec-extra"></div></div>'
    +'<div class="card"><div class="ct">Past recordings</div><div id="rec-history"></div></div></section>';

  // Meeting-wide speaker naming (populated once transcripts with meeting-wide
  // speaker labels exist; empty until then)
  h+='<section data-sec="speakers" hidden>';
  h+='<div id="meeting-speakers"></div>';
  // Fix a misheard name or word everywhere at once.
  h+='<div class="card"><div class="ct">Correct a name or word</div>'
    +'<div class="hint">If the recording misheard a name or word, correct it here once. It’s changed everywhere: what was said, the summaries, action items, voice names, guests and the minutes.</div>'
    +'<div class="fix-row" id="fix-panel">'
    +'<input type="text" id="fix-from" placeholder="Wrong spelling (e.g. John)" aria-label="Wrong spelling">'
    +'<input type="text" id="fix-to" placeholder="Right spelling (e.g. Jon)" aria-label="Right spelling">'
    +'<select id="fix-scope" aria-label="Where to correct it"><option value="">Whole meeting</option>'
    +state.items.map(function(it, i){ return '<option value="'+it.id+'">'+(i+1)+'. '+esc(it.title)+'</option>'; }).join('')
    +'</select>'
    +'<button class="btn btn-secondary btn-sm" id="btn-fix-preview">1. Show where it appears</button>'
    +'<button class="btn btn-primary btn-sm" id="btn-fix-apply" disabled>2. Change all</button>'
    +'</div><div id="fix-msg"></div><div id="fix-result">'+(state.lastFix ? fixResultHtml(state.lastFix) : '')+'</div></div>';

  h+='</section>';


  // Agenda upload
  h+='<section data-sec="agenda" hidden>';
  h+='<div class="card" id="agenda-upload-card"><div class="ct">Agenda</div>'
    +'<div id="agenda-msg"></div>'
    +(m.agenda_file_name?'<div class="hint" style="margin-bottom:8px">The current topics came from: '+esc(m.agenda_file_name)+'</div>':'')
    +'<div class="hint" style="margin-bottom:10px">Choose the agenda file (a PDF, a photo of it, or a text file) and its topics are read for you. Or press “+ Add topic” below to type them in.</div>'
    +'<div class="field"><label for="agenda-file">Agenda file</label>'
    +'<input type="file" id="agenda-file" accept="application/pdf,image/png,image/jpeg,image/webp,image/gif,text/plain,.txt,.md"></div>'
    +'<div class="btn-row"><button class="btn btn-primary" id="btn-upload-agenda" data-default="Read the topics from this file">Read the topics from this file</button></div>'
    +(state.items && state.items.length ? '<div class="hint" style="margin-top:6px">This replaces the current topics.</div>' : '')+'</div>';

  // Agenda items (the run-the-meeting flow)
  h+='<div class="agenda-bar"><b id="agenda-count"></b><span style="flex:1"></span>'
    +'<button class="btn-sm" id="btn-agenda-replace">Upload a new agenda…</button> '
    +'<button class="btn-sm" id="btn-add-item" data-default="+ Add topic">+ Add topic</button></div>';
  h+='<div id="items-wrap"></div>';
  h+='</section>';

  // Report
  h+='<section data-sec="minutes" hidden><div class="minutes-layout"><div class="minutes-main">'
    +'<div class="section-title">Minutes</div>'
    +'<div id="report-msg"></div>'
    +'<div id="report-stale"></div>'
    +'<div class="btn-row"><button class="btn btn-gold" id="btn-report" data-default="Write the minutes">Write the minutes</button>'
    +' <button class="btn btn-secondary" id="btn-report-cancel" hidden>Cancel</button>'
    +'<span id="report-actions" style="display:none">'
    // A plain link in a new tab: the server sends it through Google consent
    // if needed, then on to the new Doc, with no popup blocker involved.
    +'<a class="btn btn-secondary" id="btn-report-gdoc" href="/api/meetings/'+m.id+'/google-doc" target="_blank" rel="noopener">Open in Google Docs</a> '
    +'<button class="btn btn-primary" id="btn-report-print" title="To save a PDF, choose “Save as PDF” as the printer">Print or save as PDF</button> '
    +'<button class="btn btn-secondary" id="btn-report-undo" title="Take back the last saved change to the minutes">Undo last edit</button>'
    +' <span class="hint" id="report-pages"></span>'
    +' <span class="hint report-save" id="report-save"></span>'
    +'</span></div>'
    +'<div class="hint" id="report-hint">If the recording is still being typed up, the minutes are written as soon as it’s done. You can close this page meanwhile.</div>'
    +'<div id="report-box" style="margin-top:14px">'+reportEditorHtml()+'</div>'
    // The chat (plan 5) sits beside the minutes; hidden while it has nothing.
    +'</div><aside id="chat-panel" class="chat-panel" hidden></aside></div></section>';

  // The meeting's name stays above every section.
  var head='<div class="mtg-head"><h2 id="d-title-txt">'+esc(m.title)+'</h2>'
    +'<div class="dmeta" id="d-meta-txt">'+meta+'</div></div>'
    +'<div id="next-step" class="next-step" role="status"></div>';
  h='<div class="mtg-shell"><nav class="mtg-nav" id="mtg-nav"></nav>'
    +'<select id="mtg-nav-select" class="mtg-nav-select" aria-label="Section"></select>'
    +'<div class="mtg-main">'+head+h+'</div></div>';
  document.getElementById('detail-body').innerHTML=h;

  renderAttendeeChips();
  renderGuests();
  renderItems();
  renderMeetingRecUi();
  renderMeetingSpeakerPanel();

  renderDetailsCard();
  document.getElementById('btn-roll-all').addEventListener('click', function(){
    var ids=state.people.filter(function(p){ return p.active; }).map(function(p){ return p.id; });
    state.attendeeIds.forEach(function(id){ if(ids.indexOf(id)<0) ids.push(id); });
    setAttendance(ids);
  });
  document.getElementById('btn-roll-clear').addEventListener('click', function(){ setAttendance([]); });
  document.getElementById('btn-upload-agenda').addEventListener('click', uploadAgenda);
  document.getElementById('btn-add-item').addEventListener('click', addItemManually);
  document.getElementById('btn-agenda-replace').addEventListener('click', function(){
    state.showAgendaUpload=!state.showAgendaUpload; applyTopicFocus();
  });
  document.getElementById('btn-meeting-rec').addEventListener('click', toggleMeetingRecording);
  document.getElementById('btn-report').addEventListener('click', generateReport);
  document.getElementById('btn-fix-preview').addEventListener('click', function(){ runFix(true); });
  document.getElementById('btn-fix-apply').addEventListener('click', function(){ runFix(false); });
  ['fix-from','fix-to','fix-scope'].forEach(function(id){
    var el=document.getElementById(id);
    el.addEventListener('input', syncFixApply); el.addEventListener('change', syncFixApply);
  });
  syncFixApply();
  document.getElementById('btn-report-cancel').addEventListener('click', cancelReport);
  document.getElementById('btn-report-print').addEventListener('click', function(){ window.print(); });
  document.getElementById('btn-report-undo').addEventListener('click', undoLastEdit);
  document.getElementById('btn-add-guest').addEventListener('click', addGuest);
  document.getElementById('btn-roll-add').addEventListener('click', addRollPerson);
  ['ra-name','ra-title'].forEach(function(id){
    document.getElementById(id).addEventListener('keydown', function(e){ if(e.key==='Enter') addRollPerson(); });
  });
  document.getElementById('g-name').addEventListener('keydown', function(e){ if(e.key==='Enter') addGuest(); });
  document.getElementById('g-title').addEventListener('keydown', function(e){ if(e.key==='Enter') addGuest(); });
  renderChatPanel();
  document.getElementById('mtg-nav-select').addEventListener('change', function(){
    var v=this.value; if(v.indexOf('topic:')===0) showSection('agenda', Number(v.slice(6))); else showSection(v);
  });
  renderReportState();
  showSection(state.section || defaultSection(), state.topicFocus);
}

// ── The Minutes editor ──────────────────────────────────────────────────────
// The report is edited a line at a time. Each line shows rendered, with its ▶;
// clicking it opens that line's Markdown (its time-range marker kept aside) in
// a box, and leaving the box puts the text back — several lines if several were
// typed, none if it was emptied — and saves shortly after.

function reportLines(md){
  return String(md||'').split(/\r?\n/).filter(function(l){ return l.trim(); }).map(function(l){
    var m=l.match(RANGE_MARKER);
    return m ? { text: l.slice(0, m.index), marker: m[0].trim() } : { text: l, marker: '' };
  });
}
function joinReportLines(lines){
  return lines.map(function(l, i){
    var line=l.text+(l.marker ? ' '+l.marker : '');
    return (i>0 && /^#/.test(l.text) ? '\n' : '')+line;
  }).join('\n');
}
function replaceLine(lines, index, newText){
  var pieces=String(newText||'').split(/\r?\n/).map(function(x){ return x.replace(/\s+$/,''); })
    .filter(function(x){ return x.trim(); });
  var out=lines.slice(0, index);
  pieces.forEach(function(text, i){ out.push({ text: text, marker: i===0 ? lines[index].marker : '' }); });
  return out.concat(lines.slice(index+1));
}
function estimatePagesJS(md){
  var words=String(md||'').replace(/<!--t:[^>]*-->/g,'').split(/\s+/).filter(Boolean).length;
  return words ? Math.max(0.5, Math.round(words/400*2)/2) : 0;
}
function reportEditable(){
  return !!(state.meeting && state.meeting.report) && !readOnly() && !state.chatSending
    && !(state.report && state.report.status==='pending');
}
function reportEditorHtml(){
  var m=state.meeting;
  if(!m || !m.report) return '';
  // How to edit goes above the minutes, where it's seen before a long read.
  return '<div class="alert alert-info report-edit-hint" id="report-edit-hint">Click any line to change it. Changes save as you go.</div>'
    +'<div class="report report-editor" id="report-editor">'
    +reportLines(m.report).map(function(l, i){
      return '<div class="rblock" tabindex="0" data-line="'+i+'">'+renderMarkdown(l.text+(l.marker?' '+l.marker:''))+'</div>';
    }).join('')+'</div>';
}
function renderReportEditor(){
  var box=document.getElementById('report-box'); if(box) box.innerHTML=reportEditorHtml();
  var pg=document.getElementById('report-pages');
  if(pg && state.meeting && state.meeting.report){
    var n=estimatePagesJS(state.meeting.report); pg.textContent='≈ '+n+' page'+(n===1?'':'s');
  }
}
// The line the next mousedown landed on: clicking another line while one is
// open redraws the editor on blur, before that click arrives, so open it here.
var pendingLine=null, commitOpenLine=null;
document.addEventListener('mousedown', function(e){
  var block=e.target && e.target.closest ? e.target.closest('#report-editor .rblock') : null;
  pendingLine = block && !e.target.closest('.sec-play, textarea') ? Number(block.getAttribute('data-line')) : null;
}, true);
document.addEventListener('click', function(e){
  var block=e.target && e.target.closest ? e.target.closest('#report-editor .rblock') : null;
  if(!block || e.target.closest('.sec-play, textarea')) return;
  openLine(Number(block.getAttribute('data-line')));
});
document.addEventListener('keydown', function(e){
  if(e.key!=='Enter') return;
  var block=e.target && e.target.classList && e.target.classList.contains('rblock') ? e.target : null;
  if(!block) return;
  e.preventDefault();
  openLine(Number(block.getAttribute('data-line')));
});
function openLine(i){
  if(!reportEditable()) return;
  var block=document.querySelector('#report-editor .rblock[data-line="'+i+'"]'); if(!block) return;
  var lines=reportLines(state.meeting.report), line=lines[i]; if(!line) return;
  var ta=document.createElement('textarea');
  ta.className='rblock-edit'; ta.id='rblock-edit'; ta.value=line.text; ta.rows=Math.max(1, Math.ceil(line.text.length/80));
  block.innerHTML=''; block.appendChild(ta); ta.focus();
  var done=false;
  // Put the text back into the minutes. Returns how many lines it became.
  function commit(){
    if(done) return 1; done=true; commitOpenLine=null;
    if(ta.value===line.text) return 1;
    var next=replaceLine(reportLines(state.meeting.report), i, ta.value);
    var grew=next.length-lines.length+1;
    state.meeting.report=joinReportLines(next);
    scheduleReportSave();
    return grew;
  }
  commitOpenLine=commit;
  ta.addEventListener('keydown', function(ev){
    if(ev.key==='Escape'){ done=true; commitOpenLine=null; pendingLine=null; renderReportEditor(); }
  });
  ta.addEventListener('blur', function(){
    if(done) return;
    var grew=commit(), target=pendingLine; pendingLine=null;
    renderReportEditor();
    if(target!==null && target!==i) openLine(target>i ? target+grew-1 : target);
  });
}

// Saving: the page knows when the minutes have changes the server doesn't have
// yet (reportDirty). Until they are saved they are kept: server data arriving
// meanwhile doesn't replace them, and leaving, exporting or regenerating saves
// them first. Saves run one at a time, in order.
var reportSaveTimer=null, REPORT_SAVE_MS=800, reportDirty=false, reportSaving=null;
function reportSaveStatus(text, kind){
  var el=document.getElementById('report-save'); if(!el) return;
  el.textContent=text; el.className='hint report-save'+(kind?' '+kind:'');
}
function scheduleReportSave(){
  reportDirty=true;
  reportSaveStatus('Saving…');
  if(reportSaveTimer) clearTimeout(reportSaveTimer);
  reportSaveTimer=setTimeout(saveReportNow, REPORT_SAVE_MS);
}
// Resolves true when the minutes on screen are saved.
function saveReportNow(keepalive){
  if(reportSaveTimer){ clearTimeout(reportSaveTimer); reportSaveTimer=null; }
  if(!state.meeting || !reportDirty) return reportSaving || Promise.resolve(true);
  var mid=state.meeting.id;
  if(keepalive){
    try { fetch('/api/meetings/'+mid+'/report', { method:'PUT', keepalive:true,
      headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ markdown: state.meeting.report }) }); } catch(e){}
    return Promise.resolve(true);
  }
  var run=function(){
    if(!state.meeting || state.meeting.id!==mid || !reportDirty) return true;
    var md=state.meeting.report;
    return api('/api/meetings/'+mid+'/report', { method:'PUT', body:{ markdown: md } }).then(function(res){
      if(!state.meeting || state.meeting.id!==mid) return false;
      if(res.offline){ reportSaveStatus('Couldn’t save — check your connection. Your change is still here.', 'err'); return false; }
      if(!res.ok){ reportSaveStatus(res.error||'Could not save.', 'err'); return false; }
      if(state.meeting.report===md) reportDirty=false;
      if(res.changeId) state.reportUndoable=true;
      if(res.report){ state.report=res.report; renderReportState(); }
      reportSaveStatus(reportDirty ? 'Saving…' : 'Saved');
      return !reportDirty;
    }, function(){
      reportSaveStatus('Couldn’t save — check your connection. Your change is still here.', 'err');
      return false;
    });
  };
  var chain=(reportSaving||Promise.resolve()).then(run);
  reportSaving=chain;
  chain.then(function(){ if(reportSaving===chain) reportSaving=null; });
  return chain;
}
function flushReportSave(){ return saveReportNow(); }
// "Undo last edit": the most recent saved hand edit of the minutes, one step at
// a time.
function undoLastEdit(){
  if(!state.meeting || readOnly()) return;
  var mid=state.meeting.id;
  flushReportSave().then(function(){
    return api('/api/meetings/'+mid+'/report/undo', { method:'POST' });
  }).then(function(res){
    if(!state.meeting || state.meeting.id!==mid) return;
    if(!res.ok){ reportSaveStatus(res.error||'Could not undo.', 'err'); if(res.error==='Nothing to undo.') state.reportUndoable=false; renderReportState(); return; }
    state.meeting.report=res.report; reportDirty=false;
    if(res.state) state.report=res.state;
    reportSaveStatus('Undone');
    renderReportEditor(); renderReportState();
  });
}
// Server data for the open meeting, keeping minutes that aren't saved yet.
function adoptMeeting(m){
  if(reportDirty && state.meeting && m && state.meeting.id===m.id) m.report=state.meeting.report;
  state.meeting=m;
}
window.addEventListener('beforeunload', function(e){ if(reportDirty){ e.preventDefault(); e.returnValue=''; } });
// "Open in Google Docs" exports what is saved, so save first. The tab opens at
// once (no popup blocker) and goes to the Doc once the save is in.
document.addEventListener('click', function(e){
  var a=e.target && e.target.closest ? e.target.closest('#btn-report-gdoc') : null;
  if(!a || (!reportDirty && !reportSaving)) return;
  e.preventDefault();
  var href=a.getAttribute('href'), win=window.open('', '_blank');
  flushReportSave().then(function(){ if(win) win.location=href; else window.location.href=href; });
});

// ── Chat ────────────────────────────────────────────────────────────────────
// Beside the minutes: tell it what to fix or ask about the meeting. It does
// what the page does (same server actions) and shows a card for each change,
// with Undo, and a ▶ for any part of the recording it points to.
// The chat panel runs from where it starts down to the bottom of the window
// (stopping above the mini player), so the message box is always in view; it
// sticks as the page scrolls and grows into the space above.
var CHAT_GAP=16;
function fitChatPanel(){
  var el=document.getElementById('chat-panel');
  if(!el || el.hidden) return;
  if(window.innerWidth<=720){ el.style.height=''; return; }
  var top=el.getBoundingClientRect().top;
  var bottom=window.innerHeight-CHAT_GAP;
  var mpl=document.getElementById('mini-player');
  if(mpl && !mpl.hidden) bottom=Math.min(bottom, mpl.getBoundingClientRect().top-12);
  el.style.height=Math.max(260, Math.round(bottom-top))+'px';
}
var chatFitQueued=false;
function queueFitChat(){
  if(chatFitQueued) return;
  chatFitQueued=true;
  (window.requestAnimationFrame||setTimeout)(function(){ chatFitQueued=false; fitChatPanel(); });
}
window.addEventListener('scroll', queueFitChat, { passive:true });
window.addEventListener('resize', queueFitChat);

function renderChatPanel(){
  var el=document.getElementById('chat-panel'); if(!el || !state.meeting) return;
  el.hidden=false;
  el.innerHTML='<div class="chat-head"><div class="chat-title"><span class="chat-mark" aria-hidden="true">&#10022;</span>'
    +'<div><b>Ask for help with these minutes</b><div class="chat-sub">Ask a question, or ask for a change. It knows this meeting’s recording, topics and minutes.</div></div>'
    +'<button type="button" class="chat-reset" id="btn-chat-reset" title="Clear this conversation and start a new one">Start over</button></div></div>'
    +'<div class="chat-log" id="chat-log" aria-live="polite"></div>'
    +'<div class="chat-compose"><textarea id="chat-input" rows="1" placeholder="Ask or tell it what to fix…" aria-label="Message"></textarea>'
    +'<button type="button" class="chat-send" id="btn-chat-send">Send</button></div>'
    +'<div class="chat-keys">Enter to send &middot; Shift+Enter for a new line</div>';
  var input=document.getElementById('chat-input');
  input.value=state.chatDraft||'';
  growChatInput();
  input.addEventListener('input', function(){ state.chatDraft=input.value; growChatInput(); });
  input.addEventListener('keydown', function(e){
    if(e.key==='Enter' && !e.shiftKey){ e.preventDefault(); sendChat(); }
  });
  document.getElementById('btn-chat-send').addEventListener('click', sendChat);
  document.getElementById('btn-chat-reset').addEventListener('click', resetChat);
  queueFitChat();
  renderChatLog();
}
// The message box grows with what's typed, up to about six lines.
function growChatInput(){
  var input=document.getElementById('chat-input'); if(!input) return;
  input.style.height='auto';
  if(input.scrollHeight) input.style.height=Math.min(input.scrollHeight, 140)+'px';
  syncChatSend();
}
function syncChatSend(){
  var b=document.getElementById('btn-chat-send'), input=document.getElementById('chat-input');
  if(!b) return;
  b.disabled=!!state.chatSending;
  b.classList.toggle('ready', !state.chatSending && !!(input && input.value.trim()));
  b.classList.toggle('busy', !!state.chatSending);
}
// Things to try in a new chat, one naming a real topic of this meeting.
function chatSuggestions(){
  var items=(state.items||[]).filter(function(it){ return (it.summary||'').trim(); });
  var topic=items.length ? items[Math.min(1, items.length-1)].title : '';
  return ['Fix a misheard name everywhere: it’s Jon, not John',
    topic ? 'Shorten “'+topic+'” to half a page' : 'Shorten the longest topic to half a page',
    'Play where they voted on the budget',
    'What did we decide, and who seconded it?'];
}
document.addEventListener('click', function(e){
  var chip=e.target && e.target.closest ? e.target.closest('.chat-suggest') : null;
  if(!chip) return;
  var input=document.getElementById('chat-input'); if(!input) return;
  input.value=chip.getAttribute('data-text'); state.chatDraft=input.value;
  growChatInput(); input.focus();
});
// Each confirm button names what it does, not just "Confirm".
var CHAT_CONFIRM_LABELS={ remove_topic:'Yes, remove it', regenerate_report:'Yes, rewrite them', reprocess_recording:'Yes, type it up again' };
function chatCardHtml(c){
  if(c.kind==='clip'){
    var span=fmtSpanTime(c.start)+'–'+fmtSpanTime(c.end);
    return '<div class="chat-card clip"><button type="button" class="sec-play" data-src="'+esc(c.source)+'" data-rec="'+esc(c.recordingId)
      +'" data-start="'+esc(c.start)+'" data-end="'+esc(c.end)+'" title="Play '+span+'">&#9654;</button>'
      +'<span><b>'+esc(c.topic||'')+'</b> <span class="sec-time">'+span+'</span>'
      +(c.quote?'<span class="chat-quote">“'+esc(c.quote)+'”</span>':'')+'</span></div>';
  }
  if(c.kind==='confirm'){
    return '<div class="chat-card confirm'+(c.done?' done':'')+'"><span class="chat-card-ico" aria-hidden="true">!</span><span>'+esc(c.label)+'</span>'
      +(c.done ? '<span class="chat-card-state">Done</span>'
        : '<button type="button" class="btn-sm chat-confirm" data-action="'+esc(c.action)+'"'+(c.id?' data-card="'+esc(c.id)+'"':'')
          +(c.itemId!=null?' data-item="'+esc(c.itemId)+'"':'')+(c.fresh?' data-fresh="1"':'')+(c.recordingId!=null?' data-rec="'+esc(c.recordingId)+'"':'')+'>'+esc(CHAT_CONFIRM_LABELS[c.action]||'Yes, do it')+'</button>')
      +'</div>';
  }
  return '<div class="chat-card change'+(c.undone?' undone':'')+'"><span class="chat-card-ico" aria-hidden="true">&#10003;</span><span>'+esc(c.summary)+'</span>'
    +(c.undone ? '<span class="chat-card-state">Undone</span>'
      : c.changeId ? '<button type="button" class="btn-sm chat-undo" data-change="'+esc(c.changeId)+'">Undo</button>' : '')+'</div>';
}
function renderChatLog(){
  var log=document.getElementById('chat-log'); if(!log) return;
  var msgs=state.chat||[];
  log.innerHTML = msgs.length || state.chatSending ? msgs.map(function(m){
    if(m.role==='user') return '<div class="chat-msg user">'+esc(m.text).replace(/\n/g,'<br>')+'</div>';
    return '<div class="chat-msg assistant'+(m.error?' err':'')+'">'+(m.text?'<div class="chat-text">'+renderMarkdown(m.text)+'</div>':'')
      +(m.cards||[]).map(chatCardHtml).join('')+'</div>';
  }).join('')+(state.chatSending?'<div class="chat-msg assistant working" role="status"><span class="chat-dots" aria-hidden="true"><i></i><i></i><i></i></span> Working…</div>':'')
    : '<div class="chat-empty"><p>Ask about the meeting, or tell it what to fix. It can change the minutes, the topics, names and speakers, and play any part of the recording. Every change it makes can be undone.</p>'
      +'<div class="chat-suggests">'+chatSuggestions().map(function(t){
        return '<button type="button" class="chat-suggest" data-text="'+esc(t)+'">'+esc(t)+'</button>'; }).join('')+'</div></div>';
  log.scrollTop=log.scrollHeight;
  syncChatSend();
}
var CHAT_POLL_MS=2000;
function changeCardCount(msgs){
  return (msgs||[]).reduce(function(n, m){ return n+(m.cards||[]).filter(function(c){ return c.kind==='change'; }).length; }, 0);
}
function loadChat(){
  if(!state.meeting) return;
  var mid=state.meeting.id;
  api('/api/meetings/'+mid+'/chat').then(function(res){
    if(!res.ok || !state.meeting || state.meeting.id!==mid) return;
    if(!state.chatSending) state.chat=res.messages||[];
    // A message sent before the page was (re)opened is still being worked on.
    if(res.working && !state.chatSending){ state.chatSending=true; pollChat(mid, changeCardCount(state.chat)); }
    renderChatLog();
  });
}
// Until the turn finishes: then show it, and refresh the page if it changed
// anything.
function pollChat(mid, cardsBefore){
  setTimeout(function(){
    if(!state.meeting || state.meeting.id!==mid){ state.chatSending=false; return; }
    api('/api/meetings/'+mid+'/chat').then(function(res){
      if(!state.meeting || state.meeting.id!==mid){ state.chatSending=false; return; }
      if(res.ok && res.working){ pollChat(mid, cardsBefore); return; }
      state.chatSending=false;
      syncChatSend();
      if(res.ok) state.chat=res.messages||[];
      renderChatLog();
      renderReportEditor();
      if(res.ok && changeCardCount(state.chat)>cardsBefore) refreshMeeting(mid);
    }, function(){ pollChat(mid, cardsBefore); });
  }, CHAT_POLL_MS);
}
function chatFailed(text, error){
  state.chatSending=false; syncChatSend();
  state.chat.push({ role:'assistant', text:error, cards:[], error:true });
  state.chatDraft=text; var inp=document.getElementById('chat-input'); if(inp) inp.value=text;
  renderChatLog(); renderReportEditor();
}
function sendChat(){
  var input=document.getElementById('chat-input');
  var text=input ? input.value.trim() : '';
  if(!text || state.chatSending || readOnly()) return;
  var mid=state.meeting.id, before=changeCardCount(state.chat);
  state.chat=(state.chat||[]).concat([{ role:'user', text:text, cards:[] }]);
  state.chatDraft=''; input.value=''; growChatInput();
  // The chat can change the minutes on the server: save any edit first, and
  // keep the editor shut until it's done.
  if(commitOpenLine) commitOpenLine();
  state.chatSending=true; renderReportEditor();
  flushReportSave().then(function(){
    return api('/api/meetings/'+mid+'/chat', { method:'POST', body:{ message:text } });
  }).then(function(res){
    if(!state.meeting || state.meeting.id!==mid){ state.chatSending=false; return; }
    if(!res.ok){ chatFailed(text, res.error||'Something went wrong.'); return; }
    pollChat(mid, before);
  }, function(){ chatFailed(text, 'Couldn’t reach the server. Check your connection and try again.'); });
  renderChatLog();
}
function resetChat(){
  if(!state.meeting || state.chatSending) return;
  if(!confirm('Start a new conversation? The chat forgets this one; changes it made stay.')) return;
  var mid=state.meeting.id;
  api('/api/meetings/'+mid+'/chat/reset', { method:'POST' }).then(function(res){
    if(!res.ok){ msg('report-msg','err',res.error); return; }
    state.chat=[]; renderChatLog();
  });
}
// A Confirm card runs the page's own route for the action, only when pressed.
document.addEventListener('click', function(e){
  var btn=e.target && e.target.closest ? e.target.closest('.chat-confirm') : null;
  if(!btn || !state.meeting || readOnly()) return;
  var mid=state.meeting.id, action=btn.getAttribute('data-action');
  var item=btn.getAttribute('data-item'), rec=btn.getAttribute('data-rec');
  btn.disabled=true;
  var go = action==='remove_topic' ? api('/api/items/'+item, { method:'DELETE' })
    : action==='regenerate_report' ? flushReportSave().then(function(){ return api('/api/meetings/'+mid+'/report', { method:'POST', body: btn.getAttribute('data-fresh') ? { startFresh:true } : undefined }); })
    : action==='reprocess_recording' ? api('/api/meeting-recordings/'+rec+'/reprocess', { method:'POST' })
    : Promise.resolve({ ok:false, error:'Unknown action.' });
  go.then(function(res){
    if(!res.ok){ btn.disabled=false; msg('report-msg','err',res.error||'That didn’t work.'); return; }
    var cid=btn.getAttribute('data-card');
    if(cid) api('/api/meetings/'+mid+'/chat/cards/'+cid+'/done', { method:'POST' });
    (state.chat||[]).forEach(function(m){ (m.cards||[]).forEach(function(c){
      var same=function(a, b){ return (a==null?'':String(a))===(b==null?'':String(b)); };
      if(c.kind==='confirm' && c.action===action && same(c.itemId, item) && same(c.recordingId, rec)) c.done=true;
    }); });
    renderChatLog();
    refreshMeeting(mid);
  });
});
document.addEventListener('click', function(e){
  var btn=e.target && e.target.closest ? e.target.closest('.chat-undo') : null;
  if(!btn || !state.meeting || readOnly()) return;
  var mid=state.meeting.id, cid=Number(btn.getAttribute('data-change'));
  btn.disabled=true;
  api('/api/meetings/'+mid+'/changes/'+cid+'/undo', { method:'POST' }).then(function(res){
    if(!res.ok){ btn.disabled=false; msg('report-msg','err',res.error); return; }
    (state.chat||[]).forEach(function(m){ (m.cards||[]).forEach(function(c){ if(c.changeId===cid) c.undone=true; }); });
    renderChatLog();
    refreshMeeting(mid);
  });
});

// ── Sections and the side menu ──────────────────────────────────────────────
// The menu follows a meeting from start to finish, numbered, with Details
// (title, date, delete) last since it's rarely needed after the meeting is made.
var SECTIONS=[['agenda','1. Agenda'],['people','2. Attendance'],['recording','3. Record'],
              ['speakers','4. Voices'],['minutes','5. Minutes'],['details','Details']];

// Where the meeting stands, step by step, worked out from what's in it.
function meetingProgress(){
  var m=state.meeting||{}, items=state.items||[];
  var map=m.speaker_map||{};
  var unnamed=(state.meetingSpeakerStats||[]).filter(function(st){ return !(map[st.speaker]||'').trim(); }).length;
  var recorded=(state.meetingRecordings||[]).length>0 || items.some(function(it){ return recordedTranscript(it) || (it.recordings||[]).length; });
  var r=state.report||{};
  return {
    topics: items.length,
    present: (state.attendeeIds||[]).length+(state.guests||[]).length,
    recording: meetingRecordingActive(),
    processing: meetingProcessing() || items.some(isTranscribing),
    recordError: m.recording_status==='error',
    recorded: recorded,
    unnamed: unnamed,
    hasMinutes: !!m.report,
    writing: r.status==='pending',
    stale: !!m.report && r.status!=='pending' && (r.changes||[]).length>0,
    skipRecording: !!state.skipRecording
  };
}
// Which menu steps are finished, for the ticks beside them.
function stepsDone(p){
  return {
    agenda: p.topics>0,
    people: p.present>0,
    recording: p.recorded && !p.recording && !p.processing && !p.recordError,
    speakers: p.recorded && !p.processing && !p.unnamed,
    minutes: p.hasMinutes && !p.stale && !p.writing
  };
}
// The one thing to do next: a sentence, and the button that does it.
function nextStep(){
  var p=meetingProgress();
  if(p.recording) return { sec:'recording', kind:'live', text:'Recording now. As each topic comes up, tap it on the note-taking screen.', btn:'Open the note-taking screen', act:'console' };
  if(p.writing) return { sec:'minutes', kind:'wait', text:'The minutes are being written. This takes a minute or two, and you can close this page meanwhile.' };
  if(p.processing) return { sec:'recording', kind:'wait', text:'The recording is being typed up. This usually takes a few minutes. You can close this page; it carries on without you.' };
  if(p.recordError) return { sec:'recording', kind:'warn', text:'The recording couldn’t be typed up.', btn:'See what happened' };
  if(!p.topics) return { sec:'agenda', step:1, text:'Add the agenda: upload the agenda file, or type the topics in.', btn:'Add the agenda' };
  if(!p.present && !p.hasMinutes) return { sec:'people', step:2, text:'Mark who is here. Only people marked here can be named as speakers later.', btn:'Take attendance' };
  if(!p.recorded && !p.hasMinutes && !p.skipRecording) return { sec:'recording', step:3, text:'When the meeting starts, record it. You only press Record once, for the whole meeting.', btn:'● Start recording', act:'record', alt:'No recording? Write the minutes from your notes' };
  if(p.unnamed) return { sec:'speakers', step:4, text:p.unnamed+' voice'+(p.unnamed===1?'':'s')+' in the recording '+(p.unnamed===1?'needs':'need')+' a name, so the minutes say who said what.', btn:'Name the voices' };
  if(!p.hasMinutes) return { sec:'minutes', step:5, text:'Everything is ready. Write the minutes.', btn:'Write the minutes', act:'write' };
  if(p.stale) return { sec:'minutes', kind:'warn', text:'Things have changed since the minutes were written. Update them? Your own edits are kept.', btn:'Update the minutes', act:'write' };
  return { sec:'minutes', kind:'done', text:'The minutes are ready. Read them over, then print or open them in Google Docs.', btn:'Print or save as PDF', act:'print' };
}
// Whether the AI is set up (an API key saved). Without it agendas can't be
// read and minutes can't be written, so she's told before she starts, not
// after a summary fails.
function checkSetup(){
  api('/api/settings').then(function(res){
    if(!res || !res.ok) return;
    state.aiReady=!!res.hasAnthropicKey;
    var adm=document.getElementById('admin-setup'); if(adm && !state.aiReady) adm.open=true;
    var el=document.getElementById('next-step'); if(el) el._key=null;
    renderNextStep();
  });
}
function renderNextStep(){
  var el=document.getElementById('next-step'); if(!el || !state.meeting) return;
  var n=nextStep();
  var key=JSON.stringify(n)+(readOnly()?'ro':'')+(state.aiReady===false?'noai':'')+state.section;
  if(el._key===key) return;
  el._key=key;
  el.className='next-step ns-'+(n.kind||'todo');
  el.innerHTML='<span class="ns-label">'+(n.step ? 'Next step · '+n.step+' of 5' : n.kind==='done' ? 'All done' : n.kind==='wait' ? 'Working on it' : n.kind==='live' ? 'Recording' : 'Needs attention')+'</span>'
    +'<span class="ns-text">'+esc(n.text)+'</span>'
    +'<span class="ns-actions">'
    // A button that only goes to the section she's already in would do nothing.
    +(n.btn && !(readOnly() && (n.act==='record' || n.act==='write')) && !(!n.act && state.section===n.sec) ? '<button class="btn btn-primary" id="ns-go">'+esc(n.btn)+'</button>' : '')
    +(n.alt && !readOnly() ? '<button class="btn-link" id="ns-alt">'+esc(n.alt)+'</button>' : '')
    +'</span>'
    +(state.aiReady===false ? '<div class="alert alert-warn ns-setup">The AI part of this app isn’t set up yet, so agendas can’t be read and minutes can’t be written. '
      +'Ask whoever set up this app to finish it under Settings › Technical setup. You can still take attendance and record.</div>' : '');
  var go=document.getElementById('ns-go');
  if(go) go.addEventListener('click', function(){
    if(n.act==='console'){ openRecConsole(); return; }
    showSection(n.sec);
    try { window.scrollTo(0, 0); } catch(e){}
    if(n.act==='record') toggleMeetingRecording();
    else if(n.act==='write') generateReport();
    else if(n.act==='print') window.print();
  });
  var alt=document.getElementById('ns-alt');
  if(alt) alt.addEventListener('click', function(){ state.skipRecording=true; renderNextStep(); renderMeetingNav(); showSection('minutes'); });
}

function defaultSection(){
  if(state.meeting && state.meeting.report) return 'minutes';
  var n=nextStep();
  return n.sec || 'agenda';
}
// Short status beside each menu entry.
function navHints(){
  var out={ topics:{} };
  var present=(state.attendeeIds||[]).length+(state.guests||[]).length;
  if(present) out.people=present+' here';
  var map=(state.meeting && state.meeting.speaker_map)||{};
  var unnamed=(state.meetingSpeakerStats||[]).filter(function(st){ return !(map[st.speaker]||'').trim(); }).length;
  if(unnamed) out.speakers=unnamed+' to name';
  var r=state.report||{};
  if(r.status==='pending') out.minutes='writing…';
  else if(state.meeting && state.meeting.report && (r.changes||[]).length) out.minutes='out of date';
  (state.items||[]).forEach(function(it){
    var h = it.transcribe_status==='queued' ? 'waiting'
      : it.transcribe_status==='processing' ? 'typing up…'
      : it.transcribe_status==='error' ? 'problem'
      : it.summarize_status==='processing' ? 'summarizing…'
      : it.summarize_status==='error' ? 'no summary' : '';
    if(h) out.topics[it.id]=h;
  });
  return out;
}

function renderMeetingNav(){
  var nav=document.getElementById('mtg-nav'), sel=document.getElementById('mtg-nav-select');
  if(!nav || !sel) return;
  var hints=typeof navHints==='function' ? navHints() : { topics:{} };
  var topics=(state.items||[]).map(function(it, i){
    var hint=hints.topics && hints.topics[it.id];
    return '<a href="#" class="nav-topic'+(state.section==='agenda' && state.topicFocus===it.id?' active':'')+'" data-topic="'+it.id+'">'
      +(i+1)+'. '+esc(it.title)+(hint?' <span class="nav-hint">'+esc(hint)+'</span>':'')+'</a>';
  }).join('');
  var done=stepsDone(meetingProgress()), next=nextStep().sec;
  var navHtml=SECTIONS.map(function(s){
    var hint=hints[s[0]];
    var active=state.section===s[0] && !(s[0]==='agenda' && state.topicFocus);
    var cls=(active?'active ':'')+(done[s[0]]?'done ':'')+(next===s[0]?'next':'');
    return '<a href="#" data-sec="'+s[0]+'"'+(cls.trim()?' class="'+cls.trim()+'"':'')+'>'
      +(done[s[0]]?'<span class="nav-tick" aria-label="done">✓</span>':'')+s[1]
      +(hint?' <span class="nav-hint">'+esc(hint)+'</span>':'')+'</a>'
      +(s[0]==='agenda' && topics ? '<div class="nav-topics">'+topics+'</div>' : '');
  }).join('');
  // Only when something in it changed: rebuilding on every status check would
  // drop keyboard focus and close an open phone picker.
  if(nav._html!==navHtml){ nav.innerHTML=navHtml; nav._html=navHtml; }
  var selHtml=SECTIONS.map(function(s){
    var opt='<option value="'+s[0]+'">'+s[1]+(done[s[0]]?' ✓':'')+'</option>';
    if(s[0]!=='agenda') return opt;
    return opt+(state.items||[]).map(function(it, i){
      return '<option value="topic:'+it.id+'">&nbsp;&nbsp;'+(i+1)+'. '+esc(it.title)+'</option>';
    }).join('');
  }).join('');
  if(sel._html!==selHtml){ sel.innerHTML=selHtml; sel._html=selHtml; }
  var want = state.section==='agenda' && state.topicFocus ? 'topic:'+state.topicFocus : (state.section||'');
  if(sel.value!==want) sel.value=want;
  renderNextStep();
}
function showSection(sec, topicId){
  state.section=sec;
  state.topicFocus = sec==='agenda' && topicId ? topicId : null;
  document.querySelectorAll('#detail-body section[data-sec]').forEach(function(el){
    el.hidden = el.getAttribute('data-sec')!==sec;
  });
  applyTopicFocus();
  queueFitChat();
  if(state.topicFocus){
    // A topic chosen in the menu: open it in the list and bring it into view.
    var it=(state.items||[]).filter(function(x){ return x.id===state.topicFocus; })[0];
    var body=it && document.getElementById('ibody-'+it.id);
    if(body && body.classList.contains('collapsed')) toggleItemOpen(it);
    var row=it && document.getElementById('item-'+it.id);
    if(row && row.scrollIntoView){ try { row.scrollIntoView({ behavior:'smooth', block:'start' }); } catch(e){} }
  }
  renderMeetingNav();
}
// Every topic stays in the list; the upload card shows only when asked for or
// when there are no topics yet.
function applyTopicFocus(){
  var up=document.getElementById('agenda-upload-card');
  if(up) up.hidden = !!(state.items && state.items.length) && !state.showAgendaUpload;
  var n=(state.items||[]).length, c=document.getElementById('agenda-count');
  if(c) c.textContent = n ? n+' topic'+(n===1?'':'s') : 'No topics yet';
  // With no topics the upload card is already showing.
  var rb=document.getElementById('btn-agenda-replace'); if(rb) rb.hidden=!n;
}
document.addEventListener('click', function(e){
  var a=e.target && e.target.closest ? e.target.closest('#mtg-nav a') : null;
  if(!a) return;
  e.preventDefault();
  if(a.hasAttribute('data-topic')){ showSection('agenda', Number(a.getAttribute('data-topic'))); return; }
  showSection(a.getAttribute('data-sec'));
  try { window.scrollTo(0, 0); } catch(err){}
});

// Links in hints that point to another step of the meeting.
document.addEventListener('click', function(e){
  var a=e.target && e.target.closest ? e.target.closest('[data-goto-sec]') : null;
  if(!a) return;
  e.preventDefault();
  showSection(a.getAttribute('data-goto-sec'));
  try { window.scrollTo(0, 0); } catch(err){}
});

// ── Details ─────────────────────────────────────────────────────────────────
function renderDetailsCard(){
  var el=document.getElementById('details-card'); if(!el || !state.meeting) return;
  var m=state.meeting;
  var row=function(label, value){ return '<div class="drow"><span class="dlbl">'+label+'</span><span class="dval">'+value+'</span></div>'; };
  if(state.editingDetails){
    var f=function(id, label, value, ph, area){
      return '<label class="drow"><span class="dlbl">'+label+'</span>'
        +(area ? '<textarea id="'+id+'" rows="3">'+esc(value||'')+'</textarea>'
               : '<input type="text" id="'+id+'" value="'+esc(value||'')+'" placeholder="'+esc(ph||'')+'">')+'</label>';
    };
    el.innerHTML='<form id="details-form" onsubmit="return false">'
      +f('df-title','Title',m.title)+f('df-date','Date and time',m.meeting_date,'e.g. April 14, 7pm')
      +f('df-location','Where',m.location,'e.g. Fellowship Hall')+f('df-description','About',m.description,'',true)
      +'<div id="details-msg"></div>'
      +'<div class="btn-row"><button class="btn btn-primary" id="btn-details-save" data-default="Save">Save</button>'
      +'<button class="btn btn-secondary" id="btn-details-cancel" type="button">Cancel</button><span style="flex:1"></span>'
      +'<button class="btn-sm danger-link" id="btn-details-delete" type="button">Delete meeting…</button></div></form>';
    document.getElementById('btn-details-save').addEventListener('click', saveDetails);
    document.getElementById('btn-details-cancel').addEventListener('click', function(){ state.editingDetails=false; renderDetailsCard(); });
    document.getElementById('btn-details-delete').addEventListener('click', deleteMeetingDialog);
    var t=document.getElementById('df-title'); if(t) t.focus();
  } else {
    el.innerHTML='<div class="dcard-head"><span class="ct" style="margin:0">Details</span><span style="flex:1"></span>'
      +'<button class="btn-sm" id="btn-details-edit">Edit or delete</button></div>'
      +(state.detailsSaved ? '<div class="alert alert-ok">Saved.</div>' : '')
      +row('Title', esc(m.title))
      +row('Date', esc(m.meeting_date)||'<span class="muted">Not set</span>')
      +row('Location', esc(m.location)||'<span class="muted">Not set</span>')
      +row('About', esc(m.description)||'<span class="muted">Nothing yet</span>')
      +row('Where it stands', esc(meetingStage({ recording_status:m.recording_status, report:m.report, item_count:(state.items||[]).length })[1]))
      +(m.created_by_name||m.created_by_email ? row('Created', 'by '+esc(m.created_by_name||m.created_by_email)+(m.created_at?' · '+esc(fmtDate(m.created_at)):'')) : '');
    document.getElementById('btn-details-edit').addEventListener('click', function(){ state.editingDetails=true; state.detailsSaved=false; renderDetailsCard(); });
  }
  renderDetailsStats();
  applyReadOnly();
}
function saveDetails(){
  var m=state.meeting, mid=m.id;
  var v={ title:v_('df-title'), meetingDate:v_('df-date'), location:v_('df-location'),
    description:(document.getElementById('df-description')||{}).value||'', status:(document.getElementById('df-status')||{}).value||m.status };
  function v_(id){ var el=document.getElementById(id); return el ? el.value.trim() : ''; }
  if(!v.title){ msg('details-msg','err','A meeting needs a title.'); return; }
  setBtn('btn-details-save', true, 'Saving…');
  api('/api/meetings/'+mid, { method:'PATCH', body:v }).then(function(res){
    if(!state.meeting || state.meeting.id!==mid) return;
    if(!res.ok){ setBtn('btn-details-save', false); msg('details-msg','err',res.error||'Could not save.'); return; }
    m.title=v.title; m.meeting_date=v.meetingDate; m.location=v.location; m.description=v.description.trim(); m.status=v.status;
    state.editingDetails=false; state.detailsSaved=true;
    setTimeout(function(){ if(state.detailsSaved){ state.detailsSaved=false; renderDetailsCard(); } }, 3000);
    document.getElementById('d-title-txt').textContent=m.title;
    document.getElementById('d-meta-txt').innerHTML=[m.meeting_date,m.location].filter(Boolean).map(esc).join(' &middot; ');
    renderDetailsCard();
    refreshReportSoon();
  });
}
function deleteMeetingDialog(){
  var m=state.meeting;
  openModal({
    title: 'Delete meeting',
    fields: [],
    danger: {
      label: 'Delete meeting',
      hint: 'Deleting “'+m.title+'” also deletes its topics, notes, recordings and minutes. This cannot be undone.',
      onConfirm: function(done){
        api('/api/meetings/'+m.id, { method:'DELETE' }).then(function(res){
          if(!res || !res.ok){ done((res && res.error) || 'Could not delete.'); return; }
          done(null);
          showList();
        }).catch(function(e){ done(e.message); });
      }
    }
  });
}
function recordedSeconds(){
  return (state.meetingRecordings||[]).reduce(function(n, r){
    if(!r.started_at || !r.finished_at) return n;
    return n+Math.max(0, (new Date(r.finished_at)-new Date(r.started_at))/1000);
  }, 0);
}
function renderDetailsStats(){
  var el=document.getElementById('details-stats'); if(!el) return;
  var active=(state.people||[]).filter(function(p){ return p.active; }).length;
  var guests=(state.guests||[]).length;
  var present=(state.attendeeIds||[]).length+guests;
  var secs=recordedSeconds(), r=state.report||{};
  var tile=function(big, small){ return '<div class="stat"><b>'+big+'</b><span>'+small+'</span></div>'; };
  el.innerHTML=tile((state.items||[]).length, 'topics')
    +tile(present+' / '+(active+guests), 'present')
    +tile(secs ? fmtSpanTime(secs) : '—', 'recorded')
    +tile(state.meeting && state.meeting.report ? (r.pages||estimatePagesJS(state.meeting.report))+' pages' : '—',
      state.meeting && state.meeting.report ? (r.edited ? 'minutes, edited' : 'minutes') : 'no minutes yet');
}


// ── Attendees ───────────────────────────────────────────────────────────────
function renderAttendeeChips(){
  var el=document.getElementById('attendee-list'); if(!el) return;
  var shown=state.people.filter(function(p){ return p.active || state.attendeeIds.indexOf(p.id)>=0; });
  var present=shown.filter(function(p){ return state.attendeeIds.indexOf(p.id)>=0; }).length;
  var rc=document.getElementById('roll-count');
  if(rc) rc.textContent = shown.length ? present+' present · '+(shown.length-present)+' absent' : '';
  el.innerHTML = shown.length ? shown.map(function(p){
    var on=state.attendeeIds.indexOf(p.id)>=0;
    return '<button type="button" class="roll-row'+(on?' on':'')+'" data-pid="'+p.id+'" aria-pressed="'+on+'">'
      +'<span class="roll-check" aria-hidden="true">'+(on?'&#10003;':'')+'</span>'
      +'<span class="roll-name">'+esc(p.name)+'</span>'
      +(p.title?'<span class="roll-title">'+esc(p.title)+'</span>':'')
      +(on?'':'<span class="roll-absent">absent</span>')+'</button>';
  }).join('') : '<div class="empty-hint">No one in the list yet. Add each regular member below.</div>';
  el.querySelectorAll('.roll-row[data-pid]').forEach(function(c){
    c.addEventListener('click', function(){ toggleAttendee(Number(c.getAttribute('data-pid'))); });
  });
  renderMeetingNav();
}

// Mark exactly these people present.
function setAttendance(ids){
  if(readOnly()) return;
  var before=state.attendeeIds.slice();
  state.attendeeIds=ids.slice();
  attendanceChanged();
  saveAttendance(before);
}
// Save the roll call. On a refusal the names go back to how they were, so the
// screen never shows someone present who the server doesn't have.
function saveAttendance(before){
  var mid=state.meeting.id;
  msg('roll-msg','','');
  api('/api/meetings/'+mid+'/attendees', { method:'PUT', body:{ personIds:state.attendeeIds } }).then(function(res){
    if(!state.meeting || state.meeting.id!==mid) return;
    if(res && res.ok){ refreshReportSoon(); return; }
    state.attendeeIds=before;
    attendanceChanged();
    if(!res || !res.locked) msg('roll-msg','err','That change wasn’t saved. '+((res && res.error) || ''));
  });
}
// Presenter chips and speaker dropdowns are built from the attendee list, so
// both are rebuilt the moment it changes.
function attendanceChanged(){
  renderAttendeeChips();
  state.items.forEach(function(it){ renderPresenterChips(it); renderSpeakerMap(it); });
}

function renderGuests(){
  var el=document.getElementById('guest-list'); if(!el) return;
  var guests=state.guests||[];
  el.innerHTML = guests.length ? guests.map(function(g){
    var presented=(state.items||[]).filter(function(it){ return (it.guest_presenter_ids||[]).indexOf(g.id)>=0; })
      .map(function(it){ return it.title; });
    return '<div class="roll-row on guest-row"><span class="roll-name">'+esc(g.name)+'</span>'
      +(g.title?'<span class="roll-title">'+esc(g.title)+'</span>':'')
      +(presented.length?'<span class="roll-title">· presented '+esc(presented.join(', '))+'</span>':'')
      +'<span style="flex:1"></span><button class="btn-sm" data-gid="'+g.id+'" aria-label="Remove '+esc(g.name)+'">Remove</button></div>';
  }).join('') : '<div class="empty-hint">No guests.</div>';
  el.querySelectorAll('[data-gid]').forEach(function(b){
    b.addEventListener('click', function(){ removeGuest(Number(b.getAttribute('data-gid'))); });
  });
  renderMeetingNav();
}
// Guests are speaker choices, so every speaker dropdown follows the list.
function guestsChanged(){
  renderGuests();
  refreshReportSoon();
  // A removed guest no longer presents anything (the server drops it too).
  var gids=(state.guests||[]).map(function(g){ return g.id; });
  state.items.forEach(function(it){
    it.guest_presenter_ids=(it.guest_presenter_ids||[]).filter(function(id){ return gids.indexOf(id)>=0; });
    renderPresenterChips(it); renderSpeakerMap(it);
  });
  renderMeetingSpeakerPanel();
}
function addGuest(){
  var name=v('g-name'), title=v('g-title');
  if(!name){ msg('guest-msg','err','Enter the guest’s name.'); return; }
  var mid=state.meeting.id;
  setBtn('btn-add-guest', true, 'Adding…');
  api('/api/meetings/'+mid+'/guests', { method:'POST', body:{ name:name, title:title } }).then(function(res){
    setBtn('btn-add-guest', false);
    if(!state.meeting || state.meeting.id!==mid) return;
    if(!res.ok){ msg('guest-msg','err',res.error); return; }
    msg('guest-msg','','');
    document.getElementById('g-name').value=''; document.getElementById('g-title').value='';
    state.guests=res.guests||[];
    guestsChanged();
  });
}
// A regular member who isn't in the People list yet: add them to it and mark
// them present, without leaving the meeting.
function addRollPerson(){
  if(readOnly()) return;
  var name=v('ra-name'), title=v('ra-title');
  if(!name){ msg('roll-add-msg','err','Type their name first.'); return; }
  var mid=state.meeting.id;
  setBtn('btn-roll-add', true, 'Adding…');
  api('/api/people', { method:'POST', body:{ name:name, title:title } }).then(function(res){
    setBtn('btn-roll-add', false);
    if(!state.meeting || state.meeting.id!==mid) return;
    if(!res.ok){ msg('roll-add-msg','err',res.error); return; }
    msg('roll-add-msg','','');
    document.getElementById('ra-name').value=''; document.getElementById('ra-title').value='';
    var p=state.peopleById[res.id];
    if(!p){ p={ id:res.id, name:name, title:title, active:true }; state.people.push(p); state.peopleById[p.id]=p; }
    p.active=true;
    if(state.attendeeIds.indexOf(p.id)<0) toggleAttendee(p.id); else attendanceChanged();
  });
}
function removeGuest(gid){
  var g=(state.guests||[]).filter(function(x){ return x.id===gid; })[0];
  if(g && !confirm('Remove '+g.name+' from the guests? They’re also taken off any topic they presented.')) return;
  api('/api/guests/'+gid, { method:'DELETE' }).then(function(res){
    if(!res.ok){ msg('guest-msg','err',res.error); return; }
    state.guests=(state.guests||[]).filter(function(g){ return g.id!==gid; });
    guestsChanged();
  });
}

// Names a voice can be given: attendees, then guests, each name once.
function speakerChoices(){
  var names=[];
  state.attendeeIds.forEach(function(id){ var p=state.peopleById[id]; if(p && names.indexOf(p.name)<0) names.push(p.name); });
  (state.guests||[]).forEach(function(g){ if(names.indexOf(g.name)<0) names.push(g.name); });
  return names;
}
function speakerOptions(sel){
  var names=speakerChoices();
  var o='<option value="">— choose a name —</option>';
  names.forEach(function(n){ o+='<option value="'+esc(n)+'"'+(sel===n?' selected':'')+'>'+esc(n)+'</option>'; });
  // Keep a currently-set name that is no longer offered as an option too.
  if(sel && names.indexOf(sel)<0) o+='<option value="'+esc(sel)+'" selected>'+esc(sel)+'</option>';
  return o;
}
function toggleAttendee(pid){
  if(readOnly()) return;
  var before=state.attendeeIds.slice();
  var i=state.attendeeIds.indexOf(pid);
  if(i>=0) state.attendeeIds.splice(i,1); else state.attendeeIds.push(pid);
  attendanceChanged();
  saveAttendance(before);
}

// ── Agenda upload / add ─────────────────────────────────────────────────────
// What replacing the agenda would throw away: every topic's notes, recordings,
// transcripts and summaries go with it (the server deletes the topics).
function agendaContentAtRisk(){
  var n={ topics:0, recordings:0 };
  (state.items||[]).forEach(function(it){
    var has=(it.notes||'').trim() || (it.transcript||'').trim() || (it.summary||'').trim()
      || (it.recordings||[]).length || (it.action_items||[]).length;
    if(has) n.topics++;
    n.recordings+=(it.recordings||[]).length;
  });
  if((state.meetingRecordings||[]).length) n.meetingRecording=true;
  return n;
}
function uploadAgenda(){
  var fileEl=document.getElementById('agenda-file');
  if(!fileEl.files.length){ msg('agenda-msg','err','Choose an agenda file first.'); return; }
  var risk=agendaContentAtRisk();
  if(!risk.topics && !risk.meetingRecording){ sendAgenda(fileEl); return; }
  var lost=[];
  if(risk.topics) lost.push(risk.topics+' topic'+(risk.topics===1?' has':'s have')+' notes, a transcript or a summary');
  if(risk.recordings) lost.push(risk.recordings+' topic recording'+(risk.recordings===1?'':'s')+' will be deleted');
  if(risk.meetingRecording) lost.push('the meeting recording will no longer be split by topic');
  openModal({
    title: 'Replace the whole agenda?',
    fields: [],
    danger: {
      label: 'Replace agenda',
      hint: 'Every current topic is removed and replaced by the topics in this file. '
        +lost.join('; ')+'. This cannot be undone.',
      onConfirm: function(done){ done(null); sendAgenda(fileEl); }
    }
  });
}
function sendAgenda(fileEl){
  var fd=new FormData(); fd.append('file', fileEl.files[0]);
  setBtn('btn-upload-agenda', true, 'Reading…');
  msg('agenda-msg','info','Reading the agenda… This takes up to a minute.');
  apiForm('/api/meetings/'+state.meeting.id+'/agenda', fd).then(function(res){
    setBtn('btn-upload-agenda', false);
    if(!res.ok){ msg('agenda-msg','err',res.error); return; }
    state.items=res.items; fileEl.value='';
    msg('agenda-msg','ok','Found '+res.items.length+' topic'+(res.items.length===1?'':'s')+'. Check them below; you can edit, add or remove any.');
    renderItems();
  }).catch(function(e){ setBtn('btn-upload-agenda', false); msg('agenda-msg','err',e.message); });
}
function addItemManually(){
  openModal({
    title: 'Add a topic',
    saveLabel: 'Add topic',
    fields: [
      { id:'title', label:'Title', type:'text', value:'', required:true },
      { id:'desc', label:'Details (optional)', type:'textarea', value:'' }
    ],
    onSave: function(v, done){
      api('/api/meetings/'+state.meeting.id+'/items', { method:'POST', body:{ title:v.title, description:v.desc } })
        .then(function(res){
          if(!res.ok){ done(res.error||'Could not add the item.'); return; }
          done(null);
          return api('/api/meetings/'+state.meeting.id).then(function(det){
            if(det.ok){ state.items=det.items; renderItems(); }
          });
        }).catch(function(e){ done(e.message); });
    }
  });
}

function editItem(it){
  openModal({
    title: 'Edit topic',
    fields: [
      { id:'title', label:'Title', type:'text', value:it.title, required:true },
      { id:'desc', label:'Details (optional)', type:'textarea', value:it.description||'' }
    ],
    onSave: function(v, done){
      api('/api/items/'+it.id, { method:'PATCH', body:{ title:v.title, description:v.desc.trim() } })
        .then(function(res){
          if(!res.ok){ done(res.error||'Could not save.'); return; }
          it.title=v.title.trim(); it.description=v.desc.trim();
          done(null);
          renderItems();
          refreshReportSoon();
        }).catch(function(e){ done(e.message); });
    }
  });
}

// ── Agenda item cards ───────────────────────────────────────────────────────
function renderItems(){
  var wrap=document.getElementById('items-wrap');
  state.openItemId=null; // DOM rebuilt → all bodies collapsed
  if(!state.items.length){ wrap.innerHTML='<div class="empty">No topics yet. Choose the agenda file above, or press “+ Add topic”.</div>'; return; }
  wrap.innerHTML=state.items.map(function(it, idx){ return itemHtml(it, idx); }).join('');
  state.items.forEach(function(it){ wireItem(it); });
  // The rebuilt rows default to showing the per-topic recorder; re-apply the
  // whole-meeting lock so a rebuild mid-recording cannot bring them back.
  syncItemRecControls();
  applyTopicFocus();
}

// Update everything about one already-rendered item without touching the
// open/collapsed state — the poll runs every 3s and must never collapse the
// topic the user is typing in.
function refreshItemView(it){
  refreshBadge(it);
  renderSpeakerMap(it);
  renderRecordings(it);
  var tx=document.getElementById('tx-'+it.id);
  if(tx && document.activeElement!==tx && tx.value!==it.transcript) tx.value=it.transcript;
  var sumEl=document.getElementById('sum-'+it.id);
  if(sumEl) sumEl.innerHTML=summaryHtml(it);
  // While this item is the one actively being recorded (e.g. re-recording it,
  // or recording it again right after a previous clip was queued), leave its
  // rec-status line showing "Recording…" — never let a poll's transcribe
  // status for this item clobber that indicator out from under the user.
  if(!(typeof activeRec!=='undefined' && activeRec && activeRec.it.id===it.id)){
    var rs=document.getElementById('recstat-'+it.id);
    if(rs){
      if(it.transcribe_status==='queued') rs.textContent='Waiting its turn to be typed up…';
      else if(it.transcribe_status==='processing') rs.innerHTML='<span class="spin" style="border-top-color:var(--navy)"></span> Typing up and working out who spoke&hellip;';
      else if(it.transcribe_status==='error') rs.innerHTML='<span style="color:var(--rej-fg)">'+esc(plainError(it.transcribe_error||'The recording couldn’t be typed up.'))+'</span>';
      else rs.textContent='';
    }
  }
}

// Merge a freshly fetched item list into state. Rebuilds the DOM only when the
// set of items actually changed; otherwise patches each card in place.
function syncItems(fresh){
  var sameSet = state.items.length===fresh.length && state.items.every(function(old, i){ return old.id===fresh[i].id; });
  if(!sameSet){ state.items=fresh; renderItems(); return; }
  fresh.forEach(function(f, i){
    var it=state.items[i];
    it.title=f.title; it.description=f.description;
    it.transcribe_status=f.transcribe_status; it.transcribe_error=f.transcribe_error;
    it.transcript_segments=f.transcript_segments; it.speaker_map=f.speaker_map;
    it.speaker_stats=f.speaker_stats; it.recordings=f.recordings||[];
    it.presenter_ids=f.presenter_ids; it.guest_presenter_ids=f.guest_presenter_ids||[];
    it.transcript_source=f.transcript_source;
    // Never clobber text the user is actively editing.
    var tx=document.getElementById('tx-'+it.id);
    // Text typed into the transcript box just as a recording's transcript
    // lands would be lost when the box turns read-only: keep it in the notes.
    if(tx && !tx.readOnly && recordedTranscript(it) && tx.value.trim() && tx.value!==f.transcript && (topicUnsaved['transcript:'+it.id] || document.activeElement===tx)){
      var typed=tx.value.trim();
      delete topicUnsaved['transcript:'+it.id];
      it.notes=((it.notes||'').trim() ? it.notes.trim()+'\n\n' : '')+'Typed before the recording arrived:\n'+typed;
      f.notes=it.notes;
      var ntEl=document.getElementById('nt-'+it.id); if(ntEl) ntEl.value=it.notes;
      saveItemField(it, { notes: it.notes });
    }
    if((!tx || document.activeElement!==tx) && !topicUnsaved['transcript:'+it.id]) it.transcript=f.transcript;
    var nt=document.getElementById('nt-'+it.id);
    var cn=document.getElementById('rc-notes');
    var typingHere=cn && document.activeElement===cn && rcItemId===it.id;
    if((!nt || document.activeElement!==nt) && !typingHere && !topicUnsaved['notes:'+it.id]) it.notes=f.notes;
    it.summary=f.summary; it.action_items=f.action_items;
    it.summarize_status=f.summarize_status; it.summarize_error=f.summarize_error;
    // Once it comes from a recording, it is corrected with word fixes only.
    if(tx && recordedTranscript(it) && !tx.readOnly){ tx.readOnly=true; if(document.activeElement===tx) tx.blur(); }
    refreshItemView(it);
    renderPresenterChips(it);
  });
}

function itemHtml(it, idx){
  return '<div class="item" id="item-'+it.id+'">'
    +'<div class="ihead" data-toggle-item="'+it.id+'" role="button" tabindex="0" aria-expanded="false" aria-controls="ibody-'+it.id+'">'
      +'<div class="itop"><div class="inum" id="inum-'+it.id+'">'+(idx+1)+'</div>'
      +'<div><div class="ititle">'+esc(it.title)+'</div>'
      +'<div class="ipres" id="ipres-'+it.id+'">'+esc(presenterLine(it))+'</div>'
      +(it.description?'<div class="idesc">'+esc(it.description)+'</div>':'')
      +'</div></div>'
      +'<span class="ihead-end"><span class="item-badge" id="badge-'+it.id+'">'+itemBadgeInner(it)+'</span>'
      +'<span id="iplay-'+it.id+'">'+topicPlayHtml(it)+'</span></span>'
    +'</div>'
    +'<div class="ibody collapsed" id="ibody-'+it.id+'">'
      +'<div class="sublbl">Presented by</div>'
      +'<div class="pres-groups" id="pres-'+it.id+'"></div>'
      +'<div class="label-row"><label class="sublbl" for="nt-'+it.id+'">Your notes</label><span class="field-save" id="save-notes-'+it.id+'" role="status"></span></div>'
      +'<textarea id="nt-'+it.id+'" placeholder="Motions, votes, decisions, anything the minutes must include">'+esc(it.notes)+'</textarea>'
      +'<div class="hint" style="margin-top:6px">A short summary of this topic is written for you a minute or two after you close it or stop typing, even if you leave the page.</div>'
      // Shown in place of the per-topic controls while the whole meeting is
      // being recorded — that recorder already captures this topic.
      +'<div id="sum-'+it.id+'">'+summaryHtml(it)+'</div>'
      +'<div class="hint rec-locked" id="reclock-'+it.id+'" hidden>'
        +'<span class="rec-dot"></span> The meeting is being recorded. Tap each topic as it comes up and the recording is filed under it.'
      +'</div>'
      +'<div class="label-row"><label class="sublbl" for="tx-'+it.id+'">What was said</label><span class="field-save" id="save-transcript-'+it.id+'" role="status"></span></div>'
      +'<div class="speakers" id="spk-'+it.id+'"></div>'
      +(recordedTranscript(it)
        ? '<textarea id="tx-'+it.id+'" readonly style="margin-top:6px">'+esc(it.transcript)+'</textarea>'
          +'<div class="hint">Typed up from the recording. To correct a misheard name, use “Correct a name or word” under 4. Voices.</div>'
        : '<textarea id="tx-'+it.id+'" placeholder="Filled in from the recording. You can also type or paste what was said here." style="margin-top:6px">'+esc(it.transcript)+'</textarea>')
      // The everyday way to record is the whole meeting (3. Record); recording
      // one topic on its own is tucked away here.
      +'<details class="topic-more"><summary>More options for this topic</summary>'
        +'<div class="hint" style="margin:6px 0">Usually you record the whole meeting under 3. Record. Use these only to record or add audio for this one topic.</div>'
        +'<div class="rec-row" id="recrow-'+it.id+'">'
          +'<button class="btn-sm" data-rec="'+it.id+'">● Record just this topic</button>'
          +'<label class="btn-sm file-btn">Add an audio file<input type="file" class="visually-hidden" accept="audio/*,video/webm" data-audio="'+it.id+'"></label>'
          +'<span class="rec-status" id="recstat-'+it.id+'"></span>'
        +'</div>'
        +'<div class="recordings" id="rec-'+it.id+'"></div>'
      +'</details>'
      +'<div class="btn-row">'
        +'<button class="btn-sm" data-edit-item="'+it.id+'">Edit topic</button>'
        +'<button class="btn btn-danger btn-sm" data-del-item="'+it.id+'">Remove topic</button>'
        +'<span id="imsg-'+it.id+'"></span>'
      +'</div>'
    +'</div>'
  +'</div>';
}

// A transcript rendered from recorded segments: edited only through word fixes,
// since free text would be lost the next time it is re-rendered.
function recordedTranscript(it){ return !!(it.transcript_segments && it.transcript_segments.length); }

// Who presents a topic, for its row in the agenda.
function presenterLine(it){
  var names=(it.presenter_ids||[]).map(function(id){ var p=state.peopleById[id]; return p ? p.name : ''; })
    .concat((it.guest_presenter_ids||[]).map(function(id){
      var g=(state.guests||[]).filter(function(x){ return x.id===id; })[0]; return g ? g.name+' (guest)' : '';
    })).filter(Boolean);
  return names.join(', ');
}
// The ▶ for a topic's stretch of the recording, when it has one: the same
// recording rules as the minutes (see minutesWork.reportInput).
function topicPlayHtml(it){
  var segs=it.transcript_segments||[];
  if(!segs.length) return '';
  var start=Infinity, end=-Infinity;
  segs.forEach(function(x){ start=Math.min(start, x.start); end=Math.max(end, x.end); });
  var src=it.transcript_source==='meeting' ? 'm' : 'i', rec=null;
  if(it.transcript_recording_id!=null) rec=it.transcript_recording_id;
  else if(src==='m'){ var mr=state.meetingRecordings||[]; rec=mr.length ? mr[mr.length-1].id : null; }
  else if((it.recordings||[]).length===1) rec=it.recordings[0].id;
  if(rec==null) return '';
  return rangeParts('x <!--t:'+src+rec+':'+start.toFixed(1)+'-'+end.toFixed(1)+'-->').before;
}

// True when the item has content worth summarizing.
function itemHasContent(it){ return !!((it.transcript && it.transcript.trim()) || (it.notes && it.notes.trim())); }

// True while this item's audio is queued or being transcribed.
function isTranscribing(it){
  return it.transcribe_status==='queued' || it.transcribe_status==='processing';
}

// The header status badge for an item's current transcription + summary state.
function itemBadgeInner(it){
  if(it.transcribe_status==='queued') return '<span class="badge b-pending">Waiting to be typed up</span>';
  if(it.transcribe_status==='processing') return '<span class="badge b-pending"><span class="spin" style="border-top-color:var(--pending-fg)"></span> Typing up&hellip;</span>';
  if(it.transcribe_status==='error') return '<span class="badge b-rejected">Couldn’t type up the recording</span>';
  if(it.summarize_status==='processing') return '<span class="badge b-pending"><span class="spin" style="border-top-color:var(--pending-fg)"></span> Writing summary&hellip;</span>';
  if(it.summarize_status==='queued') return '<span class="badge b-pending">Summary coming</span>';
  if(it.summarize_status==='error') return '<span class="badge b-rejected">Summary not written</span>';
  if(it.summary) return '<span class="badge b-approved">Summary ready</span>';
  if(itemHasContent(it)) return '<span class="badge b-changes_requested">Summary coming</span>';
  return '';
}
function refreshBadge(it){
  var b=document.getElementById('badge-'+it.id); if(b) b.innerHTML=itemBadgeInner(it);
  var pl=document.getElementById('iplay-'+it.id); if(pl && !pl.querySelector('.sec-play')) pl.innerHTML=topicPlayHtml(it);
  renderMeetingNav();
}

// Rendered summary + action-item list for an item.
function summaryHtml(it){
  var h='';
  if(it.summarize_status==='error' && it.summarize_error) h+='<div class="alert alert-err" style="margin-top:8px">The summary couldn’t be written. '+esc(plainError(it.summarize_error))+'</div>';
  if(it.summary) h+='<div class="sublbl">Summary</div><div class="summary-box">'+esc(it.summary)+'</div>';
  h+=actionItemsHtml(it.action_items);
  return h;
}
function actionItemsHtml(items){
  if(!items || !items.length) return '';
  var rows=items.map(function(a){
    return '<li><span class="ai-task">'+esc(a.task)+'</span> <span class="ai-owner">'+esc(a.owner||'Unassigned')+'</span></li>';
  }).join('');
  return '<div class="sublbl">Action items</div><ul class="action-list">'+rows+'</ul>';
}

function wireItem(it){
  var head=document.querySelector('[data-toggle-item="'+it.id+'"]');
  head.addEventListener('click', function(e){
    // The ▶ plays the topic; it doesn't open it.
    if(e.target && e.target.closest && e.target.closest('.sec-play')) return;
    toggleItemOpen(it);
  });
  head.addEventListener('keydown', function(e){
    if(e.target!==head || (e.key!=='Enter' && e.key!==' ')) return;
    e.preventDefault(); toggleItemOpen(it);
  });
  renderPresenterChips(it);
  renderSpeakerMap(it);
  renderRecordings(it);
  var tx=document.getElementById('tx-'+it.id);
  var nt=document.getElementById('nt-'+it.id);
  autosaveTopicField(it, tx, 'transcript');
  autosaveTopicField(it, nt, 'notes');
  document.querySelector('[data-rec="'+it.id+'"]').addEventListener('click', function(){ toggleRecording(it, this); });
  document.querySelector('[data-audio="'+it.id+'"]').addEventListener('change', function(){ uploadAudio(it, this); });
  document.querySelector('[data-edit-item="'+it.id+'"]').addEventListener('click', function(){ editItem(it); });
  document.querySelector('[data-del-item="'+it.id+'"]').addEventListener('click', function(){ removeItem(it); });
}

// A topic's notes (and a typed transcript) save a moment after typing stops
// and again on leaving the box, with "Saving… / Saved" beside the label. A
// save that fails keeps the text marked unsaved, so the status poll won't
// overwrite it and the next pause or blur tries again.
var TOPIC_SAVE_MS=1500;
var topicUnsaved={}; // 'notes:12' → true while typed text isn't on the server
function topicSaveStatus(it, field, text, kind){
  var el=document.getElementById('save-'+field+'-'+it.id); if(!el) return;
  el.textContent=text||'';
  el.className='field-save'+(kind?' '+kind:'');
}
function autosaveTopicField(it, el, field){
  var key=field+':'+it.id, timer=null;
  function save(){
    if(timer){ clearTimeout(timer); timer=null; }
    if(el.readOnly || readOnly()) return;
    var val=el.value;
    if(val===it[field] && !topicUnsaved[key]) return;
    topicSaveStatus(it, field, 'Saving…');
    var body={}; body[field]=val;
    saveItemField(it, body).then(function(res){
      if(res && res.ok){
        it[field]=val;
        if(el.value===val){ delete topicUnsaved[key]; topicSaveStatus(it, field, 'Saved ✓', 'ok'); }
        invalidateSummary(it);
        refreshReportSoon();
      } else {
        topicSaveStatus(it, field, 'Not saved yet. It will try again when you pause typing.', 'err');
      }
    });
  }
  el.addEventListener('input', function(){
    topicUnsaved[key]=true;
    topicSaveStatus(it, field, '');
    if(timer) clearTimeout(timer);
    timer=setTimeout(save, TOPIC_SAVE_MS);
  });
  el.addEventListener('blur', save);
}

// ── Accordion open/close (drives auto-summary) ──────────────────────────────
// Opening an item collapses whichever was open (summarizing it if needed);
// closing the current item summarizes it. One item open at a time.
function toggleItemOpen(it){
  var body=document.getElementById('ibody-'+it.id);
  var isOpen=!body.classList.contains('collapsed');
  if(isOpen){ collapseItem(it); return; }
  if(state.openItemId && state.openItemId!==it.id){
    var prev=state.items.filter(function(x){return x.id===state.openItemId;})[0];
    if(prev) collapseItem(prev);
  }
  body.classList.remove('collapsed');
  setItemExpanded(it, true);
  state.openItemId=it.id;
  postTopicMarker(it.id);
}
function setItemExpanded(it, open){
  var h=document.querySelector('[data-toggle-item="'+it.id+'"]');
  if(h) h.setAttribute('aria-expanded', open ? 'true' : 'false');
}
function collapseItem(it){
  var body=document.getElementById('ibody-'+it.id);
  if(body) body.classList.add('collapsed');
  setItemExpanded(it, false);
  if(state.openItemId===it.id) state.openItemId=null;
  summarizeIfNeeded(it);
}

// Content changed → the existing summary is stale. The server clears it and
// queues a fresh one when it saves the change; mirror that here at once.
function invalidateSummary(it){
  it.summary=''; it.action_items=[]; it.summarize_status='queued'; it.summarize_error='';
  var sumEl=document.getElementById('sum-'+it.id); if(sumEl) sumEl.innerHTML='';
  refreshBadge(it);
  startPolling();
}

// Ask the server to summarize now rather than after the edit delay. A queued
// or in-flight transcription always wins: the server summarizes once it lands.
function summarizeIfNeeded(it){
  if(readOnly()) return Promise.resolve();
  if(isTranscribing(it) || meetingProcessing()) return Promise.resolve();
  if(!itemHasContent(it)) return Promise.resolve();
  if(it.summary || it.summarize_status==='processing') return Promise.resolve();
  it.summarize_status='queued'; refreshBadge(it);
  var mid=state.meeting && state.meeting.id;
  return api('/api/items/'+it.id+'/summarize', { method:'POST' }).then(function(res){
    if(!state.meeting || state.meeting.id!==mid) return;
    if(!res.ok){
      it.summarize_status='error'; it.summarize_error=res.error||'Could not queue the summary.';
      refreshItemView(it); return;
    }
    startPolling();
  });
}

// Speaker assignments arrive one dropdown at a time, so wait for the user to
// stop changing them before spending a summarize call on the item.
var summarizeTimers={};
function scheduleSummarize(it, delayMs){
  if(summarizeTimers[it.id]) clearTimeout(summarizeTimers[it.id]);
  summarizeTimers[it.id]=setTimeout(function(){
    delete summarizeTimers[it.id];
    // Re-read from state: the item object may have been replaced by a poll.
    var live=(state.items||[]).filter(function(x){ return x.id===it.id; })[0];
    if(live) summarizeIfNeeded(live);
  }, delayMs||1500);
}
function clearScheduledSummaries(){
  Object.keys(summarizeTimers).forEach(function(k){ clearTimeout(summarizeTimers[k]); });
  summarizeTimers={};
}

// ── Speaker → person mapping ────────────────────────────────────────────────
function distinctSpeakersJS(segments){
  var seen=[];
  (segments||[]).forEach(function(s){ if(s.speaker && seen.indexOf(s.speaker)<0) seen.push(s.speaker); });
  return seen;
}
// Mirror of server transcript.ts resolveSpeakerName.
function resolveSpeakerNameJS(speaker, map, order){
  var mapped = map ? map[speaker] : '';
  if(mapped && mapped.trim()) return mapped.trim();
  var idx = order.indexOf(speaker);
  return idx >= 0 ? ('Speaker '+(idx+1)) : 'Speaker';
}
// Mirror of server transcript.ts renderTranscript so remapping updates
// instantly. Merges consecutive turns that resolve to the same display name.
function renderTranscriptJS(segments, map){
  if(!segments || !segments.length) return '';
  var order=distinctSpeakersJS(segments);
  if(!order.length) return segments.map(function(s){return s.text;}).join(' ').trim();
  var lines=[], curName=null, buf=[];
  function flush(){
    if(curName===null || !buf.length) return;
    lines.push(curName+': '+buf.join(' ').trim()); buf=[];
  }
  segments.forEach(function(s){
    var spk = s.speaker || order[0];
    var name = resolveSpeakerNameJS(spk, map||{}, order);
    if(name!==curName){ flush(); curName=name; }
    buf.push(s.text);
  });
  flush();
  return lines.join('\n');
}
function renderSpeakerMap(it){
  var el=document.getElementById('spk-'+it.id); if(!el) return;
  if(it.transcript_source==='meeting'){
    el.innerHTML='<div class="hint">Voices are named once for the whole meeting, under <a href="#" data-goto-sec="speakers">4. Voices</a>.</div>';
    return;
  }
  var stats=it.speaker_stats||[];
  if(!stats.length){ el.innerHTML=''; return; }
  var opts=speakerOptions;
  el.innerHTML='<div class="sublbl">Who is speaking?</div><div class="spk-rows">'
    + stats.map(function(st){
        var cur=(it.speaker_map||{})[st.speaker]||'';
        return '<div class="spk-row"><span class="spk-tag">'+esc(st.label)+'</span>'
          +'<select data-spk="'+esc(st.speaker)+'" aria-label="Who is '+esc(st.label)+'?">'+opts(cur)+'</select>'
          +(st.sample?'<div class="spk-sample">&ldquo;'+esc(st.sample)+'&rdquo;</div>':'')
          +speakerSamplesHtml(st, null)
          +'</div>';
      }).join('')
    + '</div><div class="hint">Voices are listed by how much they spoke. If two are the same person, give both the same name.</div>';
  el.querySelectorAll('select[data-spk]').forEach(function(sel){
    sel.addEventListener('change', function(){
      var spk=sel.getAttribute('data-spk');
      it.speaker_map=it.speaker_map||{};
      if(sel.value) it.speaker_map[spk]=sel.value; else delete it.speaker_map[spk];
      // Instant local re-render, then persist (server renders identically).
      var tx=document.getElementById('tx-'+it.id);
      tx.value=renderTranscriptJS(it.transcript_segments, it.speaker_map);
      it.transcript=tx.value;
      // Once the minutes exist, the server corrects the summary, action items
      // and report in place; show what it wrote.
      if(state.meeting && state.meeting.report_generated_at){
        var mid=state.meeting.id;
        saveItemField(it, { speakerMap: it.speaker_map }).then(function(){ refreshMeeting(mid); });
        return;
      }
      saveItemField(it, { speakerMap: it.speaker_map });
      invalidateSummary(it);
      // Naming a voice changes who said what, so the summary and its action
      // items are now wrong. Rewrite them without waiting for the topic to be
      // collapsed.
      scheduleSummarize(it);
    });
  });
}

// Several longer excerpts per voice, collapsed under the row: one quote of a
// few words is rarely enough to tell who is speaking. With a recording id each
// excerpt gets a play button that fetches just that stretch of audio.
function speakerSamplesHtml(st, recId){
  var list=st.samples||[];
  if(!list.length) return '';
  return '<details class="spk-more"><summary>'+list.length+' sample'+(list.length===1?'':'s')+' of '+esc(st.label)+'</summary>'
    +'<ol class="spk-excerpts">'
    + list.map(function(x){
        var play = recId
          ? '<button type="button" class="btn-sm spk-play" data-rec="'+recId+'" data-start="'+x.start+'" data-end="'+x.end+'" title="Play this clip">&#9654;</button>'
          : '';
        return '<li>'+play+'<span class="spk-at">'+fmtClock(x.start)+'</span> '+esc(x.text)+'</li>';
      }).join('')
    +'</ol></details>';
}

// One player for every sample button on the page. A second click on the
// playing clip stops it.
// ── Mini player ─────────────────────────────────────────────────────────────
// Whatever is playing — a part of the minutes, a topic, a chat clip or a voice
// sample — gets the same small player in the bottom-right corner: play/pause,
// back and forward 15 seconds, stop, a seek bar, speed and volume.
// Each clip tells the player where it starts and ends on the recording, where
// it is now and how to go somewhere else: a clip cut as it streams has no
// length of its own for the bar to go by.
var mp={ audio:null, onStop:null, tl:null, dragging:false };
var MP_SKIP=15, MP_SPEEDS=[1, 1.25, 1.5, 2];
function miniPlayerEl(){
  var el=document.getElementById('mini-player');
  if(el) return el;
  el=document.createElement('div');
  el.id='mini-player'; el.className='mini-player'; el.hidden=true;
  el.setAttribute('role','region'); el.setAttribute('aria-label','Audio player');
  el.innerHTML='<div class="mp-top"><span class="mp-label" id="mp-label"></span>'
    +'<button type="button" class="mp-btn mp-close" id="mp-stop" title="Stop" aria-label="Stop">&#9632;</button></div>'
    +'<input type="range" class="mp-seek" id="mp-seek" min="0" max="1000" value="0" aria-label="Position">'
    +'<div class="mp-row">'
    +'<button type="button" class="mp-btn" id="mp-back" title="Back '+MP_SKIP+' seconds" aria-label="Back '+MP_SKIP+' seconds">&#8634; '+MP_SKIP+'</button>'
    +'<button type="button" class="mp-btn mp-main" id="mp-toggle" title="Pause" aria-label="Pause">&#10074;&#10074;</button>'
    +'<button type="button" class="mp-btn" id="mp-fwd" title="Forward '+MP_SKIP+' seconds" aria-label="Forward '+MP_SKIP+' seconds">'+MP_SKIP+' &#8635;</button>'
    +'<span class="mp-time" id="mp-time"></span>'
    +'<button type="button" class="mp-btn" id="mp-speed" title="Speed">1&times;</button>'
    +'<input type="range" class="mp-volume" id="mp-volume" min="0" max="1" step="0.05" value="1" aria-label="Volume" title="Volume">'
    +'</div>';
  document.body.appendChild(el);
  var a=function(){ return mp.audio; };
  el.querySelector('#mp-toggle').addEventListener('click', function(){
    var au=a(); if(!au) return;
    if(au.paused){ var p=au.play(); if(p && p['catch']) p['catch'](function(){}); } else au.pause();
    miniPlayerUpdate();
  });
  var skip=function(d){ if(!mp.tl) return; miniPlayerSeek(mp.tl.now()+d); };
  el.querySelector('#mp-back').addEventListener('click', function(){ skip(-MP_SKIP); });
  el.querySelector('#mp-fwd').addEventListener('click', function(){ skip(MP_SKIP); });
  el.querySelector('#mp-stop').addEventListener('click', function(){ if(mp.onStop) mp.onStop(); else miniPlayerHide(); });
  el.querySelector('#mp-volume').addEventListener('input', function(){ var au=a(); if(au) au.volume=Number(this.value); });
  // While dragging, the time shows where it will go; letting go goes there.
  var seekTo=function(v){ return mp.tl ? mp.tl.start+Number(v)/1000*(mp.tl.end-mp.tl.start) : 0; };
  el.querySelector('#mp-seek').addEventListener('input', function(){
    mp.dragging=true; miniPlayerTime(seekTo(this.value));
  });
  el.querySelector('#mp-seek').addEventListener('change', function(){
    mp.dragging=false; miniPlayerSeek(seekTo(this.value));
  });
  el.querySelector('#mp-speed').addEventListener('click', function(){
    var au=a(); if(!au) return;
    var i=MP_SPEEDS.indexOf(au.playbackRate||1); au.playbackRate=MP_SPEEDS[(i+1)%MP_SPEEDS.length];
    this.innerHTML=au.playbackRate+'&times;';
  });
  return el;
}
// tl: { start, end } in recording seconds, now() where playback is, seek(t).
function miniPlayerShow(audio, label, onStop, tl){
  var el=miniPlayerEl();
  mp.audio=audio; mp.onStop=onStop; mp.tl=tl; mp.dragging=false;
  if(!audio._mp){
    audio._mp=true;
    ['timeupdate','play','pause','loadedmetadata','durationchange'].forEach(function(ev){
      audio.addEventListener(ev, function(){ if(mp.audio===audio) miniPlayerUpdate(); });
    });
  }
  el.querySelector('#mp-label').textContent=label||'Playing';
  var vol=el.querySelector('#mp-volume'); if(typeof audio.volume==='number') vol.value=audio.volume;
  el.querySelector('#mp-speed').innerHTML=(audio.playbackRate||1)+'&times;';
  el.hidden=false;
  document.body.classList.add('has-mini-player');
  miniPlayerUpdate();
  queueFitChat();
}
function miniPlayerHide(audio){
  if(audio && mp.audio!==audio) return;
  var el=document.getElementById('mini-player'); if(el) el.hidden=true;
  document.body.classList.remove('has-mini-player');
  mp.audio=null; mp.onStop=null; mp.tl=null;
  queueFitChat();
}
function miniPlayerUpdate(){
  var el=document.getElementById('mini-player'), au=mp.audio; if(!el || !au) return;
  var t=el.querySelector('#mp-toggle');
  t.innerHTML = au.paused ? '&#9654;' : '&#10074;&#10074;';
  t.title = t.getAttribute('aria-label') ? (au.paused ? 'Play' : 'Pause') : '';
  t.setAttribute('aria-label', au.paused ? 'Play' : 'Pause');
  if(!mp.tl || mp.dragging) return;
  var t=mp.tl.now(), len=mp.tl.end-mp.tl.start;
  miniPlayerTime(t);
  el.querySelector('#mp-seek').value = len>0 ? Math.round(Math.max(0, Math.min(1, (t-mp.tl.start)/len))*1000) : 0;
}
// "elapsed / length" of the clip.
function miniPlayerTime(t){
  var el=document.getElementById('mini-player'); if(!el || !mp.tl) return;
  var len=Math.max(0, mp.tl.end-mp.tl.start);
  el.querySelector('#mp-time').textContent=fmtSpanTime(Math.max(0, Math.min(len, t-mp.tl.start)))+' / '+fmtSpanTime(len);
}
function miniPlayerSeek(t){
  if(!mp.tl) return;
  mp.tl.seek(Math.max(mp.tl.start, Math.min(mp.tl.end-0.5, t)));
  miniPlayerUpdate();
}
// The end of what has loaded, in the audio's own seconds; null when the
// element can't say.
function bufferedEnd(au){
  var b=au.buffered;
  return b && b.length ? b.end(b.length-1) : null;
}
// What a play button belongs to, for the player's label.
function audioLabel(btn){
  var box=btn.closest('h1,h2,h3,h4,li,p,.chat-card,.ihead,.voice-card,.spk-row,.spk-excerpts li');
  // A topic row or chat card: its title, not every badge in it.
  var named=box && box.querySelector('.ititle, .chat-card b, .spk-tag');
  var text=(named ? (box.querySelector('.inum') ? box.querySelector('.inum').textContent+'. ' : '')+named.textContent
    : box ? box.textContent : btn.title||'').replace(/[▶■…]/g,'').replace(/\d+:\d{2}(?::\d{2})?\s*[–-]\s*\d+:\d{2}(?::\d{2})?/g,'')
    .replace(/\s+/g,' ').trim();
  return text.length>70 ? text.slice(0,68)+'…' : text;
}

var samplePlayer=null, samplePlayingBtn=null;
function stopSample(){
  if(samplePlayer){ try { samplePlayer.pause(); } catch(e){} miniPlayerHide(samplePlayer); }
  if(samplePlayingBtn){ samplePlayingBtn.innerHTML='&#9654;'; samplePlayingBtn=null; }
}
document.addEventListener('click', function(e){
  var btn=e.target && e.target.closest ? e.target.closest('.spk-play') : null;
  if(!btn) return;
  e.preventDefault();
  if(samplePlayingBtn===btn){ stopSample(); return; }
  stopSample(); stopSection();
  if(!samplePlayer){
    samplePlayer=new Audio();
    samplePlayer.addEventListener('ended', stopSample);
  }
  // Pad the turn slightly: diarization boundaries clip the first syllable.
  var start=Math.max(0, Number(btn.getAttribute('data-start'))-0.3);
  var end=Math.min(Number(btn.getAttribute('data-end'))+0.3, start+45);
  samplePlayer.src='/api/meeting-recordings/'+btn.getAttribute('data-rec')+'/clip?start='+start.toFixed(2)+'&end='+end.toFixed(2);
  samplePlayingBtn=btn;
  btn.innerHTML='&#9632;';
  var p=samplePlayer.play();
  if(p && p['catch']) p['catch'](function(){ if(samplePlayingBtn===btn) stopSample(); });
  var au=samplePlayer;
  miniPlayerShow(au, 'Voice sample: '+audioLabel(btn), stopSample, { start:start, end:end,
    now:function(){ return start+(au.currentTime||0); },
    seek:function(t){ au.currentTime=t-start; } });
});

// Meeting-wide speaker naming: one set of voices for the whole recording.
// Saving rewrites every meeting-sourced topic's transcript server-side.
// Each name is saved the moment it is chosen, one save at a time and in
// order. Until the saves land, the panel draws from the names chosen
// (mspkWanted), so a redraw (a summary landing, say) never undoes one.
var mspkWanted=null, mspkPending=0, mspkChain=Promise.resolve(), mspkMeetingId=null;
window.addEventListener('beforeunload', function(e){ if(mspkPending>0){ e.preventDefault(); e.returnValue=''; } });

function meetingSpeakerMap(){
  if(mspkPending>0 && state.meeting && mspkMeetingId===state.meeting.id && mspkWanted) return mspkWanted;
  return (state.meeting && state.meeting.speaker_map)||{};
}

function nameMeetingSpeaker(spk, name){
  var mid=state.meeting.id;
  var before=meetingSpeakerMap()[spk]||'';
  var map=JSON.parse(JSON.stringify(meetingSpeakerMap()));
  if(name) map[spk]=name; else delete map[spk];
  mspkWanted=map; mspkMeetingId=mid; mspkPending++;
  msg('mspk-msg','','');
  renderMeetingSpeakerPanel();
  mspkChain=mspkChain.then(function(){
    return flushReportSave().then(function(){
      return api('/api/meetings/'+mid+'/speaker-map', { method:'PUT', body:{ speakerMap:map } });
    });
  }).then(function(res){
    if(res && res.ok) return { ok:true };
    return { ok:false, error:(res && res.error)||'Could not save.' };
  }, function(e){ return { ok:false, error:e.message }; }).then(function(r){
    mspkPending--;
    var here=state.meeting && state.meeting.id===mid;
    if(!r.ok){
      // Put back this one choice, unless it has been changed again since.
      if(mspkWanted && (mspkWanted[spk]||'')===(name||'')){
        if(before) mspkWanted[spk]=before; else delete mspkWanted[spk];
      }
      if(here){ msg('mspk-msg','err','Could not save '+(name||'that change')+': '+r.error); renderMeetingSpeakerPanel(); }
      return;
    }
    // The server now holds exactly this map.
    if(here) state.meeting.speaker_map=map;
    if(mspkPending>0 || !here) return;
    // All saved: pull the relabelled transcripts.
    return api('/api/meetings/'+mid).then(function(det){
      if(mspkPending>0 || !state.meeting || state.meeting.id!==mid) return;
      if(det.ok){
        adoptMeeting(det.meeting);
        state.meetingRecordings=det.meetingRecordings||[];
        state.meetingSpeakerStats=det.meetingSpeakerStats||[];
        state.voiceMatches=det.voiceMatches||[];
        state.attendeeIds=det.attendeeIds;
        syncItems(det.items);
      }
      mspkWanted=null;
      renderMeetingSpeakerPanel();
      // With minutes, the server corrected them in place. Without, the topics
      // these voices spoke in get new summaries once the naming pauses.
      msg('mspk-msg','ok', state.meeting && state.meeting.report_generated_at
        ? 'Saved. Transcripts, summaries, action items and the minutes are updated.'
        : 'Saved. Transcripts are updated; summaries of the topics these voices spoke in are rewritten two minutes after the last change.');
      startPolling();
    });
  });
}

// Whom a voice sounds like, from voices learned in earlier meetings: a quiet
// "recognised" mark when the name on it agrees, a one-tap suggestion when not.
function voiceMatchHtml(speaker, cur, busy){
  var m=(state.voiceMatches||[]).filter(function(x){ return x.speaker===speaker; })[0];
  if(!m) return '';
  var pct=Math.round(m.score*100);
  if(cur && cur.trim().toLowerCase()===m.name.trim().toLowerCase()){
    return '<div class="voice-match agree" title="Matched to this person’s voice from earlier meetings">&#10003; Recognised by voice</div>';
  }
  return '<div class="voice-match">Sounds like <strong>'+esc(m.name)+'</strong> <span class="voice-time">(from earlier meetings)</span>'
    +(readOnly()||busy ? '' : ' <button class="btn-sm" data-voice-use="'+esc(speaker)+'" data-voice-name="'+esc(m.name)+'">Use '+esc(m.name)+'</button>')
    +'</div>';
}

function renderMeetingSpeakerPanel(){
  var el=document.getElementById('meeting-speakers'); if(!el) return;
  var stats=state.meetingSpeakerStats||[];
  if(!stats.length){
    el.innerHTML='<div class="card"><div class="ct">Name the voices</div><div class="empty-hint">'
      +(meetingProcessing() ? 'The recording is being typed up. The voices in it will appear here when it’s done.'
        : 'After you record the meeting (3. Record) and it’s typed up, each voice in it appears here for you to name.')
      +'</div></div>';
    el._order=null;
    return;
  }
  var map=meetingSpeakerMap();
  // Samples are on the processed recording's timeline, so they can be played.
  var recs=state.meetingRecordings||[];
  var recId=recs.length ? recs[recs.length-1].id : null;
  var opts=speakerOptions;
  var busy=meetingProcessing();
  // Kept in the order they were first drawn while naming, so a row doesn't
  // jump away the moment it is named; unnamed voices first otherwise.
  var ordered=stats.filter(function(st){ return !map[st.speaker]; }).concat(stats.filter(function(st){ return !!map[st.speaker]; }));
  if(el._order && el._order.length===stats.length && (mspkPending>0 || el.contains(document.activeElement))){
    var by={}; stats.forEach(function(st){ by[st.speaker]=st; });
    var kept=el._order.map(function(k){ return by[k]; }).filter(Boolean);
    if(kept.length===stats.length) ordered=kept;
  }
  el._order=ordered.map(function(st){ return st.speaker; });
  var mins=function(sec){ var m=Math.round(sec/60); return m<1 ? 'under a minute' : m+' min'; };
  var saving=mspkPending>0 && state.meeting && mspkMeetingId===state.meeting.id;
  var keepMsg=document.getElementById('mspk-msg');
  keepMsg=keepMsg ? keepMsg.innerHTML : '';
  el.innerHTML='<div class="card"><div class="ct">Name the voices</div>'
    +'<div class="hint" style="margin-bottom:10px">For each voice, press ▶ to hear it, then choose who it is. Each name saves as soon as you choose it, and every topic updates.'
    +(saving ? ' <span class="mspk-saving"><span class="spin" style="border-top-color:var(--navy)"></span> Saving&hellip;</span>' : '')
    +'</div>'
    +'<div id="mspk-msg">'+keepMsg+'</div>'
    +'<div class="voice-cards">'
    + ordered.map(function(st){
        var cur=map[st.speaker]||'';
        return '<div class="voice-card spk-row'+(cur?'':' unnamed')+'">'
          +'<div class="voice-head"><span class="spk-tag">'+esc(st.label)+'</span>'
          +'<span class="voice-time">spoke for '+mins(st.seconds||0)+'</span>'
          +(cur?'':'<span class="chip warn-chip">needs a name</span>')+'<span style="flex:1"></span>'
          +'<select data-mspk="'+esc(st.speaker)+'" aria-label="Who is '+esc(st.label)+'?"'+(busy?' disabled':'')+'>'+opts(cur)+'</select></div>'
          +voiceMatchHtml(st.speaker, cur, busy)
          +(st.sample?'<div class="spk-sample">&ldquo;'+esc(st.sample)+'&rdquo;</div>':'')
          +speakerSamplesHtml(st, recId)
          +'</div>';
      }).join('')
    +'</div>'
    +'<div class="hint">Someone not in the list? Mark them present under 2. Attendance (or add them as a guest), and they appear here.</div></div>';
  el.querySelectorAll('select[data-mspk]').forEach(function(sel){
    sel.addEventListener('change', function(){
      if(meetingProcessing()) return;
      nameMeetingSpeaker(sel.getAttribute('data-mspk'), sel.value);
    });
  });
  el.querySelectorAll('[data-voice-use]').forEach(function(btn){
    btn.addEventListener('click', function(){
      if(meetingProcessing()) return;
      nameMeetingSpeaker(btn.getAttribute('data-voice-use'), btn.getAttribute('data-voice-name'));
    });
  });
  renderMeetingNav();
}

// Every recording ever attached to this item. They are kept for the life of
// the meeting, so the original audio is always downloadable, and any of them
// can be sent through transcription again via "Transcribe again".
function renderRecordings(it){
  var el=document.getElementById('rec-'+it.id); if(!el) return;
  var recs=it.recordings||[];
  if(!recs.length){ el.innerHTML=''; return; }
  el.innerHTML='<div class="sublbl">Recordings</div><ul class="rec-list">'
    + recs.map(function(r){
        var size=r.byte_size ? (Math.round(r.byte_size/1024/102.4)/10)+' MB' : '';
        return '<li><span class="rec-name">'+esc(r.file_name||('recording '+r.id))+'</span>'
          +(size?'<span class="rec-size">'+esc(size)+'</span>':'')
          +'<a class="btn-sm" href="/api/recordings/'+r.id+'/download">Download</a>'
          +'<button class="btn-sm" data-retry="'+it.id+'" data-rec-id="'+r.id+'">Transcribe again</button></li>';
      }).join('')
    + '</ul>';
  el.querySelectorAll('[data-retry]').forEach(function(b){
    b.addEventListener('click', function(){
      if(!confirm('Type up this recording again? The transcript and the speaker names chosen for this topic are replaced.')) return;
      api('/api/items/'+it.id+'/retranscribe', { method:'POST', body:{ recordingId: Number(b.getAttribute('data-rec-id')) } })
        .then(function(res){
          if(!res.ok){ msg('imsg-'+it.id,'err',res.error); return; }
          it.transcribe_status='queued'; it.transcribe_error='';
          refreshItemView(it);
          startPolling();
        }).catch(function(e){ msg('imsg-'+it.id,'err',e.message); });
    });
  });
}

function renderPresenterChips(it){
  var el=document.getElementById('pres-'+it.id); if(!el) return;
  var attendees=state.attendeeIds.map(function(id){ return state.peopleById[id]; }).filter(Boolean);
  var guests=state.guests||[];
  if(!it.guest_presenter_ids) it.guest_presenter_ids=[];
  if(!attendees.length && !guests.length){ el.innerHTML='<span class="empty-hint">Mark who is here under <a href="#" data-goto-sec="people">2. Attendance</a> first; then you can choose who presented.</span>'; return; }
  // Guests first, in their own group, so a visiting speaker is easy to find.
  var html='';
  if(guests.length){
    html+='<div class="pres-group"><div class="pres-group-lbl">Guests</div><div class="chips">'
      +guests.map(function(g){
        var on=it.guest_presenter_ids.indexOf(g.id)>=0;
        return '<button type="button" class="chip pres guest-pres'+(on?' on':'')+'" data-pg="'+g.id+'" aria-pressed="'+on+'">'+esc(g.name)
          +(g.title?' <span class="guest-title">'+esc(g.title)+'</span>':'')+'</button>';
      }).join('')+'</div></div>';
  }
  html+='<div class="pres-group">'+(guests.length?'<div class="pres-group-lbl">Attendees</div>':'')+'<div class="chips">'
    +(attendees.length ? attendees.map(function(p){
      var on=it.presenter_ids.indexOf(p.id)>=0;
      return '<button type="button" class="chip pres'+(on?' on':'')+'" data-pp="'+p.id+'" aria-pressed="'+on+'">'+esc(p.name)+'</button>';
    }).join('') : '<span class="chip empty-hint">No attendees selected.</span>')+'</div></div>';
  el.innerHTML=html;
  el.querySelectorAll('.chip[data-pp]').forEach(function(c){
    c.addEventListener('click', function(){
      var pid=Number(c.getAttribute('data-pp'));
      var i=it.presenter_ids.indexOf(pid);
      if(i>=0) it.presenter_ids.splice(i,1); else it.presenter_ids.push(pid);
      saveItemField(it, { presenterIds: it.presenter_ids }).then(refreshReportSoon);
      renderPresenterChips(it);
    });
  });
  el.querySelectorAll('.chip[data-pg]').forEach(function(c){
    c.addEventListener('click', function(){
      var gid=Number(c.getAttribute('data-pg'));
      var i=it.guest_presenter_ids.indexOf(gid);
      if(i>=0) it.guest_presenter_ids.splice(i,1); else it.guest_presenter_ids.push(gid);
      saveItemField(it, { guestPresenterIds: it.guest_presenter_ids }).then(refreshReportSoon);
      renderPresenterChips(it);
    });
  });
  var hp=document.getElementById('ipres-'+it.id); if(hp) hp.textContent=presenterLine(it);
}

function saveItemField(it, fields){
  return api('/api/items/'+it.id, { method:'PATCH', body:fields }).then(function(res){
    // A refusal (other than "someone else is editing", which has its banner)
    // is shown on the topic rather than lost.
    if(res && !res.ok && !res.locked) msg('imsg-'+it.id, 'err', res.error||'Could not save.');
    return res;
  });
}

function removeItem(it){
  // A topic's recordings are deleted with it, for good: that earns the
  // type-DELETE gate. An empty topic just needs a plain yes.
  var recs=(it.recordings||[]).length;
  if(!recs){
    if(confirm('Remove the topic "'+it.title+'"? Its notes and summary are removed too.')) deleteItem(it);
    return;
  }
  openModal({
    title: 'Remove this topic?',
    fields: [],
    danger: {
      label: 'Remove topic',
      hint: 'Removing “'+it.title+'” also deletes its notes, transcript, summary and '
        +recs+' recording'+(recs===1?'':'s')+'. This cannot be undone.',
      onConfirm: function(done){ done(null); deleteItem(it); }
    }
  });
}
function deleteItem(it){
  // Only drop it from the list once the server confirms; otherwise the item
  // silently reappears on the next load and the failure is never reported.
  api('/api/items/'+it.id, { method:'DELETE' }).then(function(res){
    if(!res || !res.ok){ msg('imsg-'+it.id,'err',(res && res.error) || 'Could not remove the item.'); return; }
    state.items=state.items.filter(function(x){ return x.id!==it.id; });
    renderItems();
    refreshReportSoon();
  })['catch'](function(e){ msg('imsg-'+it.id,'err',e.message); });
}

// ── Recording → diarized transcription ──────────────────────────────────────
// Record the agenda item with MediaRecorder. Like the whole-meeting recorder,
// ~20s chunks upload as they are produced, so a long topic never hits the
// upload size limit; on stop it is queued for the self-hosted Whisper service,
// which transcribes AND labels who is speaking.
var activeRec = null; // { it, btn, mr, stream, recordingId, chain, failedChunk }

// What to tell her when the browser won't hand over the microphone, by the
// error's name, instead of the browser's own wording.
function micErrorText(e){
  var n=(e && e.name)||'';
  if(n==='NotAllowedError' || n==='SecurityError')
    return 'The browser blocked the microphone. Click the icon to the left of the web address, allow the microphone, then try again.';
  if(n==='NotFoundError' || n==='OverconstrainedError')
    return 'No microphone was found. Plug one in (or check it’s switched on), then try again.';
  if(n==='NotReadableError' || n==='AbortError')
    return 'The microphone is being used by another program (Zoom, Teams, etc.). Close it there, then try again.';
  return 'The microphone couldn’t be started. Check it’s plugged in, then try again.';
}

function pickMime(){
  var opts=['audio/webm;codecs=opus','audio/webm','audio/mp4','audio/ogg'];
  for(var i=0;i<opts.length;i++){ if(window.MediaRecorder && MediaRecorder.isTypeSupported(opts[i])) return opts[i]; }
  return '';
}

// ── Keep the screen awake while recording ───────────────────────────────────
// A laptop or tablet that sleeps mid-meeting suspends the page and with it the
// MediaRecorder. Hold a Screen Wake Lock while either recorder runs. Browsers
// drop the lock whenever the tab is hidden, so re-request it on return.
var wakeLock=null, wakeLockPending=false;

function recordingInProgress(){ return !!(activeRec || meetingRec); }

function syncWakeLock(){
  if(recordingInProgress()){
    if(wakeLock || wakeLockPending || !navigator.wakeLock || document.visibilityState!=='visible') return;
    wakeLockPending=true;
    navigator.wakeLock.request('screen').then(function(l){
      wakeLockPending=false;
      wakeLock=l;
      l.addEventListener('release', function(){ if(wakeLock===l) wakeLock=null; });
      // Recording may have stopped while the request was in flight.
      if(!recordingInProgress()) syncWakeLock();
    })['catch'](function(){ wakeLockPending=false; });
  } else if(wakeLock){
    var l=wakeLock; wakeLock=null;
    try { l.release()['catch'](function(){}); } catch(e){}
  }
}
document.addEventListener('visibilitychange', syncWakeLock);

function toggleRecording(it, btn){
  if(activeRec && activeRec.it.id===it.id){ stopRecording(); return; }
  if(activeRec){ stopRecording(); }
  var rs=document.getElementById('recstat-'+it.id);
  // Defence in depth: the controls are hidden during a whole-meeting recording,
  // but there is only one microphone, so never start a second capture.
  if(meetingRec){
    rs.innerHTML='<span style="color:var(--rej-fg)">'
      +(meetingRecordingActive()
          ? 'The meeting recording is capturing this topic already.'
          : 'A recording of &ldquo;'+esc(meetingRec.title||'another meeting')+'&rdquo; is running — stop it first.')
      +'</span>';
    return;
  }
  if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder){
    rs.innerHTML='<span style="color:var(--rej-fg)">This browser cannot record audio. Upload a recording instead.</span>';
    return;
  }
  rs.textContent='Starting microphone…';
  navigator.mediaDevices.getUserMedia({ audio:{ channelCount:1, echoCancellation:true, noiseSuppression:true } })
    .then(function(stream){
      var mime=pickMime();
      function startFailed(message){
        try { stream.getTracks().forEach(function(t){ t.stop(); }); } catch(e){}
        rs.innerHTML='<span style="color:var(--rej-fg)">'+esc(message)+'</span>';
      }
      api('/api/items/'+it.id+'/recordings/start', { method:'POST', body:{ mimeType: mime||'audio/webm' } })
        .then(function(res){
          if(!res.ok){ startFailed(res.error||'Could not start the recording.'); return; }
          var mr=new MediaRecorder(stream, mime?{ mimeType:mime }:undefined);
          var r={ it:it, btn:btn, mr:mr, stream:stream, recordingId:res.recordingId, chain:Promise.resolve(), failedChunk:null };
          mr.ondataavailable=function(e){ if(e.data && e.data.size) uploadTopicChunk(r, e.data); };
          mr.onstop=function(){
            try { stream.getTracks().forEach(function(t){ t.stop(); }); } catch(e){}
            finishTopicRecording(r);
          };
          activeRec=r;
          mr.start(20000);
          syncWakeLock();
          btn.innerHTML='<span class="rec-dot"></span> Stop &amp; transcribe';
          rs.innerHTML='<span class="rec-dot"></span> Recording…';
        })['catch'](function(e){ startFailed(e.message); });
    })
    .catch(function(e){ rs.innerHTML='<span style="color:var(--rej-fg)">'+esc(micErrorText(e))+'</span>'; });
}

function sendTopicChunk(r, blob){
  var fd=new FormData(); fd.append('file', blob, 'chunk.webm');
  return apiForm('/api/items/'+r.it.id+'/recordings/'+r.recordingId+'/chunk', fd).then(function(res){
    if(!res.ok) throw new Error(res.error||'Chunk upload failed');
  });
}

// Strictly ordered by the promise chain; a chunk that fails twice is carried
// forward onto the next one, which preserves the order of the audio.
function uploadTopicChunk(r, blob){
  r.chain = r.chain.then(function(){
    var payload = r.failedChunk ? new Blob([r.failedChunk, blob], { type: blob.type||'audio/webm' }) : blob;
    r.failedChunk = null;
    return sendTopicChunk(r, payload)['catch'](function(){
      return new Promise(function(ok){ setTimeout(ok, 2000); }).then(function(){ return sendTopicChunk(r, payload); });
    })['catch'](function(){ r.failedChunk = payload; });
  });
}

// After the last chunk is in, queue the recording for transcription.
var topicRecFinishing=0; // topic recordings still uploading their last chunks
function finishTopicRecording(r){
  var it=r.it;
  topicRecFinishing++;
  var settled=false;
  var settle=function(){ if(!settled){ settled=true; topicRecFinishing--; } };
  var rs=function(){ return document.getElementById('recstat-'+it.id); };
  var show=function(html){ var el=rs(); if(el) el.innerHTML=html; };
  var fail=function(text){ show('<span style="color:var(--rej-fg)">'+esc(text)+'</span>'); };
  var lost=false;
  show('<span class="spin" style="border-top-color:var(--navy)"></span> Uploading audio&hellip;');
  r.chain.then(function(){
    if(r.failedChunk) return sendTopicChunk(r, r.failedChunk)['catch'](function(){ lost=true; });
  }).then(function(){
    return api('/api/items/'+it.id+'/recordings/'+r.recordingId+'/finish', { method:'POST' });
  }).then(function(res){
    settle();
    if(!res.ok){ fail(res.error||'Could not queue the transcription.'); return; }
    it.transcribe_status='queued'; it.transcribe_error='';
    refreshItemView(it);
    if(lost) fail('Some of the end of this recording could not be uploaded; the rest is being typed up.');
    startPolling();
  })['catch'](function(e){ settle(); fail(e.message); });
}

function stopRecording(){
  if(!activeRec) return;
  var r=activeRec; activeRec=null;
  syncWakeLock();
  if(r.btn) r.btn.innerHTML='● Record';
  try { if(r.mr.state!=='inactive') r.mr.stop(); } catch(e){
    try { r.stream.getTracks().forEach(function(t){ t.stop(); }); } catch(e2){}
  }
}

// Hand a recorded/selected audio blob to the server and return immediately.
// The serial queue does the work; the status poll reports progress, so the
// user can move straight on to the next topic.
function transcribeBlob(it, blob, mime){
  var rs=document.getElementById('recstat-'+it.id);
  if(!blob || !blob.size){ if(rs) rs.innerHTML='<span style="color:var(--rej-fg)">No audio captured.</span>'; return; }
  if(rs) rs.innerHTML='<span class="spin" style="border-top-color:var(--navy)"></span> Uploading audio&hellip;';
  var ext=(mime||'').indexOf('mp4')>=0?'m4a':(mime||'').indexOf('ogg')>=0?'ogg':'webm';
  var fd=new FormData(); fd.append('file', blob, 'item-'+it.id+'.'+ext);
  apiForm('/api/items/'+it.id+'/transcribe', fd).then(function(res){
    if(!res.ok){ if(rs) rs.innerHTML='<span style="color:var(--rej-fg)">'+esc(res.error)+'</span>'; return; }
    it.transcribe_status='queued'; it.transcribe_error='';
    refreshItemView(it);
    startPolling();
  }).catch(function(e){ if(rs) rs.innerHTML='<span style="color:var(--rej-fg)">'+esc(e.message)+'</span>'; });
}

// ── Audio file upload → same transcription path ─────────────────────────────
function uploadAudio(it, input){
  if(!input.files.length) return;
  var f=input.files[0]; input.value='';
  // The control is hidden during a whole-meeting recording; refuse anyway so a
  // stray upload cannot land a second transcript on a topic being captured.
  if(meetingRecordingActive()){
    var rs=document.getElementById('recstat-'+it.id);
    if(rs) rs.innerHTML='<span style="color:var(--rej-fg)">The meeting recording is capturing this topic already.</span>';
    return;
  }
  transcribeBlob(it, f, f.type);
}

// ── Whole-meeting recording ─────────────────────────────────────────────────
// One MediaRecorder for the entire meeting. ~20s chunks upload as they are
// produced (strictly ordered by a promise chain), so a crash loses seconds,
// not the meeting. Topic clicks lay down markers; processing segments by them.
var meetingRec=null; // {meetingId, recordingId, title, topic, mr, stream, t0, chain, failedChunk, timer}
var meetingRecStarting=false; // true only during the getUserMedia→POST /recording/start window
// One player for the play buttons in the minutes, separate from the speaker
// samples; starting either stops the other. The server cuts the section as it
// streams, so the button shows it is loading until audio actually plays.
// The server cuts at most SECTION_PART_SECONDS at a time (MAX_SECTION_SECONDS
// in chunking.ts); a longer section plays on through successive parts.
var SECTION_PART_SECONDS=1800;
var sectionPlayer=null, sectionPlayingBtn=null, sectionUrl='', sectionPart=null;
function stopSection(){
  // Dropping the source (rather than src='', which raises an error event)
  // ends the download, so the server stops cutting.
  if(sectionPlayer){ try { sectionPlayer.pause(); sectionPlayer.removeAttribute('src'); sectionPlayer.load(); } catch(e){} miniPlayerHide(sectionPlayer); }
  sectionUrl=''; sectionPart=null;
  if(sectionPlayingBtn){ sectionPlayingBtn.innerHTML='&#9654;'; sectionPlayingBtn.classList.remove('loading'); sectionPlayingBtn=null; }
}
// The audio element can't say why it failed; ask the server for its message.
function sectionFailed(url){
  stopSection();
  api(url).then(function(res){
    msg('report-msg','err', (res && res.error) || 'That part of the recording could not be played.');
  });
}
document.addEventListener('click', function(e){
  var btn=e.target && e.target.closest ? e.target.closest('.sec-play') : null;
  if(!btn) return;
  e.preventDefault();
  if(sectionPlayingBtn===btn){ stopSection(); return; }
  stopSection(); stopSample();
  if(!sectionPlayer){
    sectionPlayer=new Audio();
    sectionPlayer.addEventListener('ended', function(){
      if(sectionPart && sectionPart.to < sectionPart.end) playSectionPart(sectionPart.to);
      else stopSection();
    });
    sectionPlayer.addEventListener('playing', function(){
      if(sectionPlayingBtn){ sectionPlayingBtn.classList.remove('loading'); sectionPlayingBtn.innerHTML='&#9632;'; }
    });
    sectionPlayer.addEventListener('error', function(){ if(sectionPlayingBtn && sectionUrl) sectionFailed(sectionUrl); });
  }
  sectionPart={
    base: (btn.getAttribute('data-src')==='i' ? '/api/recordings/' : '/api/meeting-recordings/')+btn.getAttribute('data-rec'),
    end: Number(btn.getAttribute('data-end')), to: 0
  };
  sectionPlayingBtn=btn;
  playSectionPart(Number(btn.getAttribute('data-start')));
  var au=sectionPlayer, part=sectionPart;
  miniPlayerShow(au, audioLabel(btn), stopSection, { start:Number(btn.getAttribute('data-start')), end:part.end,
    now:function(){ return part.from+(au.currentTime||0); },
    // Within what has loaded, move there; anywhere else, have the server cut
    // from that point.
    seek:function(t){
      var loaded=bufferedEnd(au), off=t-part.from;
      if(off>=0 && t<part.to && (loaded===null || off<=loaded)) au.currentTime=off;
      else playSectionPart(t);
    } });
});

function playSectionPart(from){
  var btn=sectionPlayingBtn, part=sectionPart;
  part.from=from;
  part.to=Math.min(part.end, from+SECTION_PART_SECONDS);
  var url=part.base+'/section?start='+from.toFixed(2)+'&end='+part.to.toFixed(2);
  sectionPlayer.src=url; sectionUrl=url;
  btn.classList.add('loading');
  btn.innerHTML='&#8230;';
  var p=sectionPlayer.play();
  if(p && p['catch']) p['catch'](function(){ if(sectionPlayingBtn===btn) sectionFailed(url); });
}

var meetingRecFinishing=false; // true from "Stop" until the server accepts the recording

function meetingElapsedSeconds(){ return meetingRec ? (performance.now()-meetingRec.t0)/1000 : 0; }
function fmtClock(s){ var m=Math.floor(s/60), r=Math.floor(s%60); return m+':'+(r<10?'0':'')+r; }

// True while the whole-meeting recorder is running for the meeting on screen.
// There is one microphone, so per-topic capture is meaningless during it.
function meetingRecordingActive(){
  return !!(meetingRec && state.meeting && meetingRec.meetingId===state.meeting.id);
}

// Swap each topic's Record / Upload audio controls for an explanatory note
// while the whole meeting is being recorded. Hiding the controls (rather than
// disabling them) keeps a single, unambiguous way to capture audio.
function syncItemRecControls(){
  var locked=meetingRecordingActive();
  (state.items||[]).forEach(function(it){
    var row=document.getElementById('recrow-'+it.id);
    var note=document.getElementById('reclock-'+it.id);
    if(row) row.hidden=locked;
    if(note) note.hidden=!locked;
  });
}

// ── Global recording banner ─────────────────────────────────────────────────
// The whole-meeting recorder keeps running when you scroll away or go back to
// the meetings list, so its status is rendered into a viewport-fixed banner
// driven by the recorder itself rather than by the detail view.
// The agenda item after the one the recording is filing under (the first one
// when none is yet). Null on the last.
function nextTopic(){
  var items=state.items||[];
  if(!meetingRec || !items.length) return null;
  if(!meetingRec.topicId) return items[0];
  for(var i=0;i<items.length-1;i++) if(items[i].id===meetingRec.topicId) return items[i+1];
  return null;
}

// Shown while a recording's audio can't reach the server. It keeps recording
// and catches up on its own; the danger is closing the page meanwhile.
var REC_OFFLINE='Connection lost — still recording. The audio will upload when the internet is back. Don’t close this page.';

function renderRecBanner(){
  var el=document.getElementById('rec-banner');
  if(!el) return;
  // Between "Stop" and the server accepting the recording the microphone is
  // already off, so the bar must stop claiming to record. It stays up, in a
  // neutral colour, only while audio is still being uploaded.
  if(!meetingRec && meetingRecFinishing){
    el.className='finishing';
    el.innerHTML='<span class="spin" style="border-top-color:var(--navy)"></span>'
      +'<span class="rb-title">Finishing upload&hellip;</span>'
      +'<span class="rb-topic">Keep this tab open until it completes.</span>';
    el.hidden=false;
    document.body.classList.add('has-rec-banner');
    return;
  }
  if(!meetingRec){
    el.hidden=true;
    el.className='';
    el.innerHTML='';
    document.body.classList.remove('has-rec-banner');
    return;
  }
  el.className='';
  var onThisMeeting = state.meeting && state.meeting.id===meetingRec.meetingId;
  // The console has its own bar.
  if(recConsoleOpen && onThisMeeting){
    el.hidden=true;
    document.body.classList.remove('has-rec-banner');
    return;
  }
  el.innerHTML='<span class="rec-dot"></span>'
    +'<span class="rb-title">Recording &middot; '+esc(meetingRec.title||'meeting')+'</span>'
    +'<span class="rb-clock">'+fmtClock(meetingElapsedSeconds())+'</span>'
    // Audio files under the most recently opened topic and keeps doing so until
    // another is opened — collapsing a topic lays down no marker.
    +(meetingRec.failedChunk
        ? '<span class="rb-topic rb-warn" role="alert">'+esc(REC_OFFLINE)+'</span>'
        : meetingRec.topic
        ? '<span class="rb-topic">Now discussing: '+esc(meetingRec.topic)+'</span>'
        : '<span class="rb-topic rb-warn">Tap the topic being discussed</span>')
    +'<span class="rb-actions">'
      +(onThisMeeting ? '<button class="btn-sm" id="rb-console">Note-taking screen</button> ' : '')
      +(onThisMeeting && nextTopic() ? '<button class="btn-sm" id="rb-next">Next topic &rsaquo;</button> ' : '')
      +(onThisMeeting ? '' : '<button class="btn-sm" id="rb-open">Open meeting</button> ')
      +'<button class="btn-sm rb-stop" id="rb-stop">■ Stop recording</button>'
    +'</span>';
  el.hidden=false;
  document.body.classList.add('has-rec-banner');
  var open=document.getElementById('rb-open');
  if(open) open.addEventListener('click', function(){ openMeeting(meetingRec.meetingId); });
  var con=document.getElementById('rb-console');
  if(con) con.addEventListener('click', openRecConsole);
  var next=document.getElementById('rb-next');
  if(next) next.addEventListener('click', function(){ var it=nextTopic(); if(it) showSection('agenda', it.id); });
  document.getElementById('rb-stop').addEventListener('click', function(){ if(confirmStopMeeting()) stopMeetingRecording(); });
}

// While recording: every topic as a big button. Tap the one being discussed and
// the audio from here on is filed under it (the same marker as opening it).
function renderRecTopics(){
  var el=document.getElementById('rec-topics'); if(!el) return;
  var here=meetingRec && state.meeting && meetingRec.meetingId===state.meeting.id;
  if(!here || !(state.items||[]).length){ el.innerHTML=''; return; }
  el.innerHTML='<div class="hint" style="margin:10px 0 6px">Tap the topic being discussed now:</div><div class="rec-topic-grid">'
    +state.items.map(function(it, i){
      return '<button type="button" class="rec-topic'+(meetingRec.topicId===it.id?' on':'')+'" data-rec-topic="'+it.id+'">'
        +'<span class="rec-topic-n">'+(i+1)+'</span> '+esc(it.title)+'</button>';
    }).join('')+'</div>';
  el.querySelectorAll('[data-rec-topic]').forEach(function(b){
    b.addEventListener('click', function(){ postTopicMarker(Number(b.getAttribute('data-rec-topic'))); renderRecTopics(); });
  });
}
// ── Recording console ───────────────────────────────────────────────────────
// While this meeting is recorded: a full-screen view with only the topics and
// the notes for the one being discussed. It opens when recording starts;
// "Full view" steps back to the whole page without stopping, and the
// recording bar brings it back.
var recConsoleOpen=false;
var rcItemId=null;    // the topic whose notes the console's box holds
var rcKey='';         // what the console was last built from
var rcSaveTimer=null;
var RC_SAVE_MS=1500;  // typing pause before the notes save

function rcItem(){ return (state.items||[]).filter(function(x){ return x.id===rcItemId; })[0]||null; }

function openRecConsole(){
  if(!meetingRecordingActive()) return;
  recConsoleOpen=true;
  // Audio before any topic is tapped files under the first one anyway, so
  // start there and its notes are ready to type into.
  if(!meetingRec.topicId && (state.items||[]).length) postTopicMarker(state.items[0].id);
  renderRecConsole();
  renderRecBanner();
  rcFocusNotes();
}
function closeRecConsole(){
  rcFlushNotes();
  recConsoleOpen=false;
  renderRecConsole();
  renderRecBanner();
}
function rcFocusNotes(){
  var ta=document.getElementById('rc-notes');
  if(ta && !ta.readOnly){ try { ta.focus(); } catch(e){} }
}

// Save a notes box onto its topic, the same way the topic's own Notes field
// does, and keep that field in step. The topic comes from the box itself: a
// box being replaced on a topic change still fires its blur, by which time
// rcItemId already names the next topic.
function rcFlushNotes(box){
  if(rcSaveTimer){ clearTimeout(rcSaveTimer); rcSaveTimer=null; }
  var ta=box && box.nodeType ? box : document.getElementById('rc-notes');
  var id=ta ? Number(ta.getAttribute('data-item')) : null;
  var it=(state.items||[]).filter(function(x){ return x.id===id; })[0];
  if(!ta || !it || ta.readOnly || ta.value===it.notes) return;
  var val=ta.value, before=it.notes;
  it.notes=val;
  var nt=document.getElementById('nt-'+it.id); if(nt){ nt.value=val; nt.defaultValue=val; }
  rcSaveStatus(it.id, 'Saving…');
  saveItemField(it, { notes: val }).then(function(res){
    if(res && res.ok){ rcSaveStatus(it.id, 'Saved'); return; }
    // Not saved: let the next pause or topic change try again.
    if(it.notes===val) it.notes=before;
    rcSaveStatus(it.id, 'Not saved'+(res && res.error ? ': '+res.error : ''), true);
  })['catch'](function(e){
    if(it.notes===val) it.notes=before;
    rcSaveStatus(it.id, 'Not saved: '+e.message, true);
  });
  invalidateSummary(it);
}
function rcSaveStatus(itemId, text, bad){
  var el=document.getElementById('rc-save');
  if(!el || rcItemId!==itemId) return;
  el.textContent=text;
  el.classList.toggle('bad', !!bad);
}

// Goes to a topic: from here on the audio files under it.
function rcGoTo(itemId){
  if(!meetingRec || meetingRec.topicId===itemId) return;
  postTopicMarker(itemId);
  rcFocusNotes();
}

// Called every second while recording: rebuilds only when the topic, the
// topic list or editing rights change, otherwise just moves the clock.
function renderRecConsole(){
  var el=document.getElementById('rec-console'); if(!el) return;
  if(recConsoleOpen && !meetingRecordingActive()){ rcFlushNotes(); recConsoleOpen=false; }
  if(!recConsoleOpen){
    if(!el.hidden){ el.hidden=true; el.innerHTML=''; document.body.classList.remove('rc-open'); }
    rcKey=''; rcItemId=null;
    return;
  }
  var items=state.items||[];
  var key=[meetingRec.topicId||'', readOnly()?1:0,
           items.map(function(it){ return it.id+':'+it.title+':'+presenterLine(it); }).join('|')].join('#');
  if(key!==rcKey){ rcFlushNotes(); rcKey=key; rcBuild(el, items, meetingRec.topicId||null); }
  var c=document.getElementById('rc-clock'); if(c) c.textContent=fmtClock(meetingElapsedSeconds());
  var net=document.getElementById('rc-net'); if(net) net.hidden=!meetingRec.failedChunk;
  el.hidden=false;
  document.body.classList.add('rc-open');
}

function rcBuild(el, items, topicId){
  // A rebuild of the same topic (say, editing rights changed) keeps what was typed.
  var prev=document.getElementById('rc-notes');
  var draft = prev && Number(prev.getAttribute('data-item'))===topicId ? prev.value : null;
  rcItemId=topicId;
  var it=rcItem(), ro=readOnly(), idx=items.indexOf(it);
  var next = idx>=0 && idx<items.length-1 ? items[idx+1] : null;
  var h='<div class="rc-bar"><span class="rec-dot"></span><span class="rc-rec">Recording</span>'
    +'<span class="rc-clock" id="rc-clock"></span>'
    +'<span class="rc-mtg">'+esc(meetingRec.title||'')+'</span>'
    +'<span class="rc-actions"><button type="button" class="btn-sm" id="rc-full" title="Leaves this screen; the recording carries on">Show the full page</button>'
    +'<button type="button" class="btn rc-stop" id="rc-stop">■ Stop recording</button></span></div>'
    +'<div class="rc-net alert alert-err" id="rc-net" role="alert"'+(meetingRec.failedChunk?'':' hidden')+'>'+esc(REC_OFFLINE)+'</div>';
  h+='<div class="rc-body"><nav class="rc-topics" aria-label="Topics"><div class="kicker rc-kicker">Topics</div>'
    +(items.length
      ? items.map(function(x, i){
          var on=x.id===topicId;
          return '<button type="button" class="rc-topic'+(on?' on':'')+'" data-rc-topic="'+x.id+'"'+(on?' aria-current="true"':'')+'>'
            +'<span class="rc-n">'+(i+1)+'</span><span class="rc-t">'+esc(x.title)+'</span></button>';
        }).join('')
      : '<div class="hint">This meeting has no topics, so the whole recording files under one.</div>')
    +'</nav><main class="rc-main">';
  if(it){
    var pres=presenterLine(it);
    h+='<div class="kicker">Now discussing &middot; '+(idx+1)+' of '+items.length+'</div>'
      +'<h2 class="rc-title">'+esc(it.title)+'</h2>'
      +(pres ? '<div class="rc-pres">'+esc(pres)+'</div>' : '')
      +'<div class="rc-label"><label for="rc-notes">Notes</label><span class="rc-save" id="rc-save"></span></div>'
      +'<textarea id="rc-notes" data-item="'+it.id+'"'+(ro?' readonly':'')
      +' placeholder="Motions, votes, decisions, anything the recording might miss">'+esc(draft!=null ? draft : it.notes)+'</textarea>'
      +'<div class="rc-foot"><span class="hint">'+(ro
          ? 'Someone else is editing this meeting, so notes are read-only. Tapping a topic still files the audio.'
          : 'Notes save as you type and go into this topic&rsquo;s summary.')+'</span>'
      +(next ? '<button type="button" class="btn btn-primary rc-next" id="rc-next">Next: '+esc(next.title)+' &rsaquo;</button>'
             : '<span class="hint">Last topic</span>')
      +'</div>';
  } else {
    h+='<div class="rc-empty">Recording. Notes are kept per topic, so add a topic on the full page (Show the full page) to take them.</div>';
  }
  h+='</main></div>';
  el.innerHTML=h;

  el.querySelectorAll('[data-rc-topic]').forEach(function(b){
    b.addEventListener('click', function(){ rcGoTo(Number(b.getAttribute('data-rc-topic'))); });
  });
  // On a phone the topics are a strip that scrolls; keep the current one in it.
  var on=el.querySelector('.rc-topic.on');
  if(on && on.scrollIntoView){ try { on.scrollIntoView({ block:'nearest', inline:'nearest' }); } catch(e){} }
  var nb=document.getElementById('rc-next');
  if(nb) nb.addEventListener('click', function(){ rcGoTo(next.id); });
  document.getElementById('rc-full').addEventListener('click', closeRecConsole);
  document.getElementById('rc-stop').addEventListener('click', function(){
    if(!confirmStopMeeting()) return;
    rcFlushNotes();
    stopMeetingRecording();
  });
  var ta=document.getElementById('rc-notes');
  if(ta){
    ta.addEventListener('input', function(){
      lockActivity=true;
      rcSaveStatus(rcItemId, '');
      if(rcSaveTimer) clearTimeout(rcSaveTimer);
      rcSaveTimer=setTimeout(rcFlushNotes, RC_SAVE_MS);
    });
    ta.addEventListener('blur', function(){ rcFlushNotes(ta); });
  }
}

// Every whole-meeting recording, with its length and the audio to download.
function renderRecHistory(){
  var el=document.getElementById('rec-history'); if(!el) return;
  var recs=state.meetingRecordings||[];
  if(!recs.length){ el.innerHTML='<div class="empty-hint">Nothing recorded yet. Press Start recording above when the meeting begins.</div>'; return; }
  var rs=(state.meeting||{}).recording_status;
  el.innerHTML=recs.map(function(r, i){
    var len = r.started_at && r.finished_at ? fmtSpanTime((new Date(r.finished_at)-new Date(r.started_at))/1000) : 'in progress';
    var last=i===recs.length-1;
    return '<div class="rec-hist-row"><span>'+esc(fmtDate(r.started_at))+'</span><span class="muted">'+esc(len)+'</span><span style="flex:1"></span>'
      +'<a href="/api/meeting-recordings/'+r.id+'/download">Download</a>'
      +(last && rs==='done' ? ' <button class="btn-sm" id="btn-mrec-reprocess">Type it up again…</button>' : '')+'</div>';
  }).join('');
  var rb=document.getElementById('btn-mrec-reprocess');
  if(rb) rb.addEventListener('click', function(){
    // Reprocessing rewrites every topic's transcript, speakers and summary from
    // the stored audio; the audio itself is untouched.
    if(!confirm('Type up the meeting recording again? This replaces every topic\'s transcript, voice names and summary. The recording itself is kept.')) return;
    reprocessMeetingRecording();
  });
}

function renderMeetingRecUi(){
  // Both of these must run even on the list view, where the meeting card below
  // does not exist: the recorder outlives the detail view.
  renderRecConsole();
  renderRecBanner();
  syncItemRecControls();
  renderRecTopics();
  renderRecHistory();
  renderNextStep();
  var b=document.getElementById('btn-meeting-rec');
  var st=document.getElementById('mrec-status');
  var ex=document.getElementById('mrec-extra');
  if(!b) return;
  if(meetingRec){
    if(!state.meeting || meetingRec.meetingId!==state.meeting.id){
      b.disabled=true;
      b.classList.remove('rec-live');
      b.textContent='Recording another meeting…';
      if(st) st.textContent='';
      if(ex) ex.innerHTML='';
      return;
    }
    b.disabled=false;
    b.innerHTML='■ Stop recording ('+fmtClock(meetingElapsedSeconds())+')';
    b.classList.add('rec-live');
    if(st) st.innerHTML='<span class="rec-dot"></span> Recording the whole meeting&hellip;';
    if(ex) ex.innerHTML='';
    return;
  }
  b.disabled = meetingProcessing();
  b.classList.remove('rec-live');
  b.textContent=b.getAttribute('data-default')||'● Start recording';
  if(st) st.textContent='';
  if(ex){
    var m=state.meeting||{};
    if(m.recording_status==='recording' && state.meetingRecordings && state.meetingRecordings.length){
      ex.innerHTML='<div class="hint">A recording was cut off (the page was closed or lost its connection) before it was typed up.</div>'
        +'<button class="btn-sm" id="btn-mrec-resume">Type up what was recorded</button>';
      document.getElementById('btn-mrec-resume').addEventListener('click', function(){
        var last=state.meetingRecordings[state.meetingRecordings.length-1];
        api('/api/meeting-recordings/'+last.id+'/finish', { method:'POST' }).then(function(res){
          if(!res.ok){ msg('mrec-msg','err',res.error||'Could not queue processing.'); return; }
          state.meeting.recording_status='queued';
          renderMeetingRecUi();
          if(typeof startPolling==='function') startPolling();
        })['catch'](function(e){ msg('mrec-msg','err',e.message); });
      });
    } else {
      var rs=m.recording_status;
      if(rs==='queued'){ ex.innerHTML='<div class="hint">Waiting to be typed up&hellip; You can close this page; it carries on without you.</div>'; }
      else if(rs==='processing'){ ex.innerHTML='<div class="hint"><span class="spin" style="border-top-color:var(--navy)"></span> Typing up the recording&hellip; This usually takes a few minutes. You can close this page; it carries on without you.</div>'; }
      else if(rs==='error'){
        ex.innerHTML='<div class="alert alert-err">The recording couldn’t be typed up. '+esc(plainError(m.recording_error||''))+'</div>'
          +(state.meetingRecordings && state.meetingRecordings.length
            ? '<button class="btn-sm" id="btn-mrec-retry">Try again</button>' : '');
        var rb=document.getElementById('btn-mrec-retry');
        if(rb) rb.addEventListener('click', reprocessMeetingRecording);
      }
      else ex.innerHTML='';
    }
  }
}

// Queue the latest stored meeting recording for processing again.
function reprocessMeetingRecording(){
  var last=state.meetingRecordings[state.meetingRecordings.length-1];
  api('/api/meeting-recordings/'+last.id+'/reprocess', { method:'POST' }).then(function(res){
    if(!res.ok){ msg('mrec-msg','err',res.error||'Could not queue processing.'); return; }
    state.meeting.recording_status='queued';
    renderMeetingRecUi();
    startPolling();
  })['catch'](function(e){ msg('mrec-msg','err',e.message); });
}

function uploadMeetingChunk(blob){
  if(!meetingRec) return;
  var rec=meetingRec;
  function send(b){
    var fd=new FormData(); fd.append('file', b, 'chunk.webm');
    return apiForm('/api/meeting-recordings/'+rec.recordingId+'/chunk', fd).then(function(res){
      if(!res.ok) throw new Error(res.error||'Chunk upload failed');
    });
  }
  rec.chain = rec.chain.then(function(){
    var payload = rec.failedChunk ? new Blob([rec.failedChunk, blob], { type: blob.type||'audio/webm' }) : blob;
    rec.failedChunk = null;
    return send(payload)['catch'](function(){
      return new Promise(function(r){ setTimeout(r, 2000); }).then(function(){ return send(payload); });
    })['catch'](function(){
      // Carry the audio forward: prepending to the next upload preserves order.
      rec.failedChunk = payload;
    });
  });
}

function postTopicMarker(itemId){
  if(!meetingRec || !state.meeting || meetingRec.meetingId!==state.meeting.id) return;
  var it=(state.items||[]).filter(function(x){ return x.id===itemId; })[0];
  meetingRec.topic = it ? it.title : '';
  meetingRec.topicId = it ? it.id : null;
  renderRecConsole();
  renderRecBanner();
  renderRecTopics();
  api('/api/meeting-recordings/'+meetingRec.recordingId+'/marker', {
    method:'POST', body:{ itemId: itemId, atSeconds: meetingElapsedSeconds() }
  })['catch'](function(){});
}

// Every Stop asks the same question: one mis-click must not end the meeting's
// recording, since starting again makes a separate recording.
function confirmStopMeeting(){
  return confirm('Stop recording? What was recorded so far is typed up and filed under the topics. If you start again, it becomes a separate recording.');
}
function toggleMeetingRecording(){
  if(meetingRec){
    if(state.meeting && meetingRec.meetingId===state.meeting.id && confirmStopMeeting()) stopMeetingRecording();
    return;
  }
  if(meetingRecStarting) return;
  if(meetingProcessing()){ msg('mrec-msg','err','The previous recording is still processing — wait for it to finish.'); return; }
  if(activeRec){ msg('mrec-msg','err','Stop the topic recording first — there is one microphone.'); return; }
  if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder){
    msg('mrec-msg','err','This browser cannot record audio.'); return;
  }
  meetingRecStarting=true;
  var sb=document.getElementById('btn-meeting-rec'); if(sb) sb.disabled=true;
  function startFailed(message){
    meetingRecStarting=false;
    var bb=document.getElementById('btn-meeting-rec'); if(bb) bb.disabled=false;
    if(message) msg('mrec-msg','err',message);
  }
  msg('mrec-msg','','');
  navigator.mediaDevices.getUserMedia({ audio:{ channelCount:1, echoCancellation:true, noiseSuppression:true } })
    .then(function(stream){
      var mime=pickMime();
      api('/api/meetings/'+state.meeting.id+'/recording/start', { method:'POST', body:{ mimeType: mime||'audio/webm' } })
        .then(function(res){
          if(!res.ok){
            try { stream.getTracks().forEach(function(t){ t.stop(); }); } catch(e){}
            startFailed(res.error||'Could not start the recording.');
            return;
          }
          var mr=new MediaRecorder(stream, mime?{ mimeType:mime }:undefined);
          meetingRec={ meetingId:state.meeting.id, recordingId:res.recordingId,
                       title:state.meeting.title, topic:'', mr:mr, stream:stream,
                       t0:performance.now(), chain:Promise.resolve(), failedChunk:null, timer:null };
          meetingRecStarting=false;
          mr.ondataavailable=function(e){ if(e.data && e.data.size) uploadMeetingChunk(e.data); };
          mr.onstop=function(){ finalizeMeetingRecording(); };
          mr.start(20000);
          syncWakeLock();
          state.meeting.recording_status='recording';
          meetingRec.timer=setInterval(renderMeetingRecUi, 1000);
          if(state.openItemId) postTopicMarker(state.openItemId);
          renderMeetingRecUi();
          openRecConsole();
        })['catch'](function(e){
          try { stream.getTracks().forEach(function(t){ t.stop(); }); } catch(_){}
          startFailed(e.message);
        });
    })['catch'](function(e){ startFailed(micErrorText(e)); });
}

// Closing the tab while audio is captured or still uploading loses it: the
// whole-meeting recording, its last chunks after Stop, and a single-topic
// recording alike.
window.addEventListener('beforeunload', function(e){
  if(meetingRec || meetingRecFinishing || activeRec || topicRecFinishing){ e.preventDefault(); e.returnValue=''; }
});

function stopMeetingRecording(){
  if(!meetingRec) return;
  var st=document.getElementById('mrec-status');
  if(st) st.innerHTML='<span class="spin" style="border-top-color:var(--navy)"></span> Finishing upload&hellip;';
  try { if(meetingRec.mr.state!=='inactive') meetingRec.mr.stop(); } catch(e){ finalizeMeetingRecording(); }
}

function finalizeMeetingRecording(){
  var rec=meetingRec; if(!rec) return;
  meetingRec=null;
  syncWakeLock();
  if(rec.timer) clearInterval(rec.timer);
  try { rec.stream.getTracks().forEach(function(t){ t.stop(); }); } catch(e){}
  // Repaint NOW. Clearing meetingRec and the 1s timer without re-rendering left
  // the red recording bar frozen on screen for the whole upload-and-finish
  // round trip — the microphone was already off but the UI still said
  // "Recording". The bar switches to a neutral "finishing" state instead.
  meetingRecFinishing=true;
  renderMeetingRecUi();
  var settle=function(){ meetingRecFinishing=false; renderMeetingRecUi(); };
  var lost=false;
  rec.chain.then(function(){
    if(rec.failedChunk){
      var fd=new FormData(); fd.append('file', rec.failedChunk, 'chunk.webm');
      return apiForm('/api/meeting-recordings/'+rec.recordingId+'/chunk', fd).then(function(r){ if(!r || !r.ok) lost=true; });
    }
  }).then(function(){
    return api('/api/meeting-recordings/'+rec.recordingId+'/finish', { method:'POST' });
  }).then(function(res){
    if(!res || !res.ok){ msg('mrec-msg','err',(res&&res.error)||'Could not queue processing.'); settle(); return; }
    // The connection dropped near the end and never came back: say so rather
    // than let the missing minutes be a surprise in the transcript.
    if(lost) msg('mrec-msg','err','The internet connection dropped near the end, so the last part of the recording could not be uploaded. Everything before that is being typed up.');
    // The meeting on screen may have changed while the upload drained.
    if(state.meeting && state.meeting.id===rec.meetingId) state.meeting.recording_status='queued';
    settle();
    if(typeof startPolling==='function') startPolling();
  })['catch'](function(e){ msg('mrec-msg','err',e.message); settle(); });
}

// ── Status polling ──────────────────────────────────────────────────────────
// Runs only while a meeting is open AND something is queued or transcribing.
var pollTimer=null, pollGen=0;
// Extra rounds after something settles: the server queues the follow-on
// summary a moment after the transcription finishes, and the poll must not
// stop in that gap.
var pollGrace=0;

function anyTranscribing(){
  return state.items.some(function(it){ return isTranscribing(it); });
}

// True while the whole-meeting recording is queued or being processed.
function meetingProcessing(){
  var m=state.meeting;
  return !!m && (m.recording_status==='queued' || m.recording_status==='processing');
}
function anySummarizing(){
  return state.items.some(function(it){ return it.summarize_status==='queued' || it.summarize_status==='processing'; });
}
function reportPending(){ return !!(state.report && state.report.status==='pending'); }
function anyPendingWork(){ return anyTranscribing() || meetingProcessing() || anySummarizing() || reportPending() || pollGrace>0; }

// Bumping pollGen invalidates every in-flight poll response: openMeeting and
// showList both call this on navigation, so a fetch started for the meeting
// you just left can never re-arm the timer or clobber the meeting you're
// looking at now with stale data.
function stopPolling(){
  pollGen++; pollGrace=0;
  if(pollTimer){ clearTimeout(pollTimer); pollTimer=null; }
  // Both callers are navigations. A debounced summarize queued against the
  // meeting being left must not fire against the one being opened.
  clearScheduledSummaries();
}

function startPolling(){
  if(pollTimer) return;
  pollTimer=setTimeout(pollOnce, 3000);
}

function pollOnce(){
  pollTimer=null;
  if(!state.meeting){ return; }
  var gen=pollGen;
  api('/api/meetings/'+state.meeting.id+'/status').then(function(res){
    if(gen!==pollGen) return;
    if(!res.ok){ if(anyPendingWork()) startPolling(); return; }
    var wasMeetingBusy = meetingProcessing();
    if(res.meeting && state.meeting){
      state.meeting.recording_status = res.meeting.recordingStatus || state.meeting.recording_status;
      state.meeting.recording_error  = res.meeting.recordingError || '';
    }
    var meetingSettled = wasMeetingBusy && !meetingProcessing();
    if(res.meeting && state.meeting) renderMeetingRecUi();
    if(pollGrace>0) pollGrace--;
    var settled=[], summariesLanded=false;
    res.items.forEach(function(s){
      var it=state.items.filter(function(x){ return x.id===s.id; })[0];
      if(!it) return;
      var was=it.transcribe_status;
      it.transcribe_status=s.transcribeStatus;
      it.transcribe_error=s.transcribeError;
      var wasSummarizing=it.summarize_status==='queued' || it.summarize_status==='processing';
      it.summarize_status=s.summarizeStatus;
      it.summarize_error=s.summarizeError;
      if(wasSummarizing && s.summarizeStatus!=='queued' && s.summarizeStatus!=='processing') summariesLanded=true;
      if((was==='queued'||was==='processing') && !isTranscribing(it)) settled.push(it);
      else refreshItemView(it);
    });
    if(res.guests && JSON.stringify(res.guests)!==JSON.stringify(state.guests||[])){
      state.guests=res.guests; guestsChanged();
    }
    var reportWasPending=reportPending();
    if(res.report){ state.report=res.report; }
    var reportLanded=reportWasPending && !reportPending();
    if(!reportLanded) renderReportState();
    // Attendees can change behind our back: another user, or auto-linked people
    // from action items. Keep the chips and the speaker dropdowns honest.
    if(res.attendeeIds && res.attendeeIds.join(',')!==state.attendeeIds.join(',')){
      state.attendeeIds=res.attendeeIds;
      renderAttendeeChips();
      state.items.forEach(function(x){ renderPresenterChips(x); renderSpeakerMap(x); });
    }
    if(settled.length || meetingSettled) pollGrace=2;
    if(!settled.length && !meetingSettled && !summariesLanded && !reportLanded){ afterPollRound(); return; }
    // Something finished — pull the full detail so we get segments, speaker
    // map, rendered transcripts, new summaries, and any finished report.
    return api('/api/meetings/'+state.meeting.id).then(function(det){
      if(gen!==pollGen) return;
      if(det.ok){
        adoptMeeting(det.meeting);
        state.meetingRecordings = det.meetingRecordings || [];
        state.meetingSpeakerStats = det.meetingSpeakerStats || [];
        state.voiceMatches = det.voiceMatches || [];
        syncItems(det.items);
        renderMeetingRecUi();
        if(typeof renderMeetingSpeakerPanel==='function') renderMeetingSpeakerPanel();
        state.guests = det.guests || state.guests;
        if(det.report) state.report = det.report;
        if(reportLanded && state.report.status==='idle' && det.meeting.report){
          showReport(det.meeting.report);
          msg('report-msg','ok','The minutes are written.');
        }
        renderReportState();
        settled.forEach(function(it){
          var live=state.items.filter(function(x){ return x.id===it.id; })[0];
          if(live) refreshItemView(live);
        });
        // Summaries of the new transcripts are queued by the server itself.
      }
      afterPollRound();
    });
  }).catch(function(){ if(gen===pollGen && anyPendingWork()) startPolling(); });
  applyReadOnly();
}

// Keep polling while work remains on the server.
function afterPollRound(){
  if(anyPendingWork()) startPolling();
}

// ── Report ──────────────────────────────────────────────────────────────────
// Every item with content must be summarized first. Collapse the open item and
// summarize any pending items, then write the report.
function generateReport(){
  if(state.openItemId){ var open=state.items.filter(function(x){return x.id===state.openItemId;})[0]; if(open) collapseItem(open); }
  flushReportSave().then(function(){ postReport(); });
}

// Edits to the minutes are kept: unchanged where their topic is, merged with
// the new text where it changed.
function postReport(){
  setBtn('btn-report', true, 'Starting…');
  var mid=state.meeting.id;
  api('/api/meetings/'+mid+'/report', { method:'POST' }).then(function(res){
    if(!state.meeting || state.meeting.id!==mid) return;
    if(!res.ok){ setBtn('btn-report', false); msg('report-msg','err',res.error); return; }
    state.report=res.report;
    if(typeof res.markdown==='string'){ showReport(res.markdown); msg('report-msg','ok','The minutes are written.'); }
    renderReportState();
    if(reportPending()) startPolling();
  });
}

// Give up on a report still being written (one stuck waiting on a topic).
function cancelReport(){
  var mid=state.meeting.id;
  api('/api/meetings/'+mid+'/report/cancel', { method:'POST' }).then(function(res){
    if(!state.meeting || state.meeting.id!==mid) return;
    if(!res.ok){ msg('report-msg','err',res.error); return; }
    state.report=res.report; renderReportState();
    msg('report-msg','','');
  });
}

// ── Fix a name or word ──────────────────────────────────────────────────────
var FIX_AREAS=[['transcripts','in transcripts'],['summaries','in summaries'],['actionItems','in action items'],
  ['report','in the minutes'],['speakers','in voice names'],['guests','in guests']];
function fixCountsText(res){
  var parts=FIX_AREAS.filter(function(a){ return res.counts && res.counts[a[0]]; })
    .map(function(a){ return res.counts[a[0]]+' '+a[1]; });
  return res.total+' place'+(res.total===1?'':'s')+(parts.length ? ': '+parts.join(', ') : '');
}
function libraryFlagHtml(res){
  return (res.libraryMatches||[]).map(function(p){
    return '<div class="hint">The People list still spells this “'+esc(p.name)+'”. '
      +'<a href="#" class="fix-people-link">Change it in People</a> if it’s wrong there too.</div>';
  }).join('');
}
function fixResultHtml(f){
  if(f.undone) return '<div class="alert alert-ok">Undone.</div>';
  return '<div class="alert alert-ok">Changed '+esc(fixCountsText(f))+'. '
    +'<button class="btn-sm fix-undo" data-change="'+f.changeId+'">Undo</button></div>'+libraryFlagHtml(f);
}
// Fix is offered only after Check has shown what these exact words would change.
function fixKey(){ return [v('fix-from'), v('fix-to'), (document.getElementById('fix-scope')||{}).value||''].join('\u0000'); }
function syncFixApply(){
  var b=document.getElementById('btn-fix-apply'); if(!b) return;
  b.disabled = !state.fixChecked || state.fixChecked!==fixKey() || readOnly();
  b.title = b.disabled ? 'Press “Show where it appears” first' : '';
}
function runFix(dryRun){
  if(!dryRun && state.fixChecked!==fixKey()){ msg('fix-msg','err','Press “Show where it appears” first, to see what would change.'); return; }
  var from=v('fix-from'), to=v('fix-to'), scope=document.getElementById('fix-scope').value;
  if(!from || !to){ msg('fix-msg','err','Type the wrong spelling and the right one.'); return; }
  var body={ from: from, to: to }; if(scope) body.itemId=Number(scope); if(dryRun) body.dryRun=true;
  var mid=state.meeting.id;
  msg('fix-msg','','');
  (dryRun ? Promise.resolve() : flushReportSave()).then(function(){
    return api('/api/meetings/'+mid+'/fix', { method:'POST', body: body });
  }).then(function(res){
    if(!state.meeting || state.meeting.id!==mid) return;
    var out=document.getElementById('fix-result');
    if(!res.ok){ msg('fix-msg','err',res.error); return; }
    if(dryRun){
      state.fixChecked = res.total ? fixKey() : null;
      syncFixApply();
      out.innerHTML = res.total
        ? '<div class="alert alert-info">Will change '+esc(fixCountsText(res))+'.</div>'+libraryFlagHtml(res)
        : '<div class="alert alert-info">“'+esc(from)+'” wasn’t found in this meeting. Check the spelling, including capital letters (“John” and “john” count as different).</div>';
      return;
    }
    state.lastFix=res; state.fixChecked=null;
    out.innerHTML=fixResultHtml(res);
    refreshMeeting(mid);
  });
}
document.addEventListener('click', function(e){
  var link=e.target && e.target.closest ? e.target.closest('.fix-people-link') : null;
  if(!link) return;
  e.preventDefault();
  showList('people');
});
document.addEventListener('click', function(e){
  var btn=e.target && e.target.closest ? e.target.closest('.fix-undo') : null;
  if(!btn || !state.meeting) return;
  var mid=state.meeting.id;
  btn.disabled=true;
  api('/api/meetings/'+mid+'/changes/'+btn.getAttribute('data-change')+'/undo', { method:'POST' }).then(function(res){
    if(!res.ok){ btn.disabled=false; msg('fix-msg','err',res.error); return; }
    if(state.lastFix) state.lastFix.undone=true;
    var out=document.getElementById('fix-result'); if(out && state.lastFix) out.innerHTML=fixResultHtml(state.lastFix);
    refreshMeeting(mid);
  });
});

function showReport(markdown){
  state.meeting.report=markdown;
  document.getElementById('report-box').innerHTML=reportEditorHtml();
}

// The report controls follow the server: generating, failed, or ready — and,
// when ready, whether it still matches the item summaries.
// Edits that change what the report would say (attendance, guests, titles,
// presenters) re-check whether the saved report is still current. Debounced:
// a run of chip clicks costs one request.
var reportRefreshTimer=null;
function refreshReportSoon(){
  if(!state.meeting || !state.meeting.report) return;
  if(reportRefreshTimer) clearTimeout(reportRefreshTimer);
  var mid=state.meeting.id;
  reportRefreshTimer=setTimeout(function(){
    reportRefreshTimer=null;
    api('/api/meetings/'+mid+'/status').then(function(res){
      if(!res.ok || !state.meeting || state.meeting.id!==mid || !res.report) return;
      state.report=res.report; renderReportState();
    });
  }, 600);
}

function renderReportState(){
  var btn=document.getElementById('btn-report'); if(!btn || !state.meeting) return;
  var r=state.report||{ status:'idle', error:'', changes:[] };
  var has=!!state.meeting.report;
  var ra=document.getElementById('report-actions'); if(ra) ra.style.display = has ? '' : 'none';
  var rh=document.getElementById('report-hint'); if(rh) rh.hidden = has && r.status!=='pending';
  var pg=document.getElementById('report-pages');
  if(pg) pg.textContent = has && r.pages ? '≈ '+r.pages+' page'+(r.pages===1?'':'s') : '';
  btn.setAttribute('data-default', has ? 'Rewrite the minutes' : 'Write the minutes');
  // Once there are minutes, printing them is the goal; rewriting is secondary.
  btn.className = has ? 'btn btn-secondary' : 'btn btn-gold';
  btn.title = has ? 'Writes them again from the latest notes and recording. Your own edits are kept.' : '';
  var cancel=document.getElementById('btn-report-cancel'); if(cancel) cancel.hidden = r.status!=='pending';
  if(r.status==='pending'){
    setBtn('btn-report', true, 'Writing…');
    var waiting=state.items.filter(function(it){ return isTranscribing(it) || it.summarize_status==='queued' || it.summarize_status==='processing'; }).length;
    msg('report-msg','info', meetingProcessing() ? 'Waiting for the recording to be typed up… You can close this page.'
      : waiting ? 'Waiting for '+waiting+' topic'+(waiting===1?'':'s')+' to finish being typed up or summarized… You can close this page.'
      : 'Writing the minutes… You can close this page.');
  } else {
    setBtn('btn-report', false);
    var cur=document.getElementById('report-msg');
    if(r.status==='error') msg('report-msg','err',r.error||'The minutes could not be written.');
    else if(cur && /alert-(info|err)/.test(cur.innerHTML)) msg('report-msg','','');
  }
  var st=document.getElementById('report-stale');
  if(st){
    var changes=(has && r.status!=='pending') ? (r.changes||[]) : [];
    st.innerHTML = changes.length
      ? '<div class="alert alert-warn"><strong>Things have changed since these minutes were written.</strong> Since then'
        +(r.generatedAt?' ('+esc(fmtDate(r.generatedAt))+')':'')+':<ul>'
        +changes.map(function(c){ return '<li>'+esc(c)+'</li>'; }).join('')
        +'</ul>Press <b>Rewrite the minutes</b> to bring them up to date. Your own edits are kept.</div>'
      : (has && r.status!=='pending' ? '<div class="hint report-current">The minutes are up to date'
        +(r.generatedAt?' &middot; written '+esc(fmtDate(r.generatedAt)):'')+'.</div>' : '');
  }
  var eh=document.getElementById('report-edit-hint');
  if(eh) eh.textContent = readOnly() ? 'Someone else is editing these minutes.'
    : r.status==='pending' ? 'The minutes are being written; you can edit them again when it’s done.'
    : 'Click any line to change it. Changes save as you go.';
  var ed=document.getElementById('report-editor'); if(ed) ed.classList.toggle('editable', reportEditable());
  var ub=document.getElementById('btn-report-undo');
  if(ub) ub.hidden = !(state.reportUndoable || (r && r.edited)) || r.status==='pending';
  renderMeetingNav();
  applyReadOnly();
}

// ── Boot ────────────────────────────────────────────────────────────────────
loadMe();
checkSetup();
loadMeetings();
