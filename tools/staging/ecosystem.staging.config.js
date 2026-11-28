// PM2 config for the STAGING server only (event-mode testing).
//
// Why this exists: root's shell on the droplet has the LIVE server's secrets
// exported, and PM2 hands the caller's environment to the app. Node's
// --env-file never overrides a variable that's already set, so staging was
// picking up the live R2 keys, JWT secret, Discord bot token, etc.
//
// This config gives staging ONLY what's in its own server/.env (written by
// make-env.js), plus PATH/HOME so FFmpeg can be found:
//   - filter_env: true drops everything inherited from the shell.
//   - As a second guard, any live-secret-looking name from the shell that
//     isn't in staging's .env is set to '' (the server treats '' as unset).
//
// Start:  pm2 start /opt/peak-abu-staging/tools/staging/ecosystem.staging.config.js
const fs = require('fs');
const path = require('path');

const ROOT = '/opt/peak-abu-staging';
const envFile = path.join(ROOT, 'server', '.env');

function readEnvFile(p) {
  const out = {};
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

const fileEnv = readEnvFile(envFile);
if (!fileEnv.JWT_SECRET || !fileEnv.PORT) {
  throw new Error('staging server/.env is missing JWT_SECRET or PORT — run tools/staging/make-env.js');
}

const SECRETISH = /^(SPACES_|R2_|JWT_|ANTHROPIC|OPENAI|DISCORD_|STRIPE_|RESEND|SMTP_|MAIL_|MOBILE_|SENTRY|ADMIN_|BILLING|CSAM|NCMEC|AIREEL|GROWTH|PEAKABU_|TESTING_|ALLOWED_|SITE_URL|MS_STORE|ANDROID_|MODERATION_|ALLOW_UNSCANNED|PORT$|NODE_ENV$)/;
const blanks = {};
for (const k of Object.keys(process.env)) {
  if (SECRETISH.test(k) && !(k in fileEnv)) blanks[k] = '';
}

module.exports = {
  apps: [{
    name: 'peak-abu-staging',
    script: path.join(ROOT, 'server', 'index.js'),
    cwd: ROOT,
    filter_env: true,
    env: Object.assign({ PATH: process.env.PATH, HOME: process.env.HOME || '/root' }, blanks, fileEnv)
  }]
};
