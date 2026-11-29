// ================================
// EVENT LOBBY — squads for event-mode sessions (event mode step 1).
//
// An event session (session.mode === 'event', Pro and up) sorts its players
// into squads before the match. Players pick their own squad; the host can
// move anyone, lock team changes and set the squad size. Everything is
// checked here on the server — the client only ever asks.
//
// session.eventState (persisted as JSON in sessions.eventState):
//   { squadSize: 3, squadCount: 22 | null, locked: false,
//     squads: { "1": ["name", ...], ... } }
//
// Rules:
//   - Squad numbers run 1..squadCount. By default squadCount fits the
//     session's player cap (105 players at 3 per squad = 35 squads); the
//     host can pick fewer or that many (never more), max 120.
//   - Leaving or disconnecting KEEPS your squad (you're back in it on
//     rejoin). Kick and ban remove you from it (see sockets/index.js).
//   - Locked: players can't change squads; the host still can.
//   - Squad size (1–6) can't go below the biggest squad right now, and
//     the squad count can't drop squads that have players in them.
//
// Socket events (client -> server):
//   event-lobby-state           ask for the current state
//   event-squad-pick  {squad}   put yourself in a squad (null = none)
//   event-squad-move  {username, squad}   host only
//   event-lobby-lock  {locked}  host only
//   event-squad-size  {size}    host only
//   event-squad-count {count}   host only
//   event-match-start           host only: a match starts now (ends any running one)
//   event-match-end             host only: the running match ends now
// Matches are kept in eventState.matches ({ n, startedAt, endedAt }); the
// moments in them are built by event-matches.js.
// Server -> clients: event-squads-update (full state, to the whole session)
// ================================
const { log } = require('../logger');
const { sanitizeUsername } = require('../utils');
const { sessions, saveSessionsToDisk } = require('../stores');
const { checkSocketRate } = require('../ratelimit');

const DEFAULT_SQUAD_SIZE = 3;   // Apex trios; game adapters can change this later
const MIN_SQUAD_SIZE = 1;
const MAX_SQUAD_SIZE = 6;       // covers 5v5 / 6v6 team games too
const MAX_SQUADS = 120;          // room for 105 solos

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

// Most squads this session can have at a given squad size.
function maxSquadCount(session, size) {
  const cap = session.maxMembers || 60;
  return Math.max(1, Math.min(MAX_SQUADS, Math.ceil(cap / size)));
}

function squadCount(session) {
  const st = getState(session);
  const max = maxSquadCount(session, st.squadSize);
  const set = Number(st.squadCount);
  return Number.isInteger(set) && set >= 1 && set <= max ? set : max;
}

function biggestSquad(st) {
  return Math.max(0, ...Object.values(st.squads).map(n => (n || []).length));
}

function highestUsedSquad(st) {
  return Math.max(0, ...Object.entries(st.squads).filter(([, n]) => n && n.length).map(([k]) => Number(k)));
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

function currentMatch(st) {
  const list = Array.isArray(st.matches) ? st.matches : [];
  const last = list[list.length - 1];
  return last ? { n: last.n, startedAt: last.startedAt, endedAt: last.endedAt || null } : null;
}

// What every client gets: squads, who's online, who hosts, the limits.
function lobbyPayload(session) {
  const st = getState(session);
  return {
    match: currentMatch(st),
    matchCount: Array.isArray(st.matches) ? st.matches.length : 0,
    squadSize: st.squadSize,
    squadCount: squadCount(session),
    maxSquadCount: maxSquadCount(session, st.squadSize),
    minSquadSize: MIN_SQUAD_SIZE,
    maxSquadSize: MAX_SQUAD_SIZE,
    cap: session.maxMembers || 60,
    squadLimit: MAX_SQUADS,
    locked: st.locked,
    host: session.createdBy,
    squads: st.squads,
    online: session.members.map(m => m.username)
  };
}

// Used by sockets/event-highlights.js: a player's squad number (or null),
// and who is in a squad.
function squadOfUser(session, username) {
  if (!isEvent(session)) return null;
  return squadOf(getState(session), username);
}
function squadMembers(session, n) {
  if (!isEvent(session)) return [];
  return (getState(session).squads[n] || []).slice();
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
    if (!Number.isInteger(size) || size < MIN_SQUAD_SIZE || size > MAX_SQUAD_SIZE) return fail(`Squad size must be ${MIN_SQUAD_SIZE} to ${MAX_SQUAD_SIZE}`);
    const st = getState(session);
    const biggest = biggestSquad(st);
    if (size < biggest) return fail(`A squad has ${biggest} players. Move some out first.`);
    const newMax = maxSquadCount(session, size);
    const used = highestUsedSquad(st);
    if (used > newMax) return fail(`At ${size} per squad there's only room for ${newMax} squads, and Squad ${used} has players.`);
    st.squadSize = size;
    if (Number.isInteger(st.squadCount) && st.squadCount > newMax) st.squadCount = newMax;
    saveSessionsToDisk();
    log('info', 'event_squad_size', { session: code, size });
    broadcastLobby(io, code, session);
  });

  socket.on('event-match-start', () => {
    const g = gate(); if (!g) return;
    const { session, code } = g;
    if (!isHost(session)) return fail('Only the host can start a match');
    const st = getState(session);
    st.matches = Array.isArray(st.matches) ? st.matches : [];
    const now = Date.now();
    const running = st.matches[st.matches.length - 1];
    if (running && !running.endedAt) running.endedAt = now;   // starting a new one ends the old one
    if (st.matches.length >= 200) return fail('Too many matches in one session. Start a new session.');
    st.matches.push({ n: st.matches.length + 1, startedAt: now, endedAt: null });
    saveSessionsToDisk();
    log('info', 'event_match_start', { session: code, n: st.matches.length });
    broadcastLobby(io, code, session);
  });

  socket.on('event-match-end', () => {
    const g = gate(); if (!g) return;
    const { session, code } = g;
    if (!isHost(session)) return fail('Only the host can end a match');
    const st = getState(session);
    const running = Array.isArray(st.matches) ? st.matches[st.matches.length - 1] : null;
    if (!running || running.endedAt) return fail('No match is running');
    running.endedAt = Date.now();
    saveSessionsToDisk();
    log('info', 'event_match_end', { session: code, n: running.n, ms: running.endedAt - running.startedAt });
    broadcastLobby(io, code, session);
  });

  socket.on('event-squad-count', (payload) => {
    const g = gate(); if (!g) return;
    const { session, code } = g;
    if (!isHost(session)) return fail('Only the host can change the number of squads');
    const st = getState(session);
    const max = maxSquadCount(session, st.squadSize);
    const count = Number(payload && payload.count);
    if (!Number.isInteger(count) || count < 1 || count > max) return fail(`Pick 1 to ${max} squads`);
    const used = highestUsedSquad(st);
    if (count < used) return fail(`Squad ${used} has players. Move them first.`);
    st.squadCount = count;
    saveSessionsToDisk();
    log('info', 'event_squad_count', { session: code, count });
    broadcastLobby(io, code, session);
  });
}

module.exports = { registerEventLobbyHandlers, lobbyPayload, broadcastLobby, removeFromSquads, isEvent, squadOfUser, squadMembers };
