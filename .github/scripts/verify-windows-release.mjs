import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { targetForArch } from '../../scripts/package-windows.mjs';
import { verifyBuildArtifacts } from './prepare-release.mjs';
import { digestFile, repository } from './release-manifest.mjs';

// Use the public unsigned installers to test the first signed release's upgrade path.
const unsignedInstallerSha256 = {
  x64: '8a8101098f24600f6ec4af5a1fce3b25f760325092e3ece5efb0024df4bbc33b',
  arm64: '53b2a95e57d26c4c9e918348b049275cf500f62c26dc48b5298196182cf11390',
};

async function main() {
  const [input, source, version, commit, arch] = process.argv.slice(2);
  if (process.platform !== 'win32' || process.arch !== arch || !source)
    throw new Error('Verify and install the signed package on the matching Windows architecture.');
  const target = targetForArch(arch);
  const { sourceInstaller, metadata } = await verifyBuildArtifacts(
    resolve(input), `windows-${arch}`, version, commit, { requireWindowsAuthenticode: true },
  );
  const { thumbprint, publisher } = metadata.installer.authenticode;
  const signer = fileURLToPath(new URL('./sign-windows-file.ps1', import.meta.url));
  const verifySignature = path => execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File', signer, '-VerifyOnly', '-FilePath', path], {
    stdio: 'inherit',
    env: { ...process.env, CERTUM_THUMBPRINT: thumbprint, CERTUM_PUBLISHER_NAME: publisher },
  });
  const { smokeTestInstaller, verifyInstallerFile } = await import(pathToFileURL(resolve(source, 'scripts/package-windows-installer.mjs')).href);
  await verifyInstallerFile(sourceInstaller);
  verifySignature(sourceInstaller);
  await smokeTestInstaller(sourceInstaller, target, { verifyUninstaller: verifySignature });

  if (version === '1.2.0') {
    const baseline = '1.1.0';
    const file = `computer-use-${baseline}-windows-${arch}-setup.exe`;
    const directory = await mkdtemp(join(tmpdir(), 'computer-use-upgrade-'));
    try {
      const path = join(directory, file);
      execFileSync('curl.exe', ['--fail', '--location', '--retry', '3', '--max-time', '300', '--output', path,
        `https://github.com/${repository}/releases/download/v${baseline}/${file}`], { stdio: 'inherit', timeout: 360_000 });
      if ((await digestFile(path)).sha256 !== unsignedInstallerSha256[arch]) throw new Error(`Unexpected checksum for ${file}.`);
      await smokeTestInstaller(sourceInstaller, target, {
        previousInstaller: { path, version: baseline },
        verifyUninstaller: verifySignature,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
