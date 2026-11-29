// ================================
// DB — SQLite connection + schema. Single file on disk (peakabu.db),
// no separate server process. This is the ONLY file that knows SQLite
// exists; stores.js talks to it, everything else talks to stores.js.
// ================================
const path = require('path');
const Database = require('better-sqlite3');

// PEAKABU_DB points tests at a throwaway database; production leaves it unset.
const DB_PATH = process.env.PEAKABU_DB || path.join(__dirname, 'peakabu.db');
const db = new Database(DB_PATH);

// WAL mode: concurrent reads don't block writes, and a crash mid-write
// rolls back to the last committed state instead of corrupting the file.
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
// NORMAL is the recommended pairing with WAL — skips the fsync on every
// single commit (every session save, every upload) while still syncing at
// checkpoints. Only risk is losing the last transaction or two on an OS-level
// crash or power loss; the DB file itself can't corrupt from this.
db.pragma('synchronous = NORMAL');

// --- Schema ---
// NOTE: CREATE TABLE IF NOT EXISTS only runs on a fresh database. For an
// EXISTING database the tier columns below are added by the migration
// block further down — keep the two in sync when adding new columns.
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    username_lower TEXT PRIMARY KEY,
    username       TEXT NOT NULL,
    passwordHash   TEXT NOT NULL,
    createdAt      TEXT NOT NULL,
    tier           TEXT NOT NULL DEFAULT 't1',
    tierSource     TEXT NOT NULL DEFAULT 'default',
    tierExpiresAt  INTEGER,
    sessionsThisMonth INTEGER NOT NULL DEFAULT 0,
    sessionsMonthKey  TEXT,
    bandwidthBytesThisMonth INTEGER NOT NULL DEFAULT 0,
    bandwidthMonthKey       TEXT,
    bandwidthAlertedThisMonth INTEGER NOT NULL DEFAULT 0,
    tokenVersion INTEGER NOT NULL DEFAULT 0,
    privacyVersionAccepted TEXT,
    privacyAcceptedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS sessions (
    code                TEXT PRIMARY KEY,
    id                  TEXT NOT NULL,
    createdBy           TEXT NOT NULL,
    createdAt           TEXT NOT NULL,
    clipDuration        INTEGER NOT NULL DEFAULT 30000,
    highlightCount      INTEGER NOT NULL DEFAULT 0,
    hostTier            TEXT,
    expiresAt           INTEGER,
    maxMembers          INTEGER,
    maxClips            INTEGER,
    title               TEXT,
    detectedGame        TEXT,
    closed              INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS uploads (
    id           TEXT PRIMARY KEY,
    sessionCode  TEXT NOT NULL,
    username     TEXT NOT NULL,
    videoFile    TEXT,
    metadataFile TEXT,
    thumbnailFile TEXT,
    videoUrl     TEXT,
    thumbnailUrl TEXT,
    metadataUrl  TEXT,
    videoKey     TEXT,
    thumbnailKey TEXT,
    metadataKey  TEXT,
    uploadedAt   TEXT,
    fileSize     INTEGER,
    durationMs   INTEGER,
    coordinatedTimestamp INTEGER,
    clipWeight   INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (sessionCode) REFERENCES sessions(code) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_uploads_session ON uploads(sessionCode);
  CREATE INDEX IF NOT EXISTS idx_sessions_createdBy ON sessions(createdBy);
`);

// ================================
// QUICK COMMENTS — short timestamped notes anchored to ONE POV clip.
//
// Kept in its own db.exec() rather than threaded into the schema template
// above. New feature schema should go in a standalone block like this:
// a stray line inside a template literal is invisible until Node refuses
// to parse the file, and a db.js that won't compile takes the whole
// server down on boot, not just the feature.
//
// Deliberately NO foreign key to sessions(code). A session's row is only
// written by saveSessionsToDisk(), which may not have run yet for a
// brand-new session, and foreign_keys is ON above — an FK here would
// reject the very first comment on a fresh session. Cleanup is handled by
// the hourly orphan sweep in routes/comments.js instead.
// ================================
db.exec(`
  CREATE TABLE IF NOT EXISTS comments (
    id          TEXT PRIMARY KEY,
    sessionCode TEXT NOT NULL,
    uploadId    TEXT NOT NULL,
    username    TEXT NOT NULL,
    timestampMs INTEGER NOT NULL,
    text        TEXT NOT NULL,
    createdAt   INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_comments_session ON comments(sessionCode);
  CREATE INDEX IF NOT EXISTS idx_comments_upload  ON comments(uploadId);

  CREATE TABLE IF NOT EXISTS comment_settings (
    sessionCode TEXT PRIMARY KEY,
    enabled     INTEGER NOT NULL DEFAULT 1
  );
`);

// ================================
// STARS — favorited highlight MOMENTS (v0.1.87).
//
// One row per moment, not per clip: every POV of a highlight carries the
// same server-issued coordinated timestamp, so starring the moment stars
// every POV of it. Standalone block and no foreign key for the same reasons
// as comments above; routes/stars.js sweeps orphans hourly.
// ================================
db.exec(`
  CREATE TABLE IF NOT EXISTS stars (
    sessionCode TEXT NOT NULL,
    momentTs    INTEGER NOT NULL,
    starredBy   TEXT NOT NULL,
    createdAt   INTEGER NOT NULL,
    PRIMARY KEY (sessionCode, momentTs)
  );

  CREATE TABLE IF NOT EXISTS star_settings (
    sessionCode  TEXT PRIMARY KEY,
    squadCanStar INTEGER NOT NULL DEFAULT 1
  );
`);

// Highlight moments the host hid from everyone else (v1.0.0, routes/hidden.js).
// Keyed like stars; routes/hidden.js sweeps orphans hourly.
db.exec(`
  CREATE TABLE IF NOT EXISTS hidden_moments (
    sessionCode TEXT NOT NULL,
    momentTs    INTEGER NOT NULL,
    hiddenBy    TEXT NOT NULL,
    createdAt   INTEGER NOT NULL,
    PRIMARY KEY (sessionCode, momentTs)
  );
`);

// ================================
// MIGRATIONS — additive only, idempotent, safe to run on every boot.
//
// SQLite has no "ADD COLUMN IF NOT EXISTS", so we read the existing
// column list via PRAGMA and only add what's missing. Existing rows get
// the DEFAULT (or NULL), so nobody's account or session is disturbed.
// Adding a column is a metadata-only operation in SQLite — it does not
// rewrite the table, so this stays fast as the DB grows.
// ================================
function addColumnIfMissing(table, column, definition) {
  const existing = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (existing.includes(column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  console.log(`DB migration: added ${table}.${column}`);
  return true;
}

// users — tier state + monthly counters
addColumnIfMissing('users', 'tier', "TEXT NOT NULL DEFAULT 't1'");
addColumnIfMissing('users', 'tokenVersion', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'tierSource', "TEXT NOT NULL DEFAULT 'default'");
addColumnIfMissing('users', 'tierExpiresAt', 'INTEGER');
addColumnIfMissing('users', 'sessionsThisMonth', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'sessionsMonthKey', 'TEXT');
addColumnIfMissing('users', 'bandwidthBytesThisMonth', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'bandwidthMonthKey', 'TEXT');
addColumnIfMissing('users', 'bandwidthAlertedThisMonth', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'privacyVersionAccepted', 'TEXT');
addColumnIfMissing('users', 'privacyAcceptedAt', 'INTEGER');

// discordId — the Discord snowflake ID (not username, which people can
// change) is the actual source of truth for "this Peakabu account is
// this Discord account." SQLite's ADD COLUMN can't carry a UNIQUE
// constraint, so one-Discord-account-per-user is enforced in application
// code at link time (see auth.js /auth/discord/callback) rather than here.
addColumnIfMissing('users', 'discordId', 'TEXT');
addColumnIfMissing('users', 'discordUsername', 'TEXT'); // display cache only, never trust for identity
addColumnIfMissing('users', 'discordLinkedAt', 'INTEGER');

// terms/consent — termsAcceptedVersion is compared against
// PRIVACY_POLICY_VERSION for a future re-consent prompt; recordingConsentSeen
// is a one-time flag so an account sees the Section 7 recording notice once,
// ever, regardless of device.
addColumnIfMissing('users', 'privacyVersionAccepted', 'TEXT');
addColumnIfMissing('users', 'privacyAcceptedAt', 'INTEGER');
addColumnIfMissing('users', 'recordingConsentSeen', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'privacyVersionAccepted', 'TEXT');
addColumnIfMissing('users', 'privacyAcceptedAt', 'INTEGER');

// sessions — tier limits captured at creation time
addColumnIfMissing('sessions', 'hostTier', 'TEXT');
addColumnIfMissing('sessions', 'expiresAt', 'INTEGER');
addColumnIfMissing('sessions', 'maxMembers', 'INTEGER');
addColumnIfMissing('sessions', 'maxClips', 'INTEGER');
addColumnIfMissing('sessions', 'commentSettings', 'TEXT');
addColumnIfMissing('sessions', 'title', 'TEXT');
addColumnIfMissing('sessions', 'detectedGame', 'TEXT');
addColumnIfMissing('sessions', 'bannedUsernames', 'TEXT');
// closed — host-left flag. Previously in-memory only, so it was lost on
// every restart, silently reopening sessions to anyone holding the code.
addColumnIfMissing('sessions', 'closed', 'INTEGER NOT NULL DEFAULT 0');
// Who can watch (session-access.js): 'members' | 'everyone' (NULL = everyone,
// sessions from before 0.1.97), the host's watch-link key, and everyone who
// has ever been in the session (JSON array; live members drop off on leave).
addColumnIfMissing('sessions', 'visibility', 'TEXT');
addColumnIfMissing('sessions', 'watchKey', 'TEXT');
addColumnIfMissing('sessions', 'participants', 'TEXT');
// Clips deleted from the session (JSON array of { username, videoFile,
// metadataFile, coordinatedTimestamp, deletedAt }), so the owner's desktop
// Sync stops offering the local copy for re-upload (v1.0.0).
addColumnIfMissing('sessions', 'deletedClips', 'TEXT');
// mode — 'event' for event-mode sessions (big community lobbies, Pro and
// up). NULL = a normal session.
addColumnIfMissing('sessions', 'mode', 'TEXT');
// eventState — event sessions only: squads, squad size, lobby lock (JSON).
// See sockets/event-lobby.js.
addColumnIfMissing('sessions', 'eventState', 'TEXT');
// bannedUsernames — host-managed per-session ban list (JSON array of
// exact-case usernames). Banned members are blocked from rejoining via
// join-session; kicked (not banned) members can still rejoin. See
// sockets/index.js kick-member/ban-member.
addColumnIfMissing('sessions', 'bannedUsernames', 'TEXT');

// uploads — duration-based clip weight (batch 2: 3min=1, 6min=2, hard cap)
addColumnIfMissing('uploads', 'durationMs', 'INTEGER');
addColumnIfMissing('uploads', 'clipWeight', "INTEGER NOT NULL DEFAULT 1");
// coordinatedTimestamp — the server-issued trigger time this clip belongs to,
// parsed from the uploaded metadata JSON's snake_case coordinated_timestamp
// (camelCase here to match the rest of the column naming). This is what lets
// the upload route tell "filling in a moment this session already had" from
// "pushing new content into a closed session" — see the sync-restricted
// branch in routes/uploads.js. Null for clips with no coordinated trigger.
addColumnIfMissing('uploads', 'coordinatedTimestamp', 'INTEGER');
// eventInfo — event sessions only: { squad, triggerSource, startUTC, endUTC }
// as JSON. See sockets/event-highlights.js (eventInfoForUpload).
addColumnIfMissing('uploads', 'eventInfo', 'TEXT');
// comments — host-dragged position (null = auto-zone)
addColumnIfMissing('comments', 'positionX', 'REAL');
addColumnIfMissing('comments', 'positionY', 'REAL');

module.exports = db;