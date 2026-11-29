// ================================
// EVENT HIGHLIGHTS — highlight saves for event-mode sessions (event mode
// step 2). In an event session a press, or an auto-capture window, saves
// clips for the presser's SQUAD only — not the whole lobby — and each squad
// has its own cooldown lock, queue and auto-capture window, so squads in
// different fights save at the same time without waiting on each other.
//
// Normal sessions never reach this file. They run sockets/highlights.js
// (fireCoordinatedHighlight) and sockets/autocapture.js exactly as before;
// the only link is one routing line in each of those, taken when
// session.mode === 'event'.
//
// Timing is untouched: the press timestamp and clip length go out in the
// same 'coordinated-save-highlight' message the client already handles, and
// every clip-timing step (capture clock, trim, keyframe cut) stays in the
// client. This file only decides WHO is told to save, and when the next
// save may go.
//
// Groups: a squad ("sq3"), or — for a player not in a squad, including a
// host who's only running the event — that player alone ("solo:name").
// Membership is read at the moment of each save, so squad changes count
// straight away.
//
// Each save is logged in session.eventState.triggers (newest 300, saved with
// the session) so routes/uploads.js can stamp every uploaded clip with its
// squad and trigger (eventInfoForUpload below). Step 3 builds matches and
// moments from that.
//
// Not in event sessions yet: the star key (sockets/stars.js refuses it there).
// ================================
const { log } = require('../logger');
const { MAX_HIGHLIGHTS_PER_SESSION, MAX_PENDING_HIGHLIGHTS } = require('../config');
const { sessions, clipWeightForDuration } = require('../stores');
const { squadOfUser, squadMembers } = require('./event-lobby');
const auto = require('./autocapture');

const AUTO_PREROLL_MS = 8000;   // same lead-in as autocapture.js endAutoCapture
const MAX_TRIGGERS_KEPT = 300;

function weightedUsed(session) {
  return (session.uploads || []).reduce((sum, u) => sum + (u.clipWeight || 1), 0);
}

// ---- groups -------------------------------------------------------------

function groupForUser(session, username) {
  const n = squadOfUser(session, username);
  return n ? { key: 'sq' + n, squad: n } : { key: 'solo:' + username, squad: null };
}

// Usernames in a group right now.
function groupUsernames(session, key) {
  if (key.startsWith('sq')) return squadMembers(session, Number(key.slice(2)));
  return [key.slice(5)];
}

// Connected members of a group.
function groupMembers(session, key) {
  const names = groupUsernames(session, key);
  return (session.members || []).filter(m => names.includes(m.username));
}

function emitGroup(io, session, key, event, data) {
  const ids = groupMembers(session, key).map(m => m.socketId);
  if (ids.length) io.to(ids).emit(event, data);
}

function groupState(session, key) {
  session._eventGroups = session._eventGroups || {};
  let g = session._eventGroups[key];
  if (!g) {
    g = { lockedUntil: 0, pending: [], auto: { active: false, startTs: 0, peakTs: 0, settleTimer: null, hardTimer: null, rearmUntil: 0, lastGamePeakTs: 0, minActiveMs: 0, triggeredBy: null } };
    session._eventGroups[key] = g;
  }
  return g;
}

function capMessage(clipCap) {
  return 'Session highlight time is used up (' + Math.round(clipCap / 3600) + 'h). Host can start a new session to keep going.';
}

function recordTrigger(session, key, squad, ts, source, by) {
  const st = session.eventState = session.eventState || {};
  const list = st.triggers = Array.isArray(st.triggers) ? st.triggers : [];
  list.push({ ts, squad, source, by, usernames: groupUsernames(session, key), at: Date.now() });
  if (list.length > MAX_TRIGGERS_KEPT) list.splice(0, list.length - MAX_TRIGGERS_KEPT);
}

// ---- save + lock + queue (mirrors fireCoordinatedHighlight, per group) ---

function fireSquadHighlight(io, code, session, key, username, ts, clipDurationOverride, triggerSource) {
  const clipDuration = clipDurationOverride || session.clipDuration || 30000;
  const source = triggerSource || 'manual';
  const g = groupState(session, key);

  // The session's highlight time is shared by the whole event.
  const clipCap = session.maxClips || MAX_HIGHLIGHTS_PER_SESSION;
  const soFar = weightedUsed(session);
  const groupSize = Math.max(groupMembers(session, key).length, 1);
  const thisRoundWeight = clipWeightForDuration(clipDuration) * groupSize;
  if (soFar + thisRoundWeight > clipCap) {
    log('warn', 'event_highlight_blocked_cap', { session: code, group: key, soFar, thisRoundWeight, clipCap, source });
    emitGroup(io, session, key, 'error-message', { message: capMessage(clipCap) });
    io.to(code).emit('clip-count-update', { used: soFar, max: clipCap });
    g.pending = [];
    return false;
  }

  const postCapture = Math.ceil(clipDuration * 0.1);
  const lockDuration = postCapture + 15000;   // same as normal sessions
  session.highlightCount = (session.highlightCount || 0) + 1;
  g.lockedUntil = Date.now() + lockDuration;

  const squad = key.startsWith('sq') ? Number(key.slice(2)) : null;
  recordTrigger(session, key, squad, ts, source, username);
  log('info', 'event_highlight_triggered', { session: code, group: key, username, ts, clipDuration, lockMs: lockDuration, source, saving: groupSize });

  emitGroup(io, session, key, 'coordinated-save-highlight', {
    username,
    coordinated_timestamp: ts,
    clipDuration,
    triggerSource: source
  });
  emitGroup(io, session, key, 'highlight-cooldown', { lockDuration, clipDuration });

  const thisLockExpiry = g.lockedUntil;
  setTimeout(() => {
    const current = sessions.get(code);
    if (!current) return;
    const cg = groupState(current, key);
    if (cg.lockedUntil > thisLockExpiry) return;   // a newer save re-locked
    cg.lockedUntil = 0;
    emitGroup(io, current, key, 'highlight-unlocked');
    const next = cg.pending.shift();
    if (next) {
      log('info', 'event_highlight_dequeued', { session: code, group: key, username: next.username, ts: next.ts, remaining: cg.pending.length });
      fireSquadHighlight(io, code, current, key, next.username, next.ts, next.clipDuration, next.source);
    }
  }, lockDuration + 100);
  return true;
}

// A press in an event session (routed here from highlights.js
// requestHighlight). Returns 'fired' | 'queued' | 'blocked', like normal.
function requestSquadHighlight(io, code, session, username, pressTs, opts) {
  const source = (opts && opts.source) || 'manual';
  const { key } = groupForUser(session, username);
  const g = groupState(session, key);
  const replyError = (message) => {
    if (opts && opts.replyTo) opts.replyTo.emit('error-message', { message });
    else emitGroup(io, session, key, 'error-message', { message });
  };

  const clipCap = session.maxClips || MAX_HIGHLIGHTS_PER_SESSION;
  const groupSize = Math.max(groupMembers(session, key).length, 1);
  const perTriggerWeight = clipWeightForDuration(session.clipDuration || 30000);
  const projected = weightedUsed(session) + (g.pending.length + 1) * groupSize * perTriggerWeight;
  if (projected > clipCap) {
    replyError(capMessage(clipCap));
    io.to(code).emit('clip-count-update', { used: weightedUsed(session), max: clipCap });
    return 'blocked';
  }

  if (g.lockedUntil && Date.now() < g.lockedUntil) {
    if (g.pending.length >= MAX_PENDING_HIGHLIGHTS) {
      replyError('Highlight queue full — wait for cooldown');
      return 'blocked';
    }
    const clipDuration = session.clipDuration || 30000;
    g.pending.push({ username, ts: pressTs, clipDuration, source });
    log('info', 'event_highlight_queued', { session: code, group: key, username, ts: pressTs, queueDepth: g.pending.length, source });
    emitGroup(io, session, key, 'highlight-queued', { username, queued: g.pending.length });
    return 'queued';
  }

  return fireSquadHighlight(io, code, session, key, username, pressTs, null, source) ? 'fired' : 'blocked';
}

// ---- auto-capture, per group (mirrors autocapture.js, per group) --------

function clearAutoTimers(a) {
  if (a.settleTimer) { clearTimeout(a.settleTimer); a.settleTimer = null; }
  if (a.hardTimer) { clearTimeout(a.hardTimer); a.hardTimer = null; }
}

function resetAuto(a) {
  clearAutoTimers(a);
  a.active = false;
  a.startTs = 0;
  a.peakTs = 0;
}

function endSquadAuto(io, code, key, forced, ignoreMinActive) {
  const session = sessions.get(code);
  if (!session) return;
  const a = groupState(session, key).auto;
  if (!a.active) return;

  const now = Date.now();
  const elapsed = now - a.startTs;
  const minActive = a.minActiveMs || auto.DEFAULT_MIN_ACTIVE_MS;
  clearAutoTimers(a);

  if (!ignoreMinActive && elapsed < minActive) {
    log('info', 'event_auto_capture_cancelled', { session: code, group: key, elapsedMs: elapsed, minActiveMs: minActive });
    emitGroup(io, session, key, 'auto-capture-cancel', { elapsedMs: elapsed });
    resetAuto(a);
    return;
  }

  const capMs = auto.squadCapMs({ members: groupMembers(session, key) });
  const detectedSpan = ignoreMinActive ? Math.max(elapsed, auto.MIN_COMMIT_MS) : elapsed;
  const cappedElapsed = Math.min(capMs, detectedSpan);
  const prerollMs = Math.min(AUTO_PREROLL_MS, Math.max(0, capMs - cappedElapsed));
  const buffCapped = (cappedElapsed < detectedSpan) || (!!forced && !ignoreMinActive);
  const startTs = a.startTs;

  log('info', 'event_auto_capture_end', { session: code, group: key, elapsedMs: cappedElapsed, rawElapsedMs: elapsed, capMs, buffCapped, forced: !!forced, committed: !!ignoreMinActive, triggeredBy: a.triggeredBy });
  emitGroup(io, session, key, 'auto-capture-end', { startTs, elapsedMs: cappedElapsed, rawElapsedMs: elapsed, capMs, buffCapped, forced: !!forced });

  const username = a.triggeredBy || session.createdBy;
  resetAuto(a);
  a.rearmUntil = Date.now() + auto.REARM_COOLDOWN_MS;

  const endTs = startTs + cappedElapsed;
  fireSquadHighlight(io, code, session, key, username, endTs, cappedElapsed + prerollMs, 'auto');
}

// 'auto-peak' in an event session (routed here from autocapture.js).
function onAutoPeak(io, socket, session, payload) {
  const code = socket.sessionCode;
  if (!auto.hostMeetsAutoCaptureTier(session)) return;
  const { key } = groupForUser(session, socket.username);
  const members = groupMembers(session, key);
  if (!members.some(m => m.isRecording)) return;

  const a = groupState(session, key).auto;
  const now = Date.now();
  const fromMic = !!(payload && payload.source === 'mic');
  if (fromMic) {
    if (!a.active) return;
    if (now - (a.lastGamePeakTs || 0) > auto.MIC_EXTEND_MAX_MS) return;
  }
  if (a.rearmUntil && now < a.rearmUntil) return;

  let settleMs = (payload && typeof payload.settleMs === 'number' && isFinite(payload.settleMs)) ? payload.settleMs : auto.DEFAULT_SETTLE_MS;
  settleMs = Math.min(auto.MAX_SETTLE_MS, Math.max(auto.MIN_SETTLE_MS, settleMs));
  let minActiveMs = (payload && typeof payload.minActiveMs === 'number' && isFinite(payload.minActiveMs)) ? payload.minActiveMs : auto.DEFAULT_MIN_ACTIVE_MS;
  minActiveMs = Math.min(60000, Math.max(5000, minActiveMs));

  if (!a.active) {
    a.active = true;
    a.startTs = now;
    a.peakTs = now;
    a.minActiveMs = minActiveMs;
    a.triggeredBy = socket.username;
    const capMs = auto.squadCapMs({ members });
    log('info', 'event_auto_capture_start', { session: code, group: key, username: socket.username, settleMs, minActiveMs, capMs });
    emitGroup(io, session, key, 'auto-capture-start', { startTs: now, username: socket.username, capMs });
    a.hardTimer = setTimeout(() => endSquadAuto(io, code, key, true, false), capMs);
  } else {
    a.peakTs = now;
  }
  if (!fromMic) a.lastGamePeakTs = now;

  if (a.settleTimer) clearTimeout(a.settleTimer);
  a.settleTimer = setTimeout(() => endSquadAuto(io, code, key, false, false), settleMs);
}

// 'auto-capture-commit' in an event session: a press during the presser's
// group's open window saves it now.
function onAutoCommit(io, socket, session) {
  const { key } = groupForUser(session, socket.username);
  const a = groupState(session, key).auto;
  if (!a.active) return;
  log('info', 'event_auto_capture_commit', { session: socket.sessionCode, group: key, by: socket.username, elapsedMs: Date.now() - a.startTs });
  endSquadAuto(io, socket.sessionCode, key, true, true);
}

// ---- upload stamping ------------------------------------------------------

// What routes/uploads.js stores on an event clip: its squad, how it was
// triggered, and its real start/end time. Squad and trigger come from the
// server's own trigger log, not from the client. null for normal sessions.
function eventInfoForUpload(session, username, coordinatedTs, meta) {
  if (!session || session.mode !== 'event') return null;
  const triggers = (session.eventState && Array.isArray(session.eventState.triggers)) ? session.eventState.triggers : [];
  const sameTs = triggers.filter(t => t.ts === coordinatedTs);
  const trig = sameTs.find(t => (t.usernames || []).includes(username)) || sameTs[0] || null;
  const num = (v) => (typeof v === 'number' && isFinite(v) && v > 0 ? Math.round(v) : null);
  return {
    squad: trig ? trig.squad : squadOfUser(session, username),
    triggerSource: trig ? trig.source : null,
    startUTC: num(meta && meta.startTimeUTC),
    endUTC: num(meta && meta.endTimeUTC)
  };
}

module.exports = { requestSquadHighlight, onAutoPeak, onAutoCommit, eventInfoForUpload };
