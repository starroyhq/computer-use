import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compilerArguments, readPeMachine, verifyInstallerFile } from '../../scripts/package-windows-installer.mjs';
import { targetForArch } from '../../scripts/package-windows.mjs';
import { verifyBuildArtifacts } from './prepare-release.mjs';
import { digestFile } from './release-manifest.mjs';

const signer = fileURLToPath(new URL('./sign-windows-file.ps1', import.meta.url));

async function signInstaller({ input, source, version, commit, target, thumbprint, publisher, compiler }) {
  const platform = `windows-${target.npmArch}`;
  const { sourceArchive, sourceInstaller, metadata } = await verifyBuildArtifacts(input, platform, version, commit);
  if (metadata.installer.authenticode !== undefined) throw new Error(`${platform} already has signing metadata.`);
  const stage = await mkdtemp(join(tmpdir(), 'computer-use-certum-'));
  const originalScript = join(source, 'windows', 'installer', 'ComputerUse.iss');
  const signingScript = join(dirname(originalScript), 'ComputerUse.certum.iss');
  let createdSigningScript = false;
  try {
    execFileSync('tar.exe', ['-xf', sourceArchive, '-C', stage], { stdio: 'inherit' });
    const sourceDir = join(stage, basename(target.output));
    const packageVersion = JSON.parse(await readFile(join(sourceDir, 'package.json'), 'utf8')).version;
    if (packageVersion !== version || await readPeMachine(join(sourceDir, 'ComputerUse.WindowsHost.exe')) !== target.peMachine)
      throw new Error(`Verified CI archive does not contain ${platform} version ${version}.`);

    const script = await readFile(originalScript, 'utf8');
    if (!script.startsWith('\ufeff') || !/^\[Setup\]\r?$/m.test(script) || /^\s*(SignTool|SignedUninstaller|SignedUninstallerDir)\s*=/m.test(script))
      throw new Error('Unexpected Inno Setup script layout for signing.');
    const outputDir = join(stage, 'output');
    const signedUninstallerDir = join(stage, 'uninstaller');
    await mkdir(outputDir);
    await mkdir(signedUninstallerDir);
    const signedSetup = '[Setup]\r\nSignTool=certum\r\nSignedUninstaller=yes\r\nSignedUninstallerDir={#CertumUninstallerDir}';
    await writeFile(signingScript, script.replace(/^\[Setup\]\r?$/m, signedSetup), { flag: 'wx' });
    createdSigningScript = true;
    const receipt = join(stage, 'signing-receipts.txt');
    const signCommand = 'pwsh.exe -NoProfile -NonInteractive -File $q' + signer + '$q -FilePath $f';
    const args = compilerArguments({ version, arch: target.npmArch, sourceDir, outputDir, outputName: 'setup', script: signingScript });
    args.unshift(`/DCertumUninstallerDir=${signedUninstallerDir}`, `--signtool=certum=${signCommand}`);
    execFileSync(compiler, args, {
      stdio: 'inherit',
      env: { ...process.env, CERTUM_SIGNING_RECEIPTS: receipt },
      timeout: 900_000,
    });

    const installer = join(outputDir, 'setup.exe');
    await verifyInstallerFile(installer);
    const { sha256, bytes } = await digestFile(installer);
    const signedHashes = new Set((await readFile(receipt, 'utf8')).trim().split(/\r?\n/));
    if (!signedHashes.has(sha256) || signedHashes.size < 2)
      throw new Error('Inno Setup did not sign and verify both the installer and the uninstaller.');
    await copyFile(installer, sourceInstaller);
    await writeFile(`${sourceInstaller}.sha256`, `${sha256}  ${basename(sourceInstaller)}\n`);
    metadata.installer = {
      ...metadata.installer, bytes, sha256,
      authenticode: { provider: 'certum', publisher, thumbprint, timestamped: true },
    };
    metadata.verification += ' Installer and uninstaller Authenticode signatures and timestamps verified.';
    await writeFile(sourceInstaller.replace(/-setup\.exe$/, '.json'), JSON.stringify(metadata, null, 2) + '\n');
    const verified = await verifyBuildArtifacts(input, platform, version, commit, { requireWindowsAuthenticode: true });
    if (verified.digest !== metadata.sha256) throw new Error('The portable archive changed during signing.');
    console.log(`Verified signed ${platform} installer; portable ZIP SHA-256 remains ${verified.digest}`);
  } finally {
    if (createdSigningScript) await rm(signingScript, { force: true });
    await rm(stage, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}

async function main() {
  const [input, source, version, commit] = process.argv.slice(2);
  const { INNO_SETUP_COMPILER: compiler, CERTUM_PUBLISHER_NAME: publisher } = process.env;
  const thumbprint = process.env.CERTUM_THUMBPRINT?.toUpperCase();
  if (process.platform !== 'win32' || process.arch !== 'x64' || !input || !source || !compiler ||
      !/^[A-F0-9]{40}$/.test(thumbprint ?? '') || !publisher?.trim() || !(await stat(compiler)).isFile())
    throw new Error('Run this script on the Windows x64 release runner with Inno Setup and Certum configured.');
  for (const arch of ['x64', 'arm64']) {
    await signInstaller({ input: resolve(input), source: resolve(source), version, commit, target: targetForArch(arch), thumbprint, publisher, compiler });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
