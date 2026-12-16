const path = require('path');
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses');

exports.default = async function afterPack(context) {
    const { appOutDir, packager, electronPlatformName } = context;
    const executable =
        electronPlatformName === 'win32'
            ? `${packager.appInfo.productFilename}.exe`
            : electronPlatformName === 'darwin'
                ? `${packager.appInfo.productFilename}.app`
                : packager.executableName;

    await flipFuses(path.join(appOutDir, executable), {
        version: FuseVersion.V1,
        [FuseV1Options.RunAsNode]: false,
        [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
        [FuseV1Options.EnableNodeCliInspectArguments]: false,
        [FuseV1Options.OnlyLoadAppFromAsar]: true,
        [FuseV1Options.EnableCookieEncryption]: true,
    });
    console.log(`  • fuses aplicados a ${executable}`);
};