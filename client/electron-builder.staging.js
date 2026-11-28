// ================================
// STAGING BUILD — npm run build:staging
// Same app as the real build, but a separate "Peakabu Staging" install that
// talks to https://staging.peakabu.app (see server-config.js):
//   - own app id, name, install folder and uninstall entry
//   - own peakabu-staging:// invite links, so staging invites never open
//     the real app
//   - ships as a zip (see win below)
//   - output in dist-staging/, never mixed with real installers
// Never upload these installers to R2 releases or the Microsoft Store.
// ================================
const base = require('./package.json').build;

module.exports = {
  ...base,
  appId: 'app.peakabu.staging',
  productName: 'Peakabu Staging',
  extraMetadata: { peakabuServer: 'https://staging.peakabu.app' },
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
    artifactName: 'peakabu-staging-${version}-win.zip'
  },
  nsis: {
    ...base.nsis,
    include: 'build/installer-staging.nsh',
    artifactName: 'peak-abu-staging-setup-${version}.exe'
  }
};
