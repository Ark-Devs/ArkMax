// electron-builder afterPack hook: stamp the ArkMax icon into the exe.
// (signAndEditExecutable is off because its tool download needs symlink rights on Windows, which also skips the icon.)
const path = require('path');
const rcedit = require('rcedit');

exports.default = async (ctx) => {
  if (ctx.electronPlatformName !== 'win32') return;
  const exe = path.join(ctx.appOutDir, ctx.packager.appInfo.productFilename + '.exe');
  await rcedit(exe, {
    icon: path.join(__dirname, '..', 'icon.ico'),
    'version-string': { ProductName: 'ArkMax', FileDescription: 'ArkMax' },
  });
};
