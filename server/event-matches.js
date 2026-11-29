// ================================
// EVENT MATCHES — turns an event session's clips into matches and moments
// (event mode step 3). Pure: reads the session, changes nothing. Used by
// routes/event-matches.js (GET /sessions/:code/event-matches).
//
// Matches:
//   - The host's Start match / End match (session.eventState.matches,
//     sockets/event-lobby.js) wins: a moment inside one belongs to it.
//   - Anything outside those is split on quiet gaps of GAP_MS (4 min,
//     about a requeue) into "auto" matches.
//
// Moments: every save (one trigger = one squad's coordinated save, from
// session.eventState.triggers, sockets/event-highlights.js) covers a span of
// time. Saves whose spans overlap are one moment, even across squads: two
// squads' views of the same fight end up together. Without the game's live
// data the server can't tell one fight from two at the same time in
// different places; step 9 (Live API) can split those.
//
// Clip spans come from each clip's own metadata (startUTC/endUTC, stamped by
// routes/uploads.js) and fall back to the save's timestamp and length:
// a press clip covers 90% before the press and 10% after, an auto-capture
// clip ends at its timestamp.
//
// "Not shown": members of a saving squad with no clip at that save.
// ================================
const GAP_MS = 4 * 60 * 1000;

function clipSpan(u, fallbackSource) {
  const ei = u.eventInfo || {};
  if (ei.startUTC && ei.endUTC && ei.endUTC > ei.startUTC) return { start: ei.startUTC, end: ei.endUTC };
  const ts = u.coordinatedTimestamp;
  if (!ts) return null;
  const d = u.durationMs || 30000;
  const src = ei.triggerSource || fallbackSource;
  return src === 'auto' ? { start: ts - d, end: ts } : { start: ts - Math.round(d * 0.9), end: ts + Math.round(d * 0.1) };
}

function guessSpan(ts, durationMs, source) {
  const d = durationMs || 30000;
  return source === 'auto' ? { start: ts - d, end: ts } : { start: ts - Math.round(d * 0.9), end: ts + Math.round(d * 0.1) };
}

function isReady(u) { return !!(u.videoUrl || u.videoFile || u.videoKey); }

// One entry per save: the trigger log plus any clip whose save isn't logged
// (older than the log, or from before a restart).
function collectSaves(session, uploads) {
  const st = session.eventState || {};
  const triggers = Array.isArray(st.triggers) ? st.triggers : [];
  const byTs = new Map();
  for (const t of triggers) {
    const k = t.ts + ':' + (t.squad == null ? 'solo:' + t.by : t.squad);
    byTs.set(k, { ts: t.ts, squad: t.squad == null ? null : t.squad, source: t.source || 'manual', usernames: (t.usernames || []).slice(), by: t.by, clips: [] });
  }
  for (const u of uploads) {
    const ts = u.coordinatedTimestamp;
    if (!ts) continue;
    const squad = u.eventInfo && u.eventInfo.squad != null ? u.eventInfo.squad : null;
    let save = byTs.get(ts + ':' + (squad == null ? 'solo:' + u.username : squad));
    if (!save) {   // not in the log: find any save at this timestamp that lists this player
      for (const s of byTs.values()) if (s.ts === ts && s.usernames.includes(u.username)) { save = s; break; }
    }
    if (!save) {
      save = { ts, squad, source: (u.eventInfo && u.eventInfo.triggerSource) || 'manual', usernames: [u.username], by: u.username, clips: [] };
      byTs.set(ts + ':' + (squad == null ? 'solo:' + u.username : squad), save);
    }
    save.clips.push(u);
    if (!save.usernames.includes(u.username)) save.usernames.push(u.username);
  }
  const fallbackDur = session.clipDuration || 30000;
  const saves = [];
  for (const s of byTs.values()) {
    let start = Infinity, end = -Infinity;
    for (const c of s.clips) {
      const sp = clipSpan(c, s.source);
      if (sp) { start = Math.min(start, sp.start); end = Math.max(end, sp.end); }
    }
    if (!isFinite(start)) ({ start, end } = guessSpan(s.ts, fallbackDur, s.source));
    saves.push(Object.assign(s, { start, end }));
  }
  return saves.sort((a, b) => a.start - b.start);
}

function mergeIntoMoments(saves) {
  const moments = [];
  let cur = null;
  for (const s of saves) {
    if (cur && s.start <= cur.end) {
      cur.saves.push(s);
      cur.end = Math.max(cur.end, s.end);
    } else {
      cur = { start: s.start, end: s.end, saves: [s] };
      moments.push(cur);
    }
  }
  return moments.map((m) => {
    const squads = [...new Set(m.saves.map(s => s.squad).filter(n => n != null))].sort((a, b) => a - b);
    const sources = [...new Set(m.saves.map(s => s.source))];
    const povs = [];
    const notShown = [];
    for (const s of m.saves) {
      for (const c of s.clips) {
        const sp = clipSpan(c, s.source) || { start: s.start, end: s.end };
        povs.push({ username: c.username, squad: s.squad, uploadId: c.id, ready: isReady(c), start: sp.start, end: sp.end, saveTs: s.ts });
      }
      for (const name of s.usernames) {
        if (!s.clips.some(c => c.username === name)) notShown.push({ username: name, squad: s.squad, reason: "didn't save a clip" });
      }
    }
    for (const p of povs) if (!p.ready) notShown.push({ username: p.username, squad: p.squad, reason: 'still uploading' });
    return {
      id: 'm' + m.start,
      start: m.start,
      end: m.end,
      squads,
      soloPlayers: [...new Set(m.saves.filter(s => s.squad == null).flatMap(s => s.usernames))],
      source: sources.length === 1 ? sources[0] : 'mixed',
      saves: m.saves.length,
      povs: povs.sort((a, b) => (a.squad ?? 999) - (b.squad ?? 999) || a.username.localeCompare(b.username)),
      notShown
    };
  });
}

function buildMatches(session, uploads, now) {
  now = now || Date.now();
  const st = session.eventState || {};
  const hostMatches = (Array.isArray(st.matches) ? st.matches : [])
    .filter(m => m && m.startedAt)
    .map(m => ({ n: m.n, startedAt: m.startedAt, endedAt: m.endedAt || null }));
  const moments = mergeIntoMoments(collectSaves(session, uploads || []));

  const matches = hostMatches.map(m => ({ source: 'host', startedAt: m.startedAt, endedAt: m.endedAt, running: !m.endedAt, moments: [] }));
  const loose = [];
  for (const mo of moments) {
    // A moment belongs to the host match it starts in (a little slack for
    // the lead-in recorded before Start match was pressed).
    const home = matches.find(m => mo.end >= m.startedAt - 15000 && mo.start <= (m.endedAt || now));
    if (home) home.moments.push(mo); else loose.push(mo);
  }
  let auto = null;
  for (const mo of loose) {
    if (!auto || mo.start - auto.lastEnd > GAP_MS) {
      auto = { source: 'gap', startedAt: mo.start, endedAt: mo.end, running: false, moments: [], lastEnd: mo.end };
      matches.push(auto);
    }
    auto.moments.push(mo);
    auto.lastEnd = Math.max(auto.lastEnd, mo.end);
    auto.endedAt = auto.lastEnd;
  }
  matches.sort((a, b) => a.startedAt - b.startedAt);
  return {
    code: session.code,
    generatedAt: now,
    matches: matches.map((m, i) => {
      const squads = [...new Set(m.moments.flatMap(mo => mo.squads))].sort((a, b) => a - b);
      return {
        n: i + 1,
        label: 'Match ' + (i + 1),
        source: m.source,
        running: m.running,
        startedAt: m.startedAt,
        endedAt: m.endedAt,
        squads,
        momentCount: m.moments.length,
        povCount: m.moments.reduce((n, mo) => n + mo.povs.length, 0),
        moments: m.moments
      };
    })
  };
}

module.exports = { buildMatches, GAP_MS };
