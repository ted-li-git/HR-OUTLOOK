'use strict';

const path = require('path');
const { execFileSync } = require('child_process');

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const appPath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`
  );
  const entitlements = path.join(context.packager.projectDir, 'build', 'entitlements.mac.plist');

  // 无开发者证书时也进行 ad-hoc 签名，避免 Apple Silicon 因缺少签名而拒绝启动。
  execFileSync('/usr/bin/codesign', [
    '--force',
    '--deep',
    '--sign', '-',
    '--timestamp=none',
    '--entitlements', entitlements,
    appPath
  ], { stdio: 'inherit' });

  execFileSync('/usr/bin/codesign', [
    '--verify',
    '--deep',
    '--strict',
    '--verbose=2',
    appPath
  ], { stdio: 'inherit' });
};
