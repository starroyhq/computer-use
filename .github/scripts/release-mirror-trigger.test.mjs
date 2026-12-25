import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deployWebsite } from './deploy-website.mjs';
import { mirrorBase, releaseNames, repository } from './release-manifest.mjs';

const normalizeNewlines = text => text.replace(/\r\n/g, '\n');
const release = normalizeNewlines(readFileSync(new URL('../workflows/release.yml', import.meta.url), 'utf8'));
const mirror = normalizeNewlines(readFileSync(new URL('../workflows/mirror-release.yml', import.meta.url), 'utf8'));

function extractDispatch(workflow) {
  const dispatch = normalizeNewlines(workflow).match(/^  dispatch_mirror:\n(?:.*\n|\n)*?(?=^  [a-z_]+:\n|$(?![\s\S]))/m)?.[0];
  assert.ok(dispatch, 'The release workflow must dispatch its mirror separately');
  const shell = dispatch.match(/^        run: \|\n((?:          .*\n)+)/m)?.[1].replace(/^          /gm, '');
  assert.ok(shell, 'Exercise the actual dispatch shell, not a test copy');
  return { dispatch, shell };
}

const { dispatch, shell } = extractDispatch(release);
// The production job runs on Ubuntu; this executable gh stub requires POSIX paths.
const bashFixture = { skip: process.platform === 'win32' ? 'Ubuntu Bash execution fixture; static workflow checks still run on Windows' : false };

function runDispatch(t, tag, exitCode = 0, verifyUpload = 'false') {
  const dir = mkdtempSync(join(tmpdir(), 'release-mirror-trigger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = join(dir, 'calls.jsonl');
  const summary = join(dir, 'summary.md');
  writeFileSync(calls, '');
  writeFileSync(summary, '');
  writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
require('node:fs').appendFileSync(process.env.DISPATCH_CALLS, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(Number(process.env.DISPATCH_EXIT_CODE));
`, { mode: 0o700 });
  const result = spawnSync('bash', ['-c', shell], {
    encoding: 'utf8', timeout: 5_000,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RELEASE_TAG: tag,
      GITHUB_REPOSITORY: 'starroyhq/computer-use', GITHUB_STEP_SUMMARY: summary,
      GH_TOKEN: 'test-only-token', VERIFY_UPLOAD: verifyUpload, DISPATCH_CALLS: calls, DISPATCH_EXIT_CODE: String(exitCode) },
  });
  assert.ifError(result.error);
  return { ...result, calls: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)), summary: readFileSync(summary, 'utf8') };
}

test('dispatch extraction accepts both LF and Windows CRLF workflow checkouts', () => {
  assert.deepEqual(extractDispatch(release.replace(/\n/g, '\r\n')), { dispatch, shell });
  assert.equal(normalizeNewlines(mirror.replace(/\n/g, '\r\n')), mirror);
});

test('successful publication is required and only the dispatch job receives Actions write', () => {
  assert.match(dispatch, /runs-on: ubuntu-24\.04/);
  assert.match(dispatch, /shell: bash/);
  assert.match(dispatch, /needs: \[source, publish\]/);
  assert.match(dispatch, /if: always\(\) && needs\.source\.result == 'success' && needs\.publish\.result == 'success'/);
  assert.match(dispatch, /permissions:\n      actions: write\n    env:/);
  assert.match(dispatch, /RELEASE_TAG: v\$\{\{ needs\.source\.outputs\.version \}\}/);
  assert.equal(release.match(/actions: write/g)?.length, 1);
  assert.doesNotMatch(dispatch, /COS_SECRET|contents: write/);
  assert.match(release, /concurrency:\n  group: \$\{\{ inputs\.windows_signing_candidate && 'windows-signing-candidate' \|\| 'official-release-publish' \}\}\n  cancel-in-progress: false\n  queue: max/);
  assert.match(mirror, /concurrency:\n  group: official-release-publish\n  cancel-in-progress: false\n  queue: max/);
});

test('Windows signing candidates require both architecture checks and skip publication', () => {
  const sign = release.split('\n  sign_windows:')[1].split('\n  verify_windows:')[0];
  const verify = release.split('\n  verify_windows:')[1].split('\n  publish:')[0];
  const publish = release.split('\n  publish:')[1].split('\n  dispatch_mirror:')[0];
  assert.match(sign, /runs-on: windows-2025[\s\S]*environment: certum-signing/);
  assert.match(verify, /needs: \[source, sign_windows\]/);
  assert.match(verify, /arch: x64\n\s+os: windows-2025\n\s+- arch: arm64\n\s+os: windows-11-arm/);
  assert.match(publish, /needs: \[source, notarize_macos, verify_windows\]/);
  assert.match(publish, /!inputs\.windows_signing_candidate[\s\S]*needs\.verify_windows\.result == 'success'/);
  assert.doesNotMatch(sign + verify, /contents: write|actions: write/);
});

test('dispatch queues the exact stable tag on main and returns without polling the locked mirror', bashFixture, t => {
  const result = runDispatch(t, 'v0.9.0');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [['workflow', 'run', 'mirror-release.yml', '--repo', 'starroyhq/computer-use', '--ref', 'main', '-f', 'tag=v0.9.0', '-f', 'verify_upload=false']]);
  assert.match(result.summary, /Queued Mirror published Release for v0\.9\.0/);
  assert.match(result.summary, /separate Actions run/);
});

test('manual acceptance flag is opt-in and wired to the mirror probe', () => {
  assert.match(release, /verify_mirror_upload:\n(?:.*\n){2}        default: false\n        type: boolean/);
  assert.match(dispatch, /VERIFY_UPLOAD: \$\{\{ inputs\.verify_mirror_upload && 'true' \|\| 'false' \}\}/);
  assert.match(mirror, /if: inputs\.verify_upload/);
});

test('manual acceptance flag is forwarded and invalid values are rejected', bashFixture, t => {
  const result = runDispatch(t, 'v0.9.0', 0, 'true');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls[0].slice(-2), ['-f', 'verify_upload=true']);
  const invalid = runDispatch(t, 'v0.9.0', 0, 'invalid');
  assert.equal(invalid.status, 1);
  assert.deepEqual(invalid.calls, []);
});

test('invalid or prerelease tags never reach the dispatch API', bashFixture, t => {
  for (const tag of ['', 'v01.9.0', 'v0.9.0-beta.1', 'main', 'v0.9.0\n-f tag=v1.0.0', 'v0.9.0; echo injected']) {
    const result = runDispatch(t, tag);
    assert.equal(result.status, 1, tag);
    assert.deepEqual(result.calls, [], tag);
    assert.equal(result.summary, '', tag);
  }
});

test('dispatch API failures fail the job without claiming COS was queued or verified', bashFixture, t => {
  const result = runDispatch(t, 'v0.9.0', 23);
  assert.equal(result.status, 23);
  assert.equal(result.calls.length, 1);
  assert.equal(result.summary, '');
});

test('website deployment follows mirror success on main with its own environment and read-only token', () => {
  const [publish, deploy] = mirror.split('\n  deploy_website:\n');
  assert.match(publish, /promote mirror-assets/);
  assert.doesNotMatch(publish, /EDGEONE_WEBSITE_DEPLOY_HOOK/);
  assert.match(deploy, /needs: mirror/);
  assert.match(deploy, /!cancelled\(\) && github\.ref == 'refs\/heads\/main' && \(needs\.mirror\.result == 'success' \|\| inputs\.website_only\)/);
  assert.match(deploy, /permissions:\n      contents: read\n    environment: website-deployment/);
  assert.match(deploy, /EDGEONE_WEBSITE_DEPLOY_HOOK: \$\{\{ secrets\.EDGEONE_WEBSITE_DEPLOY_HOOK \}\}/);
  assert.match(publish, /mirror:\n    name: Verify published bytes and mirror\n    if: \$\{\{ !inputs\.website_only \}\}/);
});

const version = '1.2.0';
const tag = `v${version}`;
const hook = 'https://edgeone.example/deploy/test-only';
const names = releaseNames(version);
const manifest = {
  schemaVersion: 1, repository, version, tag, commit: 'a'.repeat(40), publishedAt: '2026-12-08T15:51:07Z',
  assets: [...names, 'SKILL.md', 'LICENSE.md', 'release-notes.md']
    .map(name => ({ name, bytes: 1, sha256: 'b'.repeat(64) })),
};
const validPage = [
  `https://github.com/${repository}/releases/download/${tag}`,
  `${mirrorBase}/releases/${tag}`,
].flatMap(source => names.filter(name => !name.endsWith('.json'))
  .map(name => `<a href="${source}/${name}">Download</a>`)).join('');

function websiteFixture({ publishedPage = () => '', index = manifest, post } = {}) {
  const calls = [];
  let requested = false;
  return {
    calls,
    fetcher(url, init) {
      assert.equal(init.redirect, 'error');
      url = String(url);
      calls.push([url, init.method]);
      if (url === `${mirrorBase}/latest.json`) return Response.json(index);
      if (url === hook) {
        assert.equal(init.method, 'POST');
        requested = true;
        return post ? post() : new Response(null, { status: 202 });
      }
      assert.match(url, /^https:\/\/computer-use\.starroy\.com\/(zh|zh-hant|en|ja)\/download$/);
      return new Response(publishedPage(url, requested));
    },
  };
}

test('website deployment requires the exact promoted COS index and performs no writes for a mismatched tag', async () => {
  const fixture = websiteFixture();
  await assert.rejects(deployWebsite('v1.1.0', hook, fixture), /COS currently serves v1\.2\.0/);
  assert.deepEqual(fixture.calls, [[`${mirrorBase}/latest.json`, undefined]]);
});

test('a live release skips the hook and a stale release must converge in all four locales', async () => {
  const live = websiteFixture({ publishedPage: () => validPage });
  assert.equal(await deployWebsite(tag, hook, live), false);
  assert.equal(live.calls.length, 5);
  let attempts = 0;
  const mixedPage = validPage + validPage.replaceAll(tag, 'v1.1.0');
  const fixture = websiteFixture({
    publishedPage(url, requested) {
      if (!requested) return '';
      return url.endsWith('/ja/download') && attempts === 1 ? mixedPage : validPage;
    },
  });
  assert.equal(await deployWebsite(tag, hook, { ...fixture, wait: async () => { attempts += 1; } }), true);
  assert.equal(attempts, 2);
  assert.deepEqual(fixture.calls.filter(([, method]) => method === 'POST'), [[hook, 'POST']]);
});

test('an invalid hook, a failed request and an accepted deployment with stale pages are reported separately', async () => {
  const fixture = websiteFixture();
  await assert.rejects(deployWebsite(tag, 'http://edgeone.example/deploy', fixture), /Set EDGEONE_WEBSITE_DEPLOY_HOOK/);
  assert.equal(fixture.calls.length, 5);
  const disconnected = websiteFixture({ post() { throw new Error(hook); } });
  await assert.rejects(deployWebsite(tag, hook, disconnected), { message: 'The EdgeOne deploy hook could not be reached.' });
  const forbidden = websiteFixture({ post: () => new Response(hook, { status: 403 }) });
  await assert.rejects(deployWebsite(tag, hook, forbidden), { message: 'The EdgeOne deploy hook rejected the request (HTTP 403).' });
  await assert.rejects(deployWebsite(tag, hook, { ...fixture, wait: async () => {} }), /did not converge to v1\.2\.0/);
  assert.deepEqual(fixture.calls.filter(([, method]) => method === 'POST'), [[hook, 'POST']]);
});
