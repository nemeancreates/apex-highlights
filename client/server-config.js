// ================================
// SERVER CONFIG — which Peakabu server this copy of the app talks to.
//
//   Installed live app:   https://peakabu.app (nothing to set)
//   Staging build:        npm run build:staging bakes in
//                         https://staging.peakabu.app (package.json
//                         "peakabuServer", via electron-builder.staging.js)
//   Running from source:  set PEAKABU_SERVER first, e.g. in PowerShell
//                         $env:PEAKABU_SERVER="https://staging.peakabu.app"
//                         then npm start --prefix client
//
// PEAKABU_SERVER is only read when running under the plain Electron binary
// (npm start), never by an installed app, so a real install can't be
// pointed somewhere else.
//
// Anything that isn't the live server runs as "Peakabu Staging": its own
// app data and login, its own buffer folder and FFmpeg log, its own
// peakabu-staging:// links, and no auto-update — so it never touches the
// real app. Used by main.js and index.html.
// ================================
const LIVE = 'https://peakabu.app';

function clean(u) {
  if (!u || typeof u !== 'string') return null;
  try {
    const x = new URL(u.trim());
    return x.protocol === 'https:' ? x.origin : null;   // https only
  } catch (e) {
    return null;
  }
}

function bakedIn() {
  try { return require('./package.json').peakabuServer || null; } catch (e) { return null; }
}

// Staging builds only: the build number baked in by electron-builder.staging.js.
function bakedBuild() {
  try { return require('./package.json').stagingBuild || null; } catch (e) { return null; }
}

const runningFromSource = /[\\/]electron(\.exe)?$/i.test(process.execPath || '');
const SERVER = (runningFromSource && clean(process.env.PEAKABU_SERVER)) || clean(bakedIn()) || LIVE;
const IS_LIVE = SERVER === LIVE;
const url = new URL(SERVER);

module.exports = Object.freeze({
  SERVER,
  IS_LIVE,
  HOST: url.hostname,
  PORT: url.port ? Number(url.port) : 443,
  PROTOCOL: IS_LIVE ? 'peakabu' : 'peakabu-staging',
  APP_DATA_NAME: IS_LIVE ? null : 'Peakabu Staging',
  BUFFER_NAME: IS_LIVE ? 'apex-highlights-buffer' : 'peakabu-staging-buffer',
  FFMPEG_LOG_NAME: IS_LIVE ? 'peakabu-ffmpeg.log' : 'peakabu-staging-ffmpeg.log',
  BUILD: IS_LIVE ? null : bakedBuild()   // staging build number, e.g. 20261129-1402
});
