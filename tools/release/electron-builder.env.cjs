const packageJson = require('../../package.json');

/**
 * Per-environment electron-builder config. `package.json`'s `build` block is
 * the single source of truth; this layers only the test/prod differences on it.
 * Both are live (the release workflow reads package.json, `npm run dist:*` this
 * file), and written separately they drifted: REPLACE.WITH placeholders reached
 * an appx manifest. Spreading the base prevents that.
 */
const base = packageJson.build;

/*
 * macOS signing: `mac.identity` "-" ad-hoc signs the bundle; without it the
 * prebuilt Electron signature survives and downloads report "damaged".
 * No `entitlements` key, deliberately: a file REPLACES electron-builder's
 * defaults (incl. `allow-jit`), and one with only `disable-library-validation`
 * killed the app at startup. That build warning is advisory (smoke-packaged.mjs
 * launches the app on macOS CI); if acted on, carry the full default set too.
 */

const env = process.env.NEURON_BUILD_ENV === 'test' ? 'test' : 'prod';
const isTest = env === 'test';
const productName = isTest ? 'Neuron Test' : 'Neuron';
const appId = isTest ? `${base.appId}.test` : base.appId;
const version = isTest ? `${packageJson.version}-beta.0` : packageJson.version;
const output = isTest ? 'release/test' : 'release/prod';
const artifactProduct = productName.replace(/\s+/g, '-');

module.exports = {
  ...base,
  appId,
  productName,
  artifactName: `${artifactProduct}-${version}-${'${os}'}-${'${arch}'}.${'${ext}'}`,
  directories: { output },
  extraMetadata: {
    name: isTest ? 'neuron-test' : packageJson.name,
    version,
  },
  win: {
    ...base.win,
    // A test build is never signed; signing it would only produce warnings
    // about a certificate nobody should trust.
    signAndEditExecutable: !isTest,
  },
  nsis: {
    ...base.nsis,
    differentialPackage: !isTest,
    shortcutName: productName,
    uninstallDisplayName: productName,
  },
  appx: {
    ...base.appx,
    // Identity comes from package.json. Only the pieces that must differ
    // between a side-loaded test package and the Store one are touched, so a
    // Partner Center value can never be present on one path and missing on the
    // other.
    applicationId: isTest ? 'NeuronTest' : base.appx.applicationId,
    // NOT productName. Package/Properties/DisplayName must exactly match a name
    // reserved in Partner Center, and the product's own name has no bearing on
    // what that reservation says. Tying the two together is what got the first
    // upload rejected: "uses a display name that you have not reserved".
    displayName: isTest ? `${base.appx.displayName} Test` : base.appx.displayName,
    identityName: isTest ? `${base.appx.identityName}.Test` : base.appx.identityName,
  },
  portable: {
    ...base.portable,
    artifactName: `${artifactProduct}-${version}-${'${os}'}-${'${arch}'}-portable.${'${ext}'}`,
  },
  publish: isTest ? null : base.publish,
};
