// ================================
// PEAK-ABU SERVER — entry point. Wiring only: if logic is creeping into
// this file, it belongs in a module. Target: under 150 lines, forever.
// ================================
require('./crash-reporter');

const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');

// logger first — it patches console.log so every later module's output
// gets mirrored to logs/server.log
const { log } = require('./logger');
const config = require('./config');
const { safeError, sanitizeCode, downloadToFile } = require('./utils');
const { rateLimit, startRateLimitCleanup } = require('./ratelimit');
const {
  sessions,
  loadUsersFromDisk,
  loadSessionsFromDisk,
  retryPendingSpacesUploads,
  startSessionPurge
} = require('./stores');
const { initAuthRoutes } = require('./auth');
const { initSessionRoutes } = require('./routes/sessions');
const { initJoinRoutes } = require('./routes/join');
const { initUploadRoutes } = require('./routes/uploads');
const { initCommentRoutes, startCommentCleanup } = require('./routes/comments');
const { initStarRoutes, startStarCleanup } = require('./routes/stars');
const { initHiddenRoutes, startHiddenCleanup } = require('./routes/hidden');
const { initPublicRoutes, startPublicCleanup } = require('./routes/public');
const { initMomentRoutes, startMomentCleanup } = require('./routes/moments');
const { initBillingWebhook, initBillingRoutes } = require('./routes/billing');
const { initAccountRoutes } = require('./routes/account');
const { initEventMatchRoutes } = require('./routes/event-matches');
const { startMobileListingSync, mobileSecretOk } = require('./mobile');
const growth = require('./growth');
const { initDiscordInteractions } = require('./moderation/discord-actions');
const { initCompositeRoutes, startCompositeCleanup } = require('./composite');
const { initSockets } = require('./sockets');
const { initAiReel } = require('./aireel');
const { loadCodesFromDisk } = require('./redemption');
const { loadFlagsFromDisk } = require('./killswitch');

// --- App + HTTP + Socket.IO ---
const app = express();
// nginx sits in front of this server, so req.ip would otherwise report
// the proxy's address (127.0.0.1) for every request — making per-IP
// limits global instead of per-client. '1' = trust exactly one hop.
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: config.ALLOWED_ORIGINS,
    methods: ['GET', 'POST']
  }
});

// --- Middleware ---
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      frameSrc: ["'self'", "https://www.youtube.com"],
            // Both domains stay allowed during the R2 migration window — old
      // sessions saved before the switch still have DO Spaces URLs baked
      // into their upload records, and those need to keep loading until
      // they age out per each tier's retentionDays.
      mediaSrc: ["'self'", "blob:", "https://peakbu-media.nyc3.cdn.digitaloceanspaces.com", config.SPACES_CDN_BASE],
      // MOBILE_PUBLIC_URL: mobile session thumbnails on /browse (m.peakabu.app).
      imgSrc: ["'self'", "data:", "https://peakbu-media.nyc3.cdn.digitaloceanspaces.com", config.SPACES_CDN_BASE, "https://i.ytimg.com", ...(process.env.MOBILE_PUBLIC_URL ? [process.env.MOBILE_PUBLIC_URL] : [])],
      connectSrc: ["'self'", "ws:", "wss:", "https://peakbu-media.nyc3.cdn.digitaloceanspaces.com", config.SPACES_CDN_BASE]
    }
  },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
}));
// Anonymous page-view counts (server/growth.js); before static so pages are seen.
app.use(growth.pageCounter);
// extensions: '/guide' serves public/guide.html, so site links stay clean.
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

// Serves public/privacy.html at /privacy (no .html in the URL) — matches
// the links already baked into the client's consent checkbox/modal.
app.get('/privacy', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'privacy.html'));
});
app.use(cors({ origin: config.ALLOWED_ORIGINS }));
initBillingWebhook(app);                        // raw body for Stripe — must stay above express.json
initDiscordInteractions(app);                   // staff alert buttons; raw body for Discord's signature, same rule
app.use(express.json({ limit: '1mb' }));
app.use(rateLimit);

// --- Static serving ---
// The player HTML must revalidate on every load. With no explicit
// Cache-Control, browsers apply HEURISTIC caching to HTML — they invent a
// freshness window (commonly 10% of the file's age since Last-Modified) and
// serve the cached copy for hours WITHOUT asking the server whether it
// changed. That silently ships a stale player to every user after a deploy.
//
// 'no-cache' does NOT disable caching. The browser still stores the file and
// still gets a cheap 304 when nothing changed — it simply may not reuse it
// without checking first. ETag/Last-Modified keep doing the real work, so
// this costs one conditional request per load, not a re-download.
app.use('/player', express.static(path.join(__dirname, '..', 'web-player'), {
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-cache');
  }
}));
app.use('/media', express.static(path.join(__dirname, 'uploads')));

// --- Tiny inline routes ---
app.get('/api/health', (req, res) => {
  res.json({ status: 'Peakabu server running', activeSessions: sessions.size });
});

app.get('/api/version', (req, res) => {
  res.json(config.LATEST_CLIENT_VERSION);
});

// Testing-phase banner data for the site, the PC client and the mobile host
// page, so the wording and dates live in one place (.env, see config.js).
app.get('/api/testing', (req, res) => {
  const T = config.TESTING, t6 = config.TIERS.t6;
  res.set('Cache-Control', 'public, max-age=60');
  res.json({
    active: T.enabled,
    startsAt: T.startsAt,
    endsAt: T.endsAt,
    bonusMonths: T.bonusMonths,
    bonusTier: config.TIERS[T.bonusTier].label,
    limits: { sessionsPerMonth: t6.sessionsPerMonth, hoursPerSession: t6.clipCap / 3600, playersPerSession: t6.memberCap }
  });
});

// --- Feature routes ---
initAuthRoutes(app);
initSessionRoutes(app);
initJoinRoutes(app);
initUploadRoutes(app, io);
initCommentRoutes(app, io);
initStarRoutes(app, io);
initHiddenRoutes(app, io);
initPublicRoutes(app);
initMomentRoutes(app);
initAccountRoutes(app);
initEventMatchRoutes(app);                      // event mode: matches + moments
initBillingRoutes(app);
initCompositeRoutes(app);
growth.initGrowthRoutes(app, { latestClient: () => config.LATEST_CLIENT_VERSION, secretOk: mobileSecretOk });
initSockets(io);

// --- Boot ---
loadUsersFromDisk();
loadSessionsFromDisk();
loadCodesFromDisk();
loadFlagsFromDisk();
retryPendingSpacesUploads();                    // boot: nothing in flight, retry everything
// Self-healing while running: a clip whose push to R2 failed used to wait
// for the next restart. The 10-minute age gate keeps this away from fresh
// uploads whose first push may still be queued; see stores.js.
setInterval(() => retryPendingSpacesUploads({ minAgeMs: 10 * 60 * 1000 }), 5 * 60 * 1000);
startRateLimitCleanup();
startSessionPurge();
startCompositeCleanup();
startCommentCleanup();
startStarCleanup();
startHiddenCleanup();
startPublicCleanup();
startMomentCleanup();
require('./account-deletion').startAccountDeletionSweep();
startMobileListingSync();
initAiReel({
  app,
  sessions,
  sanitizeCode,
  safeError,
  log,
  UPLOADS_DIR: config.UPLOADS_DIR,
  downloadToFile
});

server.listen(config.PORT, () => {
  log('info', 'server_start', { port: config.PORT });
});