// Writes server/.env for the STAGING server only (run on the droplet from
// /opt/peak-abu-staging). Generates its own JWT secret, so nothing secret is
// ever typed or pasted. Refuses to overwrite an existing .env.
//
// Left out on purpose: R2/Spaces, Discord, Stripe, email, Mobile, Sentry.
// Staging can't charge anyone, email anyone, post to Discord or touch the
// real bucket; clips stay on the droplet's disk (server/uploads).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const target = path.join(__dirname, '..', '..', 'server', '.env');
if (!path.resolve(target).startsWith('/opt/peak-abu-staging/')) {
  console.error('Refusing: this script only writes the staging .env (/opt/peak-abu-staging).');
  process.exit(1);
}
if (fs.existsSync(target)) {
  console.error('Refusing: ' + target + ' already exists. Nothing changed.');
  process.exit(1);
}
const lines = [
  'PORT=3001',
  'JWT_SECRET=' + crypto.randomBytes(48).toString('hex'),
  'TESTING_PHASE=1',
  'ALLOWED_ORIGINS=https://staging.peakabu.app',
  'SITE_URL=https://staging.peakabu.app',
  ''
];
fs.writeFileSync(target, lines.join('\n'), { mode: 0o600 });
console.log('Wrote ' + target + ' (' + fs.statSync(target).size + ' bytes, owner-only).');
