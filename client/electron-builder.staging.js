// ================================
// STAGING BUILD — npm run build:staging
// Same app as the real build, but a separate "Peakabu Staging" install that
// talks to https://staging.peakabu.app (see server-config.js):
//   - own app id, name, install folder and uninstall entry
//   - own peakabu-staging:// invite links, so staging invites never open
//     the real app
//   - ships as a zip (see win below)
//   - output in dist-staging/, never mixed with real installers
//   - every build gets its own build number (the date and time it was
//     built), in the zip's name and on the app's version tag, so testers
//     can tell which one they have
// Never upload these installers to R2 releases or the Microsoft Store.
// ================================
const base = require('./package.json').build;

// Build number: when this build was made, e.g. 20261129-1402.
const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const BUILD = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;

module.exports = {
  ...base,
  appId: 'app.peakabu.staging',
  productName: 'Peakabu Staging',
  extraMetadata: { peakabuServer: 'https://staging.peakabu.app', stagingBuild: BUILD },
  directories: { ...base.directories, output: 'dist-staging' },
  // electron-builder only skips its OWN output folder automatically. The
  // real build's dist/ (every old installer, ~5 GB) must be left out by
  // hand here, or it gets packed into the staging app.
  files: [...base.files, '!dist/**', '!dist-staging/**'],
  protocols: [{ name: 'Peakabu Staging Session', schemes: ['peakabu-staging'] }],
  // A zip, not an installer: building an NSIS installer runs the unsigned
  // installer once to make its uninstaller, which Smart App Control blocks.
  // Testers unzip and run "Peakabu Staging.exe"; the app registers its own
  // peakabu-staging:// links on first launch (main.js). Delete the folder
  // to uninstall.
  win: {
    ...base.win,
    target: [{ target: 'zip', arch: ['x64'] }],
    artifactName: 'peakabu-staging-${version}-b' + BUILD + '-win.zip'
  },
  nsis: {
    ...base.nsis,
    include: 'build/installer-staging.nsh',
    artifactName: 'peak-abu-staging-setup-${version}.exe'
  }
};
