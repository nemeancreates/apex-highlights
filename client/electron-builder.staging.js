// ================================
// STAGING BUILD — npm run build:staging
// Same app as the real build, but a separate "Peakabu Staging" install that
// talks to https://staging.peakabu.app (see server-config.js):
//   - own app id, name, install folder and uninstall entry
//   - own peakabu-staging:// invite links (build/installer-staging.nsh), so
//     staging invites never open the real app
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
  protocols: [{ name: 'Peakabu Staging Session', schemes: ['peakabu-staging'] }],
  nsis: {
    ...base.nsis,
    include: 'build/installer-staging.nsh',
    artifactName: 'peak-abu-staging-setup-${version}.exe'
  }
};
