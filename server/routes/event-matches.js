// ================================
// EVENT MATCHES ROUTE — GET /sessions/:code/event-matches (event mode
// step 3). An event session's clips as matches and moments, built by
// event-matches.js. Same viewing rules as GET /sessions/:code/uploads:
// members-only sessions need a member's login or the host's watch link,
// and moments the host hid stay hidden from everyone else.
// ================================
const { sanitizeCode } = require('../utils');
const { createRateLimiter } = require('../ratelimit');
const { sessions } = require('../stores');
const { uploadsForViewer } = require('./hidden');
const { isOnHold } = require('../moderation/legal-hold');
const access = require('../session-access');
const { buildMatches } = require('../event-matches');

const limiter = createRateLimiter({ windowMs: 60000, max: 30 });

function initEventMatchRoutes(app) {
  app.get('/sessions/:code/event-matches', limiter, (req, res) => {
    const code = sanitizeCode(req.params.code);
    if (!code) return res.status(400).json({ error: 'Invalid session code' });
    const session = sessions.get(code);
    if (!session || isOnHold(code)) return res.status(404).json({ error: 'Session not found' });
    if (session.mode !== 'event') return res.status(404).json({ error: 'Not an event session' });
    if (!access.canView(req, session)) return res.status(403).json({ error: access.MEMBERS_ONLY_MSG, restricted: true });
    const uploads = uploadsForViewer(req, session, session.uploads || []);
    res.json(buildMatches(session, uploads));
  });
}

module.exports = { initEventMatchRoutes };
