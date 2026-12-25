import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { mirrorBase, releaseNames, repository, validateManifest } from './release-manifest.mjs';

const website = 'https://computer-use.starroy.com';
const locales = ['zh', 'zh-hant', 'en', 'ja'];

function readOptions() {
  return {
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  };
}

async function siteHasRelease(manifest, fetcher) {
  const sources = [
    `https://github.com/${repository}/releases/download/`,
    `${mirrorBase}/releases/`,
  ];
  const links = sources.flatMap(source => releaseNames(manifest.version)
    .filter(name => !name.endsWith('.json'))
    .map(name => `${source}${manifest.tag}/${name}`));
  const checks = await Promise.allSettled(locales.map(async locale => {
    const response = await fetcher(`${website}/${locale}/download`, readOptions());
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    const html = await response.text();
    const hrefs = new Set(Array.from(html.matchAll(/<a\s[^>]*\bhref="([^"]+)"/g), match => match[1])
      .filter(href => sources.some(source => href.startsWith(source))));
    return hrefs.size === links.length && links.every(link => hrefs.has(link));
  }));
  return checks.every(check => check.status === 'fulfilled' && check.value);
}

export async function deployWebsite(tag, hook, { fetcher = fetch, wait = delay } = {}) {
  if (!/^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(tag))
    throw new Error('Expected a stable website release tag.');
  const index = await fetcher(`${mirrorBase}/latest.json`, readOptions());
  if (!index.ok) throw new Error(`Could not read the current COS release index (HTTP ${index.status}).`);
  const manifest = validateManifest(await index.json());
  if (manifest.tag !== tag)
    throw new Error(`COS currently serves ${manifest.tag}, not the requested ${tag}.`);
  if (await siteHasRelease(manifest, fetcher)) return false;

  const url = URL.parse(hook ?? '');
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new Error('Set EDGEONE_WEBSITE_DEPLOY_HOOK to the production HTTPS deploy hook.');

  let response;
  try {
    response = await fetcher(url, { ...readOptions(), method: 'POST' });
  } catch {
    // Do not print transport errors for a URL that is itself a credential.
    throw new Error('The EdgeOne deploy hook could not be reached.');
  }
  if (!response.ok)
    throw new Error(`The EdgeOne deploy hook rejected the request (HTTP ${response.status}).`);
  await response.body?.cancel();

  const deadline = Date.now() + 8 * 60_000;
  for (let attempt = 0; attempt < 32 && Date.now() < deadline; attempt += 1) {
    await wait(15_000);
    if (await siteHasRelease(manifest, fetcher)) return true;
  }
  throw new Error(`EdgeOne accepted the deployment, but all four download pages did not converge to ${tag}. Check the EdgeOne build logs.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tag = process.env.RELEASE_TAG;
  try {
    const deployed = await deployWebsite(tag, process.env.EDGEONE_WEBSITE_DEPLOY_HOOK);
    console.log(deployed
      ? `Verified the new EdgeOne deployment of ${tag} in all four languages.`
      : `All four public download pages already serve ${tag}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
