// ================================
// STORES — users + sessions state, backed by SQLite (v0.1.29).
//
// Same exported function names as the JSON version, so auth.js, the routes,
// and the sockets are UNCHANGED. Internals:
//   - users: SQLite is the source of truth; an in-memory Map mirrors it for
//     fast synchronous auth lookups. saveUsersToDisk() writes the Map through
//     to SQLite (idempotent upsert), so auth.js's existing call site works.
//   - sessions: stay an in-memory Map because they carry live socket state
//     (members, pendingHighlights, highlightLockedUntil) with no meaning on
//     disk. Durable parts (session row + uploads) are written through to
//     SQLite; transient fields reset on load.
//
// TIERS: user tier state and per-session tier limits are persisted here.
// If a field isn't in the upsert statements below it silently vanishes on
// restart — that's how the first pass of tier support lost redeemed tiers,
// and later how tokenVersion (single-login) and discordId/discordUsername/
// discordLinkedAt (Discord linking) both silently failed to survive a
// restart until this fix. Any new per-user field MUST be added to all
// three of: the upsertUser prepared statement, loadUsersFromDisk(), and
// saveUsersToDisk() — missing even one of the three means the field
// either never saves, never loads, or never updates on conflict.
// ================================
const fs = require('fs');
const path = require('path');
const { log } = require('./logger');
const { SESSION_TTL, UPLOADS_DIR } = require('./config');
const { deleteFromSpaces, uploadToSpaces, isSpacesEnabled } = require('./spaces');
const { enqueueThumbnail } = require('./media');
const db = require('./db');

const users = new Map();
const sessions = new Map();
// Legal holds (moderation/legal-hold.js) exempt a session from expiry.
const { isOnHold } = require('./moderation/legal-hold');

// ================================
// CLIP WEIGHT — duration-based clip-count cost. 0-3min = 1, 3:01-6min = 2.
// 6 minutes is the hard cap on auto-capture length, so weight never exceeds
// 2 regardless of how long a clip claims to be — a malformed/spoofed
// durationMs can't inflate the cost past what the system actually allows
// to be recorded.
// ================================
// Weight is now the clip's duration in whole seconds — the cap becomes
// "seconds of footage allowed", not a bracket-based clip count. A 15s
// false positive costs 15, not the same as a 3-minute clip; a bad guess
// is cheap to make and cheap to delete. No public-facing bracket math.
function clipWeightForDuration(durationMs) {
  if (typeof durationMs !== 'number' || !isFinite(durationMs) || durationMs <= 0) return 1;
  return Math.max(1, Math.round(durationMs / 1000));
}

// One-time migration: sessions created before this change persisted
// maxClips as an old bracket-era COUNT (20/75/175/300) and uploads'
// clipWeight as 1 or 2. Both are now meaningless against the new
// seconds-based cap — a session capped at "75" would read as instantly
// exhausted. Map old cap values to their new seconds-based equivalent by
// value (the four old numbers are unique, so no tier lookup needed), and
// recompute each upload's weight from its stored durationMs where available.
const OLD_CAP_MIGRATION = { 20: 3600, 75: 43200, 175: 86400, 300: 144000 };
function migrateLegacyCaps(session) {
  let changed = false;
  if (typeof session.maxClips === 'number' && OLD_CAP_MIGRATION[session.maxClips] !== undefined) {
    session.maxClips = OLD_CAP_MIGRATION[session.maxClips];
    changed = true;
  }
  for (const u of session.uploads) {
    if (typeof u.durationMs === 'number' && u.durationMs > 0) {
      const recomputed = clipWeightForDuration(u.durationMs);
      if (u.clipWeight !== recomputed) { u.clipWeight = recomputed; changed = true; }
    }
  }
  return changed;
}

// A session's expiry: prefer its own tier-derived expiresAt, fall back to
// the global TTL for sessions created before tiers shipped.
function sessionExpiryMs(s) {
  if (typeof s.expiresAt === 'number' && s.expiresAt > 0) return s.expiresAt;
  return new Date(s.createdAt).getTime() + SESSION_TTL;
}

// --- Prepared statements (compiled once, reused) ---
const stmt = {
  upsertUser: db.prepare(`
    INSERT INTO users (
      username_lower, username, passwordHash, createdAt,
      tier, tierSource, tierExpiresAt,
      sessionsThisMonth, sessionsMonthKey,
      bandwidthBytesThisMonth, bandwidthMonthKey, bandwidthAlertedThisMonth,
      tokenVersion, discordId, discordUsername, discordLinkedAt,
      privacyVersionAccepted, privacyAcceptedAt, recordingConsentSeen
    )
    VALUES (
      @username_lower, @username, @passwordHash, @createdAt,
      @tier, @tierSource, @tierExpiresAt,
      @sessionsThisMonth, @sessionsMonthKey,
      @bandwidthBytesThisMonth, @bandwidthMonthKey, @bandwidthAlertedThisMonth,
      @tokenVersion, @discordId, @discordUsername, @discordLinkedAt,
      @privacyVersionAccepted, @privacyAcceptedAt, @recordingConsentSeen
    )
    ON CONFLICT(username_lower) DO UPDATE SET
      passwordHash = excluded.passwordHash,
      tier = excluded.tier,
      tierSource = excluded.tierSource,
      tierExpiresAt = excluded.tierExpiresAt,
      sessionsThisMonth = excluded.sessionsThisMonth,
      sessionsMonthKey = excluded.sessionsMonthKey,
      bandwidthBytesThisMonth = excluded.bandwidthBytesThisMonth,
      bandwidthMonthKey = excluded.bandwidthMonthKey,
      bandwidthAlertedThisMonth = excluded.bandwidthAlertedThisMonth,
      tokenVersion = excluded.tokenVersion,
      discordId = excluded.discordId,
      discordUsername = excluded.discordUsername,
      discordLinkedAt = excluded.discordLinkedAt,
      privacyVersionAccepted = excluded.privacyVersionAccepted,
      privacyAcceptedAt = excluded.privacyAcceptedAt,
      recordingConsentSeen = excluded.recordingConsentSeen
  `),
  allUsers: db.prepare(`SELECT * FROM users`),

  upsertSession: db.prepare(`
    INSERT INTO sessions (
      code, id, createdBy, createdAt, clipDuration, highlightCount,
      hostTier, expiresAt, maxMembers, maxClips, title, detectedGame, closed, bannedUsernames, commentSettings,
      visibility, watchKey, participants, deletedClips, mode, eventState
    )
    VALUES (
      @code, @id, @createdBy, @createdAt, @clipDuration, @highlightCount,
      @hostTier, @expiresAt, @maxMembers, @maxClips, @title, @detectedGame, @closed, @bannedUsernames, @commentSettings,
      @visibility, @watchKey, @participants, @deletedClips, @mode, @eventState
    )
    ON CONFLICT(code) DO UPDATE SET
      clipDuration = excluded.clipDuration,
      highlightCount = excluded.highlightCount,
      hostTier = excluded.hostTier,
      expiresAt = excluded.expiresAt,
      maxMembers = excluded.maxMembers,
      maxClips = excluded.maxClips,
      title = excluded.title,
      detectedGame = excluded.detectedGame,
      closed = excluded.closed,
      bannedUsernames = excluded.bannedUsernames,
      commentSettings = excluded.commentSettings,
      visibility = excluded.visibility,
      watchKey = excluded.watchKey,
      participants = excluded.participants,
      deletedClips = excluded.deletedClips,
      mode = excluded.mode,
      eventState = excluded.eventState
  `),
  deleteSession: db.prepare(`DELETE FROM sessions WHERE code = ?`),
  deleteUpload: db.prepare(`DELETE FROM uploads WHERE id = ?`),
  allSessions: db.prepare(`SELECT * FROM sessions`),

  upsertUpload: db.prepare(`
    INSERT INTO uploads (id, sessionCode, username, videoFile, metadataFile, thumbnailFile,
      videoUrl, thumbnailUrl, metadataUrl, videoKey, thumbnailKey, metadataKey, uploadedAt, fileSize,
      durationMs, coordinatedTimestamp, clipWeight, eventInfo)
    VALUES (@id, @sessionCode, @username, @videoFile, @metadataFile, @thumbnailFile,
      @videoUrl, @thumbnailUrl, @metadataUrl, @videoKey, @thumbnailKey, @metadataKey, @uploadedAt, @fileSize,
      @durationMs, @coordinatedTimestamp, @clipWeight, @eventInfo)
    ON CONFLICT(id) DO UPDATE SET
      videoUrl = excluded.videoUrl, thumbnailUrl = excluded.thumbnailUrl, metadataUrl = excluded.metadataUrl,
      videoKey = excluded.videoKey, thumbnailKey = excluded.thumbnailKey, metadataKey = excluded.metadataKey,
      thumbnailFile = excluded.thumbnailFile,
      durationMs = excluded.durationMs, coordinatedTimestamp = excluded.coordinatedTimestamp,
      clipWeight = excluded.clipWeight,
      eventInfo = excluded.eventInfo
  `),
  uploadsForSession: db.prepare(`SELECT * FROM uploads WHERE sessionCode = ?`),
  sessionsByUser: db.prepare(`
    SELECT s.*,
      (SELECT COALESCE(SUM(u.clipWeight), 0) FROM uploads u WHERE u.sessionCode = s.code) AS clipsUsed,
      (SELECT COUNT(*) FROM uploads u WHERE u.sessionCode = s.code AND (u.videoFile IS NOT NULL OR u.videoKey IS NOT NULL OR u.videoUrl IS NOT NULL)) AS clipCount
    FROM sessions s
    WHERE s.createdBy = ?
    ORDER BY s.createdAt DESC
    LIMIT ?
  `)
};

// ================================
// USERS
// ================================
function loadUsersFromDisk() {
  for (const row of stmt.allUsers.all()) {
    users.set(row.username_lower, {
      username: row.username,
      passwordHash: row.passwordHash,
      createdAt: row.createdAt,
      tier: row.tier || 't1',
      tierSource: row.tierSource || 'default',
      tierExpiresAt: row.tierExpiresAt ?? null,
      sessionsThisMonth: row.sessionsThisMonth || 0,
      sessionsMonthKey: row.sessionsMonthKey || null,
      bandwidthBytesThisMonth: row.bandwidthBytesThisMonth || 0,
      bandwidthMonthKey: row.bandwidthMonthKey || null,
      // SQLite has no boolean type — stored as 0/1, surfaced as a bool
      bandwidthAlertedThisMonth: !!row.bandwidthAlertedThisMonth,
      tokenVersion: row.tokenVersion || 0,
      discordId: row.discordId || null,
      discordUsername: row.discordUsername || null,
      discordLinkedAt: row.discordLinkedAt || null,
      privacyVersionAccepted: row.privacyVersionAccepted || null,
      privacyAcceptedAt: row.privacyAcceptedAt || null,
      recordingConsentSeen: !!row.recordingConsentSeen
    });
  }
  log('info', 'users_loaded', { count: users.size });
}

// auth.js calls this right after users.set(...) on register. Writes the whole
// Map through to SQLite; upsert makes it idempotent so re-writing costs nothing.
function saveUsersToDisk() {
  const persist = db.transaction(() => {
    for (const [lower, u] of users) {
      stmt.upsertUser.run({
        username_lower: lower,
        username: u.username,
        passwordHash: u.passwordHash,
        createdAt: u.createdAt,
        tier: u.tier || 't1',
        tierSource: u.tierSource || 'default',
        tierExpiresAt: u.tierExpiresAt ?? null,
        sessionsThisMonth: u.sessionsThisMonth || 0,
        sessionsMonthKey: u.sessionsMonthKey ?? null,
        bandwidthBytesThisMonth: u.bandwidthBytesThisMonth || 0,
        bandwidthMonthKey: u.bandwidthMonthKey ?? null,
        bandwidthAlertedThisMonth: u.bandwidthAlertedThisMonth ? 1 : 0,
        tokenVersion: u.tokenVersion || 0,
        discordId: u.discordId ?? null,
        discordUsername: u.discordUsername ?? null,
        discordLinkedAt: u.discordLinkedAt ?? null,
        privacyVersionAccepted: u.privacyVersionAccepted ?? null,
        privacyAcceptedAt: u.privacyAcceptedAt ?? null,
        recordingConsentSeen: u.recordingConsentSeen ? 1 : 0
      });
    }
  });
  try {
    persist();
  } catch (err) {
    log('warn', 'users_save_failed', { error: err.message });
  }
}

// ================================
// SESSIONS
// ================================
function loadSessionsFromDisk() {
  const now = Date.now();
  let loaded = 0, expired = 0, migratedCount = 0;
  for (const row of stmt.allSessions.all()) {
    // Per-session tier retention, with the global TTL as the fallback
    if (now > sessionExpiryMs(row) && !isOnHold(row.code)) {
      stmt.deleteSession.run(row.code); // cascade drops uploads
      expired++;
      continue;
    }
    const uploads = stmt.uploadsForSession.all(row.code);
    for (const u of uploads) {   // eventInfo is stored as JSON (event sessions)
      if (typeof u.eventInfo === 'string') { try { u.eventInfo = JSON.parse(u.eventInfo); } catch (e) { u.eventInfo = null; } }
    }
    const migratedSession = {
      id: row.id,
      code: row.code,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      clipDuration: row.clipDuration,
      highlightCount: row.highlightCount,
      hostTier: row.hostTier ?? null,
      expiresAt: row.expiresAt ?? null,
      maxMembers: row.maxMembers ?? null,
      maxClips: row.maxClips ?? null,
      closed: !!row.closed,
      title: row.title ?? null,
      detectedGame: row.detectedGame ?? null,
      commentSettings: row.commentSettings ?? JSON.stringify({ filterMode: 'all', topN: 0 }),
      bannedUsernames: row.bannedUsernames ? JSON.parse(row.bannedUsernames) : [],
      // SQLite has no boolean type — stored 0/1, surfaced as a bool.
      // A session whose host left stays closed to new joins across a
      // restart; without this it silently reopened to anyone with the code.
      closed: !!row.closed,
      highlightLockedUntil: 0,   // transient — rebuilt live
      pendingHighlights: [],     // transient
      members: [],               // transient
      bannedUsernames: row.bannedUsernames ? JSON.parse(row.bannedUsernames) : [],
      visibility: row.visibility ?? null,
      watchKey: row.watchKey ?? null,
      participants: row.participants ? JSON.parse(row.participants) : [],
      deletedClips: row.deletedClips ? JSON.parse(row.deletedClips) : [],
      mode: row.mode ?? null,
      eventState: row.eventState ? JSON.parse(row.eventState) : null,
      uploads
    };
    if (migrateLegacyCaps(migratedSession)) migratedCount++;
    sessions.set(row.code, migratedSession);
    loaded++;
  }
  log('info', 'sessions_loaded', { loaded, expired });
  if (migratedCount > 0) {
    log('info', 'sessions_cap_migration', { migrated: migratedCount });
    saveSessionsToDisk();
  }
}

// Write-through: persist durable parts of every in-memory session.
// Called from the same places the old JSON saveSessionsToDisk() was.
function saveSessionsToDisk() {
  const persist = db.transaction(() => {
    for (const s of sessions.values()) {
      stmt.upsertSession.run({
        code: s.code,
        id: s.id,
        createdBy: s.createdBy,
        createdAt: s.createdAt,
        clipDuration: s.clipDuration,
        highlightCount: s.highlightCount || 0,
        hostTier: s.hostTier ?? null,
        expiresAt: s.expiresAt ?? null,
        maxMembers: s.maxMembers ?? null,
        maxClips: s.maxClips ?? null,
        title: s.title ?? null,
        detectedGame: s.detectedGame ?? null,
        closed: s.closed ? 1 : 0,
        bannedUsernames: JSON.stringify(s.bannedUsernames || []),
        commentSettings: s.commentSettings ?? JSON.stringify({ filterMode: 'all', topN: 0 }),
        visibility: s.visibility ?? null,
        watchKey: s.watchKey ?? null,
        participants: JSON.stringify(s.participants || []),
        deletedClips: JSON.stringify(s.deletedClips || []),
        mode: s.mode ?? null,
        eventState: s.eventState ? JSON.stringify(s.eventState) : null
      });
      for (const u of s.uploads) {
        stmt.upsertUpload.run({
          id: u.id,
          sessionCode: s.code,
          username: u.username,
          videoFile: u.videoFile ?? null,
          metadataFile: u.metadataFile ?? null,
          thumbnailFile: u.thumbnailFile ?? null,
          videoUrl: u.videoUrl ?? null,
          thumbnailUrl: u.thumbnailUrl ?? null,
          metadataUrl: u.metadataUrl ?? null,
          videoKey: u.videoKey ?? null,
          thumbnailKey: u.thumbnailKey ?? null,
          metadataKey: u.metadataKey ?? null,
          uploadedAt: u.uploadedAt ?? null,
          fileSize: u.fileSize ?? null,
          durationMs: u.durationMs ?? null,
          coordinatedTimestamp: u.coordinatedTimestamp ?? null,
          clipWeight: u.clipWeight || 1,
          eventInfo: u.eventInfo ? JSON.stringify(u.eventInfo) : null
        });
      }
    }
  });
  try {
    persist();
  } catch (err) {
    log('warn', 'sessions_save_failed', { error: err.message });
  }
}

// A clip removed for good (host delete, dropped placeholder). The save above
// only upserts, so without this its row came back on the next restart: a
// clip with no video or thumbnail that held public listings on "checking".
function forgetUpload(id) {
  try { stmt.deleteUpload.run(id); } catch (err) { log('warn', 'upload_forget_failed', { id, error: err.message }); }
}

// --- Re-upload anything that never made it to Spaces ---
//
// Used to run once, at boot. A push that failed while the server was up
// (an R2 blip, a network drop) then sat unsent — the tile stuck on
// "Upload processing…" — until the next restart. It now also runs on a
// timer (see index.js), which needs three guards the boot-only version
// could skip:
//
//   minAgeMs   — a brand-new upload's FIRST push may still be in flight in
//                the thumbnail queue. Retrying it would push the same file
//                twice. At boot nothing is in flight, so boot passes 0.
//   in-flight  — a large retry can outlast the timer interval; don't queue
//                a second retry of one that is still running.
//   backoff    — a file that fails every time (corrupt, or R2 refusing it)
//                must not be re-pushed in full every few minutes forever.
const spacesRetryInFlight = new Set();          // videoKey
const spacesRetryAttempts = new Map();          // videoKey -> { count, nextAt }
const SPACES_RETRY_BACKOFF_MS = [5, 10, 20, 40, 60].map(m => m * 60 * 1000);

function retryPendingSpacesUploads(opts = {}) {
  if (!isSpacesEnabled()) return;
  const minAgeMs = typeof opts.minAgeMs === 'number' ? opts.minAgeMs : 0;
  const now = Date.now();
  let retried = 0;
  for (const [code, session] of sessions) {
    const sessionDir = path.join(UPLOADS_DIR, code);
    for (const rec of session.uploads) {
      if (rec.videoKey) continue;
      if (!rec.videoFile) continue; // pending deferred upload — video not attached yet
      const localPath = path.join(sessionDir, rec.videoFile);
      if (!fs.existsSync(localPath)) continue;

      const uploadedMs = rec.uploadedAt ? Date.parse(rec.uploadedAt) : NaN;
      if (minAgeMs > 0 && Number.isFinite(uploadedMs) && now - uploadedMs < minAgeMs) continue;

      const thumbName = `thumb_${path.basename(rec.videoFile, '.mp4')}.jpg`;
      const thumbPath = path.join(sessionDir, thumbName);
      const videoKey = `${code}/${rec.videoFile}`;
      const thumbKey = `${code}/${thumbName}`;
      const metaKey = rec.metadataFile ? `${code}/${rec.metadataFile}` : null;

      if (spacesRetryInFlight.has(videoKey)) continue;
      const att = spacesRetryAttempts.get(videoKey);
      if (att && att.nextAt > now) continue;

      retried++;
      spacesRetryInFlight.add(videoKey);
      enqueueThumbnail(localPath, thumbPath, async () => {
        try {
          rec.videoUrl = await uploadToSpaces(localPath, videoKey, 'video/mp4');
          rec.videoKey = videoKey;
          if (fs.existsSync(thumbPath)) {
            rec.thumbnailUrl = await uploadToSpaces(thumbPath, thumbKey, 'image/jpeg');
            rec.thumbnailKey = thumbKey;
          }
          if (rec.metadataFile) {
            const metaPath = path.join(sessionDir, rec.metadataFile);
            if (fs.existsSync(metaPath)) {
              rec.metadataUrl = await uploadToSpaces(metaPath, metaKey, 'application/json');
              rec.metadataKey = metaKey;
            }
          }
          saveSessionsToDisk();
          spacesRetryAttempts.delete(videoKey);
          log('info', 'spaces_retry_complete', { session: code, key: videoKey });
        } catch (e) {
          const prev = spacesRetryAttempts.get(videoKey) || { count: 0 };
          const count = prev.count + 1;
          const wait = SPACES_RETRY_BACKOFF_MS[Math.min(count - 1, SPACES_RETRY_BACKOFF_MS.length - 1)];
          spacesRetryAttempts.set(videoKey, { count, nextAt: Date.now() + wait });
          log('error', 'spaces_retry_failed', {
            session: code, error: e.message, attempt: count, nextRetryMin: wait / 60000
          });
        } finally {
          spacesRetryInFlight.delete(videoKey);
        }
      });
    }
  }
  if (retried > 0) log('info', 'spaces_retry_queued', { count: retried });
}

// --- Hourly purge of expired sessions (Spaces objects + DB rows) ---
// Honors each session's own tier-based expiresAt; sessions created before
// tiers shipped fall back to the global SESSION_TTL.
function startSessionPurge() {
  setInterval(async () => {
    const now = Date.now();
    let purged = 0;
    for (const [code, session] of sessions) {
      // Held sessions are evidence: never expired, never deleted.
      if (now > sessionExpiryMs(session) && !isOnHold(code)) {
        for (const up of session.uploads) {
          if (up.videoKey) await deleteFromSpaces(up.videoKey);
          if (up.thumbnailKey) await deleteFromSpaces(up.thumbnailKey);
          if (up.metadataKey) await deleteFromSpaces(up.metadataKey);
        }
        sessions.delete(code);
        stmt.deleteSession.run(code); // cascade drops uploads
        purged++;
      }
    }
    if (purged > 0) log('info', 'sessions_purged', { purged });
  }, 60 * 60 * 1000);
}

// ================================
// PER-USER SESSION HISTORY — durable, survives reinstall.
// Reads straight from SQLite (not the in-memory Map) so it works even after
// a session is pruned from memory, and filters out anything already past its
// tier-based expiry so the client never shows dead codes. Hosted sessions
// only — a joined-but-not-hosted session isn't in sessions.createdBy.
// ================================
function getSessionsByUser(username, limit = 50) {
  if (!username) return [];
  const now = Date.now();
  const rows = stmt.sessionsByUser.all(username, limit);
  return rows
    .filter(r => now <= sessionExpiryMs(r))
    .map(r => ({
      code: r.code,
      title: r.title ?? null,
      detectedGame: r.detectedGame ?? null,
      expiresAt: (typeof r.expiresAt === 'number' && r.expiresAt > 0)
        ? r.expiresAt
        : sessionExpiryMs(r),
      createdAt: r.createdAt,
      clipsUsed: r.clipsUsed || 0,   // clip-time weight (seconds), for the plan's clip cap
      clipCount: r.clipCount || 0,   // clips you can actually watch
      role: 'host'
    }));
}

module.exports = {
  users,
  sessions,
  loadUsersFromDisk,
  saveUsersToDisk,
  loadSessionsFromDisk,
  saveSessionsToDisk,
  forgetUpload,
  retryPendingSpacesUploads,
  startSessionPurge,
  clipWeightForDuration,
  getSessionsByUser
};