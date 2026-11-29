// ================================
// CONFIG — every tunable constant lives here.
// Version bumps: edit LATEST_CLIENT_VERSION below, plus client/package.json
// and the version-tag span in client/index.html.
// ================================
const path = require('path');

// --- Fail fast on missing secrets ---
const JWT_SECRET = process.env.JWT_SECRET || null;
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET environment variable is not set. Set it and restart.');
  process.exit(1);
}

// --- Server ---
const PORT = process.env.PORT || 3000;
const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',')
  : ['http://localhost', 'http://localhost:3000'];

// --- Auth ---
const BCRYPT_ROUNDS = 12;
const JWT_EXPIRY = '7d';

// --- Cloudflare R2 (S3-compatible object storage) ---
// Migrated from DigitalOcean Spaces — zero egress fees was the deciding
// factor. spaces.js is unchanged in name/exports since R2 speaks the same
// S3 API; only these values differ.
const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || null;
const SPACES_REGION = 'auto'; // R2 requires the literal string "auto"
const SPACES_BUCKET = process.env.SPACES_BUCKET || 'peakabu-media';
const SPACES_ENDPOINT = R2_ACCOUNT_ID
  ? `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
  : null;
const SPACES_CDN_BASE = process.env.SPACES_CDN_BASE || null;

// --- Paths ---
const UPLOADS_DIR = path.join(__dirname, 'uploads');

// --- Capacity limits ---
const MAX_SESSIONS = 100;
const MAX_MEMBERS_PER_SESSION = 30;
const MAX_HIGHLIGHTS_PER_SESSION = 3600; // fallback in seconds, matches t1 Free floor

// --- Clip durations (ms) ---
const ALLOWED_CLIP_DURATIONS = [15000, 30000, 60000, 180000];

// --- Session lifetime ---
const SESSION_TTL = 48 * 60 * 60 * 1000; // 48 hours — beta testing window / fallback for pre-tier sessions

// --- Uploads ---
const ALLOWED_EXTENSIONS = ['.mp4', '.json'];
const MAX_FILE_SIZE = 500 * 1024 * 1024; // 500MB

// --- Rate limiting ---
const RATE_LIMIT_MAX = 120;          // HTTP requests per window per IP
const RATE_LIMIT_WINDOW = 60000;     // 1 minute
const SOCKET_RATE_MAX = 20;          // socket events per window per socket
const SOCKET_RATE_WINDOW = 10000;    // 10 seconds

// --- Highlights ---
const MAX_PENDING_HIGHLIGHTS = 3;    // queued triggers during cooldown lock

// --- Stars (v0.1.87) ---
// A star press stars any highlight from the last STAR_WINDOW_MS; failing
// that, it waits STAR_WINDOW_MS for one and otherwise captures one itself.
// See sockets/stars.js.
const STAR_WINDOW_MS = 10000;
const STAR_MAX_PER_SESSION = 10000;  // ceiling on star rows per session (junk bound)

// --- Host inactivity auto-close ---
// Two independent clocks, checked by the watchdog sweep in sockets/index.js:
// - HOST_RECORDING_INACTIVITY_MS: host IS recording but sends no uploads or
//   activity (recording-status/buffer-capacity/upload) — closes after this.
// - HOST_NOT_RECORDING_TIMEOUT_MS: host connected but NOT recording at all —
//   closes after this (the "forgot to leave" case).
// TESTING VALUES ACTIVE — swap to the commented prod values before launch.
const HOST_RECORDING_INACTIVITY_MS = 25 * 60 * 1000;   // TESTING (prod: 25 * 60 * 1000)
const HOST_NOT_RECORDING_TIMEOUT_MS = 10 * 60 * 1000;  // TESTING (prod: 10 * 60 * 1000)
const HOST_WATCHDOG_INTERVAL_MS = 15 * 1000;

// --- Quick comments ---
// Short timestamped notes left on a single POV clip. Every one of these is
// enforced server-side in routes/comments.js — the client's maxlength and
// disabled buttons are convenience, not enforcement.
const COMMENT_MAX_LENGTH = 100;        // characters, measured after normalization
const COMMENT_MAX_PER_CLIP = 100;      // ceiling per uploadId
const COMMENT_RATE_MAX = 3;            // posts per window, per ACCOUNT (not per IP)
const COMMENT_RATE_WINDOW = 60000;     // 1 minute
const COMMENT_MAX_TIMESTAMP_MS = 6 * 60 * 60 * 1000; // sanity bound on the anchor

// --- Redemption attempt limiting ---
const REDEEM_ATTEMPT_MAX = 10;           // failed attempts per window, per ACCOUNT
const REDEEM_ATTEMPT_WINDOW = 3600000;   // 1 hour

// --- Registration limiting ---
const REGISTER_IP_MAX = 5;               // new accounts per window, per IP
const REGISTER_IP_WINDOW = 86400000;     // 24 hours

// --- Login limiting (per account; there's no reliable client IP yet for
// logins the mobile server passes on) ---
const LOGIN_FAIL_MAX = 10;               // wrong passwords per window, per ACCOUNT
const LOGIN_FAIL_WINDOW = 15 * 60000;    // 15 minutes
const LOGIN_LOCK_MS = 15 * 60000;        // then locked this long
const LOGIN_IP_FAIL_MAX = 30;            // wrong passwords per window, per ADDRESS (any accounts)

// Names nobody can register (any capitalisation). Names containing
// "peakabu" / "peak-abu" / "peak_abu" are refused too (auth.js).
const RESERVED_USERNAMES = ['null', 'undefined', 'nan', 'none', 'admin', 'administrator', 'root', 'system', 'support', 'moderator', 'mod', 'staff', 'official', 'deleted', 'anonymous'];

// --- Anomaly monitoring (soft alerts layered on the hard limits above) ---
const ANOMALY_SESSION_BURST_MAX = 6;            // sessions created by one user within window
const ANOMALY_SESSION_BURST_WINDOW = 600000;    // 10 minutes
const ANOMALY_UPLOAD_BURST_MAX = 40;            // uploads by one user within window
const ANOMALY_UPLOAD_BURST_WINDOW = 1800000;    // 30 minutes
const ANOMALY_REGISTER_BURST_MAX = 3;           // registrations from one IP within window (below the daily hard cap)
const ANOMALY_REGISTER_BURST_WINDOW = 300000;   // 5 minutes

// ================================
// TIERS — the single source of truth for what each tier can do.
// t1 Free / t2 Creator / t3 Squad / t4 Pro / t5 Founder (naming matches the
// TIER GATE convention already used in aireel.js).
//
// hasAutoCapture: gates hands-free audio-triggered highlight detection
// (sockets/autocapture.js hostMeetsAutoCaptureTier reads this directly —
// do not hardcode a tier list there again; add new tiers here only).
// hostSessionsPerMonth: max sessions a user of this tier can CREATE per
// calendar month (does not limit joining others' sessions).
// clipCap: max total saved highlight clips across the whole session,
// regardless of who saves them (see sockets/highlights.js + routes/uploads.js).
// retentionDays: how long an ended session's clips stay in storage before
// the purge sweep deletes them. 0 = expires in 24h (Free tier).
// freeMemberSubCap: regardless of host tier, at most this many Free-tier
// members can be in one session (prevents a Pro host's 41 seats from
// being filled by freeloaders).
// ================================
// NEW — clipCap in seconds of highlight time per session
// hasEventMode / eventMemberCap: event mode (big community lobbies, own window).
// Checked server-side at session create; an event session uses eventMemberCap
// as its player cap instead of memberCap. Normal sessions are unaffected.
// Pro and up: 105, a full standard battle royale lobby.
const TIERS = {
  t1: { label: 'Free',    canHost: true, memberCap: 2,  clipCap: 3600,   sessionsPerMonth: 6,   retentionDays: 1,  hasAiReel: false, aiReelMaxSec: 0,    reelPriority: 0, hasAutoCapture: false, hasAiReelPro: false, aiReelProMonthlyCap: 0, hasDownload: false, hasExport: false, canListPublic: false, hasEventMode: false, eventMemberCap: 0 },
  t2: { label: 'Creator', canHost: true, memberCap: 5,  clipCap: 36000,  sessionsPerMonth: 20,  retentionDays: 30,  hasAiReel: false, aiReelMaxSec: 0,    reelPriority: 0, hasAutoCapture: true, hasAiReelPro: false, aiReelProMonthlyCap: 0, hasDownload: true,  hasExport: true, canListPublic: true, hasEventMode: false, eventMemberCap: 0 },
  t3: { label: 'Squad',   canHost: true, memberCap: 11, clipCap: 79200,  sessionsPerMonth: 45,  retentionDays: 30, hasAiReel: true,  aiReelMaxSec: 900,  reelPriority: 0, hasAutoCapture: true, hasAiReelPro: false, aiReelProMonthlyCap: 0, hasDownload: true,  hasExport: true, canListPublic: true, hasEventMode: false, eventMemberCap: 0 },
  t4: { label: 'Pro',     canHost: true, memberCap: 41, clipCap: 144000, sessionsPerMonth: 110, retentionDays: 60, hasAiReel: true,  aiReelMaxSec: 1800, reelPriority: 1, hasAutoCapture: true, hasAiReelPro: true,  aiReelProMonthlyCap: 100, hasDownload: true,  hasExport: true, canListPublic: true, hasEventMode: true, eventMemberCap: 105 },
  // Founder — $1,500 lifetime Kickstarter tier.
  t5: { label: 'Founder', canHost: true, memberCap: 100, clipCap: 144000, sessionsPerMonth: 200, retentionDays: 60, hasAiReel: true,  aiReelMaxSec: 1800, reelPriority: 2, hasAutoCapture: true, hasAiReelPro: true,  aiReelProMonthlyCap: 100, hasDownload: true,  hasExport: true, canListPublic: true, hasEventMode: true, eventMemberCap: 105 },
  // Testing — virtual tier served to every Free/Creator/Squad/Pro account while
  // TESTING_PHASE=1 (see TESTING below). Never stored on a user. Pro features,
  // test limits: 30 sessions a month, 15 hours of highlights a session, 100 players, 14 days kept.
  t6: { label: 'Testing', canHost: true, memberCap: 100, clipCap: 54000, sessionsPerMonth: 30, retentionDays: 14, hasAiReel: true, aiReelMaxSec: 1800, reelPriority: 1, hasAutoCapture: true, hasAiReelPro: true, aiReelProMonthlyCap: 100, hasDownload: true, hasExport: true, canListPublic: true, hasEventMode: true, eventMemberCap: 105 }
};

// ================================
// TESTING PHASE — all in .env, a pm2 restart applies a change.
//   TESTING_PHASE=1            every account gets t6 (Founders keep t5 but are
//                              raised to the t6 limits where lower); payments off
//   TESTING_STARTS_AT / TESTING_ENDS_AT   ISO dates, e.g. 2026-10-20T00:00:00Z
//   TESTING_BONUS_MONTHS=3     accounts CREATED between those dates get this many
//   TESTING_BONUS_TIER=t3      months of this tier AFTER ENDS_AT (auth.js
//                              getEffectiveTier). No ENDS_AT = no bonus yet.
// To end testing: set TESTING_PHASE=0 and TESTING_ENDS_AT, then restart.
// ================================
function envDate(name) {
  const t = Date.parse(process.env[name] || '');
  return Number.isFinite(t) ? t : null;
}
const TESTING = {
  enabled: process.env.TESTING_PHASE === '1',
  startsAt: envDate('TESTING_STARTS_AT'),
  endsAt: envDate('TESTING_ENDS_AT'),
  bonusMonths: Math.max(0, parseInt(process.env.TESTING_BONUS_MONTHS || '3', 10) || 0),
  bonusTier: TIERS[process.env.TESTING_BONUS_TIER] && process.env.TESTING_BONUS_TIER !== 't6' ? process.env.TESTING_BONUS_TIER : 't3'
};
if (TESTING.enabled) {
  for (const k of ['memberCap', 'clipCap', 'sessionsPerMonth']) TIERS.t5[k] = Math.max(TIERS.t5[k], TIERS.t6[k]);
  if (!TESTING.startsAt) console.warn('TESTING_PHASE is on but TESTING_STARTS_AT is not set: nobody will earn the post-testing bonus');
}

// Derives a tier-key array from a TIERS capability flag, e.g.
// tiersWithCapability('hasDownload') -> ['t2','t3','t4','t5']. Keeps
// requireTier() calls in sync with TIERS automatically instead of a
// hand-maintained array that can drift when a tier's flags change.
function tiersWithCapability(flag) {
  return Object.keys(TIERS).filter(key => TIERS[key][flag]);
}

// Ordering for tier comparisons — used to stop a timed code from
// "stacking" on top of an equal-or-higher active subscription (see
// auth.js /auth/redeem). Lifetime codes bypass this check entirely.
const TIER_ORDER = ['t1', 't2', 't3', 't4', 't5'];
// What a month of each paid PC tier costs, in cents. Used to convert
// leftover days fairly when someone upgrades: 30 unused Creator days
// ($10/mo) become 15 Squad days ($20/mo). Founder has no monthly price;
// it's valued like Pro so a (rare) timed Founder code converts sensibly.
const TIER_MONTHLY_CENTS = { t2: 1000, t3: 2000, t4: 4000, t5: 4000 };
// --- Admin (redemption code generation only — never exposed to the client) ---
const ADMIN_SECRET = process.env.ADMIN_SECRET || null;

// --- Discord linking (OAuth) ---
// Not fail-fast like JWT_SECRET — Discord linking is an additive feature,
// not core to the server running. If unset, DISCORD_ENABLED is false and
// the /auth/discord/* routes return a clean 503 instead of crashing boot.
const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || null;
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || null;
const DISCORD_REDIRECT_URI = process.env.DISCORD_REDIRECT_URI || 'https://peakabu.app/auth/discord/callback';
const DISCORD_RECOVERY_REDIRECT_URI = process.env.DISCORD_RECOVERY_REDIRECT_URI || 'https://peakabu.app/auth/discord/recover-callback';
const DISCORD_ENABLED = Boolean(DISCORD_CLIENT_ID && DISCORD_CLIENT_SECRET);
if (!DISCORD_ENABLED) {
  console.warn('Discord linking disabled: DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET not set in .env');
}

// --- Discord bot (role sync) ---
// Separate from DISCORD_ENABLED above — linking can work independently of
// role sync being configured, so this gets its own flag and its own clean
// no-op if unset rather than crashing boot.
const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN || null;
const DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID || null;
const DISCORD_ROLE_MAP = {
  t1: process.env.DISCORD_ROLE_T1 || null,
  t2: process.env.DISCORD_ROLE_T2 || null,
  t3: process.env.DISCORD_ROLE_T3 || null,
  t4: process.env.DISCORD_ROLE_T4 || null,
  t5: process.env.DISCORD_ROLE_T5 || null
};
const DISCORD_BOT_ENABLED = Boolean(
  DISCORD_BOT_TOKEN && DISCORD_GUILD_ID &&
  DISCORD_ROLE_MAP.t1 && DISCORD_ROLE_MAP.t2 && DISCORD_ROLE_MAP.t3 && DISCORD_ROLE_MAP.t4 && DISCORD_ROLE_MAP.t5
);
if (!DISCORD_BOT_ENABLED) {
  console.warn('Discord role sync disabled: DISCORD_BOT_TOKEN / DISCORD_GUILD_ID / DISCORD_ROLE_T1-T5 not fully set in .env');
}

// --- Redemption codes ---
const REDEMPTION_CODES_FILE = path.join(__dirname, 'redemption-codes.json');
const SYSTEM_FLAGS_FILE = path.join(__dirname, 'system-flags.json');

// --- Bandwidth safeguard ---
// NOTE: media is served straight from the DO Spaces CDN, which never
// touches this server, so true "bytes pulled" (downloads/playback) isn't
// observable here. This tracks UPLOAD bytes only, as an approximation —
// flags any single account that has pushed more than this much in a
// calendar month so you catch outliers before they skew cost averages.
const BANDWIDTH_ALERT_BYTES = 500 * 1024 * 1024 * 1024; // 500GB

// ================================
// CLIENT VERSION — served at /api/version for the client auto-updater.
// Update when a new client build is uploaded to the CDN.
// ================================

// PRIVACY POLICY VERSION — bump this string whenever the privacy policy or
// terms change materially. Users whose privacyVersionAccepted doesn't match
// this get a blocking re-consent modal on next login. Format is free-form
// but a date is easiest to reason about.
const PRIVACY_POLICY_VERSION = '2026-09-07';

const LATEST_CLIENT_VERSION = {
  version: '1.0.0',
  downloadUrl: 'https://pub-2480e9beab9c4e958815881370670616.r2.dev/releases/peak-abu-setup-1.0.0.exe',
    releaseNotes: "Peakabu 1.0. Long sessions keep up: highlights no longer get lost when saves fall behind or you restart capture, and saves are much faster. Talking now keeps auto-capture going. Closing your game keeps the session going and picks the game back up when it reopens (Settings). Hosts can hide a highlight from everyone else with the eye on its pill in the web player. Also: pick your clip length before joining a session, session names stay as you set them, clips you deleted aren't offered for Sync again, timeline markers line up with the action, and a muted mic stays fully muted."
};




// SENTRY_DSN — crash reporting. Unset = reporting silently disabled (local dev).
const SENTRY_DSN = process.env.SENTRY_DSN || null;

module.exports = {
  JWT_SECRET,
  PRIVACY_POLICY_VERSION,
  PORT,
  SENTRY_DSN,
  ALLOWED_ORIGINS,
  BCRYPT_ROUNDS,
  JWT_EXPIRY,
  SPACES_REGION,
  SPACES_BUCKET,
  SPACES_ENDPOINT,
  SPACES_CDN_BASE,
  UPLOADS_DIR,
  MAX_SESSIONS,
  MAX_MEMBERS_PER_SESSION,
  MAX_HIGHLIGHTS_PER_SESSION,
  ALLOWED_CLIP_DURATIONS,
  SESSION_TTL,
  ALLOWED_EXTENSIONS,
  MAX_FILE_SIZE,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW,
  SOCKET_RATE_MAX,
  SOCKET_RATE_WINDOW,
  MAX_PENDING_HIGHLIGHTS,
  STAR_WINDOW_MS,
  STAR_MAX_PER_SESSION,
  COMMENT_MAX_LENGTH,
  COMMENT_MAX_PER_CLIP,
  COMMENT_RATE_MAX,
  COMMENT_RATE_WINDOW,
  COMMENT_MAX_TIMESTAMP_MS,
  TIERS,
  tiersWithCapability,
  TIER_ORDER,
  TIER_MONTHLY_CENTS,
  TESTING,
  HOST_RECORDING_INACTIVITY_MS,
  HOST_NOT_RECORDING_TIMEOUT_MS,
  HOST_WATCHDOG_INTERVAL_MS,
  ADMIN_SECRET,
  DISCORD_CLIENT_ID,
  DISCORD_CLIENT_SECRET,
  DISCORD_REDIRECT_URI,
  DISCORD_RECOVERY_REDIRECT_URI,
  DISCORD_ENABLED,
  DISCORD_BOT_TOKEN,
  DISCORD_GUILD_ID,
  DISCORD_ROLE_MAP,
  DISCORD_BOT_ENABLED,
  REDEMPTION_CODES_FILE,
  SYSTEM_FLAGS_FILE,
  BANDWIDTH_ALERT_BYTES,
  LATEST_CLIENT_VERSION,
  REDEEM_ATTEMPT_MAX,
  REDEEM_ATTEMPT_WINDOW,
  REGISTER_IP_MAX,
  REGISTER_IP_WINDOW,
  LOGIN_FAIL_MAX,
  LOGIN_FAIL_WINDOW,
  LOGIN_LOCK_MS,
  LOGIN_IP_FAIL_MAX,
  RESERVED_USERNAMES,
  ANOMALY_SESSION_BURST_MAX,
  ANOMALY_SESSION_BURST_WINDOW,
  ANOMALY_UPLOAD_BURST_MAX,
  ANOMALY_UPLOAD_BURST_WINDOW,
  ANOMALY_REGISTER_BURST_MAX,
  ANOMALY_REGISTER_BURST_WINDOW
};