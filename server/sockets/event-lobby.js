// ================================
// EVENT LOBBY — squads for event-mode sessions (event mode step 1).
//
// An event session (session.mode === 'event', Pro and up) sorts its players
// into squads before the match. Players pick their own squad; the host can
// move anyone, lock team changes and set the squad size. Everything is
// checked here on the server — the client only ever asks.
//
// session.eventState (persisted as JSON in sessions.eventState):
//   { squadSize: 3, locked: false, squads: { "1": ["name", ...], ... } }
//
// Rules:
//   - Squad numbers run 1..squadCount, where squadCount fits the session's
//     player cap (65 players at 3 per squad = 22 squads), max 40.
//   - Leaving or disconnecting KEEPS your squad (you're back in it on
//     rejoin). Kick and ban remove you from it (see sockets/index.js).
//   - Locked: players can't change squads; the host still can.
//   - Squad size (1–4) can only change while nobody is placed.
//
// Socket events (client -> server):
//   event-lobby-state           ask for the current state
//   event-squad-pick  {squad}   put yourself in a squad (null = none)
//   event-squad-move  {username, squad}   host only
//   event-lobby-lock  {locked}  host only
//   event-squad-size  {size}    host only
// Server -> clients: event-squads-update (full state, to the whole session)
// ================================
const { log } = require('../logger');
const { sanitizeUsername } = require('../utils');
const { sessions, saveSessionsToDisk } = require('../stores');
const { checkSocketRate } = require('../ratelimit');

const DEFAULT_SQUAD_SIZE = 3;   // Apex trios; game adapters can change this later
const MIN_SQUAD_SIZE = 1;
const MAX_SQUAD_SIZE = 4;
const MAX_SQUADS = 40;

function isEvent(session) {
  return !!session && session.mode === 'event';
}

function getState(session) {
  let st = session.eventState;
  if (!st || typeof st !== 'object') {
    st = { squadSize: DEFAULT_SQUAD_SIZE, locked: false, squads: {} };
    session.eventState = st;
  }
  if (!Number.isInteger(st.squadSize) || st.squadSize < MIN_SQUAD_SIZE || st.squadSize > MAX_SQUAD_SIZE) st.squadSize = DEFAULT_SQUAD_SIZE;
  if (!st.squads || typeof st.squads !== 'object') st.squads = {};
  st.locked = !!st.locked;
  return st;
}

function squadCount(session) {
  const st = getState(session);
  const cap = session.maxMembers || 60;
  return Math.max(1, Math.min(MAX_SQUADS, Math.ceil(cap / st.squadSize)));
}

function squadOf(st, username) {
  for (const [n, names] of Object.entries(st.squads)) {
    if (Array.isArray(names) && names.includes(username)) return Number(n);
  }
  return null;
}

function removeEverywhere(st, username) {
  for (const n of Object.keys(st.squads)) {
    st.squads[n] = (st.squads[n] || []).filter(u => u !== username);
    if (st.squads[n].length === 0) delete st.squads[n];
  }
}

// What every client gets: squads, who's online, who hosts, the limits.
function lobbyPayload(session) {
  const st = getState(session);
  return {
    squadSize: st.squadSize,
    squadCount: squadCount(session),
    locked: st.locked,
    host: session.createdBy,
    squads: st.squads,
    online: session.members.map(m => m.username)
  };
}

function broadcastLobby(io, code, session) {
  if (!isEvent(session)) return;
  io.to(code).emit('event-squads-update', lobbyPayload(session));
}

// Used by kick/ban in sockets/index.js.
function removeFromSquads(session, username) {
  if (!isEvent(session)) return false;
  const st = getState(session);
  const before = squadOf(st, username);
  if (before === null) return false;
  removeEverywhere(st, username);
  return true;
}

// Validates a squad number. null/0/'' means "no squad".
function parseSquad(session, squad) {
  if (squad === null || squad === undefined || squad === 0 || squad === '') return { ok: true, value: null };
  const n = Number(squad);
  if (!Number.isInteger(n) || n < 1 || n > squadCount(session)) return { ok: false, error: 'That squad number does not exist' };
  return { ok: true, value: n };
}

// Puts username in squad n (or none). Returns an error string or null.
function place(session, username, n) {
  const st = getState(session);
  const current = squadOf(st, username);
  if (n === current) return null;
  if (n !== null) {
    const names = st.squads[n] || [];
    if (names.length >= st.squadSize) return `Squad ${n} is full`;
  }
  removeEverywhere(st, username);
  if (n !== null) st.squads[n] = (st.squads[n] || []).concat(username);
  return null;
}

function registerEventLobbyHandlers(io, socket) {
  // Common gate: rate limit, in a session, session is an event, caller is a
  // current member. Returns { code, session } or null (error already sent).
  function gate() {
    if (!checkSocketRate(socket.id)) {
      socket.emit('error-message', { message: 'Too many requests. Slow down.' });
      return null;
    }
    const code = socket.sessionCode;
    const session = code ? sessions.get(code) : null;
    if (!session || !isEvent(session)) return null;
    if (!session.members.some(m => m.socketId === socket.id)) return null;
    return { code, session };
  }
  const isHost = (session) => session.createdBy === socket.username;
  const fail = (message) => socket.emit('error-message', { message });

  socket.on('event-lobby-state', () => {
    const g = gate(); if (!g) return;
    socket.emit('event-squads-update', lobbyPayload(g.session));
  });

  socket.on('event-squad-pick', (payload) => {
    const g = gate(); if (!g) return;
    const { session, code } = g;
    if (getState(session).locked && !isHost(session)) return fail('The host has locked the teams');
    const parsed = parseSquad(session, payload && payload.squad);
    if (!parsed.ok) return fail(parsed.error);
    const err = place(session, socket.username, parsed.value);
    if (err) return fail(err);
    saveSessionsToDisk();
    log('info', 'event_squad_pick', { session: code, username: socket.username, squad: parsed.value });
    broadcastLobby(io, code, session);
  });

  socket.on('event-squad-move', (payload) => {
    const g = gate(); if (!g) return;
    const { session, code } = g;
    if (!isHost(session)) return fail('Only the host can move players');
    const target = sanitizeUsername(payload && payload.username);
    if (!target) return fail('Invalid player');
    const st = getState(session);
    const known = session.members.some(m => m.username === target) || squadOf(st, target) !== null;
    if (!known) return fail('That player is not in this session');
    const parsed = parseSquad(session, payload.squad);
    if (!parsed.ok) return fail(parsed.error);
    const err = place(session, target, parsed.value);
    if (err) return fail(err);
    saveSessionsToDisk();
    log('info', 'event_squad_move', { session: code, target, squad: parsed.value, by: socket.username });
    broadcastLobby(io, code, session);
  });

  socket.on('event-lobby-lock', (payload) => {
    const g = gate(); if (!g) return;
    const { session, code } = g;
    if (!isHost(session)) return fail('Only the host can lock the teams');
    getState(session).locked = !!(payload && payload.locked === true);
    saveSessionsToDisk();
    log('info', 'event_lobby_lock', { session: code, locked: getState(session).locked });
    broadcastLobby(io, code, session);
  });

  socket.on('event-squad-size', (payload) => {
    const g = gate(); if (!g) return;
    const { session, code } = g;
    if (!isHost(session)) return fail('Only the host can change the squad size');
    const size = Number(payload && payload.size);
    if (!Number.isInteger(size) || size < MIN_SQUAD_SIZE || size > MAX_SQUAD_SIZE) return fail('Squad size must be 1 to 4');
    const st = getState(session);
    if (Object.values(st.squads).some(names => names && names.length > 0)) return fail('Clear the squads before changing the size');
    st.squadSize = size;
    saveSessionsToDisk();
    log('info', 'event_squad_size', { session: code, size });
    broadcastLobby(io, code, session);
  });
}

module.exports = { registerEventLobbyHandlers, lobbyPayload, broadcastLobby, removeFromSquads, isEvent };
