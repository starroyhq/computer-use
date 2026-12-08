import { execFileSync } from 'node:child_process';
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { targetForArch } from '../../scripts/package-windows.mjs';
import { verifyBuildArtifacts } from './prepare-release.mjs';

async function main() {
  const [input, source, version, commit, arch] = process.argv.slice(2);
  if (process.platform !== 'win32' || process.arch !== arch || !source)
    throw new Error('Verify and install the signed package on the matching Windows architecture.');
  const target = targetForArch(arch);
  const { sourceInstaller, metadata } = await verifyBuildArtifacts(
    input, `windows-${arch}`, version, commit, { requireWindowsAuthenticode: true },
  );
  const { thumbprint, publisher } = metadata.installer.authenticode;
  const signer = fileURLToPath(new URL('./sign-windows-file.ps1', import.meta.url));
  execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File', signer, '-VerifyOnly', '-FilePath', sourceInstaller], {
    stdio: 'inherit',
    env: { ...process.env, CERTUM_THUMBPRINT: thumbprint, CERTUM_PUBLISHER_NAME: publisher },
  });
  const installer = resolve(source, 'artifacts', `Computer Use Windows ${target.label} Setup.exe`);
  await mkdir(dirname(installer), { recursive: true });
  await copyFile(sourceInstaller, installer);
  execFileSync(process.execPath, ['scripts/package-windows-installer.mjs', '--arch', arch, '--verify-only', '--smoke-test'], {
    cwd: source,
    stdio: 'inherit',
  });
}

main().catch(error => { console.error(error); process.exitCode = 1; });
