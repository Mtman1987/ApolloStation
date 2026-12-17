import {existsSync, mkdirSync, chmodSync, createWriteStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {createBrotliDecompress} from 'node:zlib';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';

// Lean Chromium provisioning for the tiny Hostless nodes: stream the pinned
// @sparticuz Chromium brotli directly from the CDN and decompress it.
// No npm install (wedged Node 2, verified 2026-12-17), no Playwright
// import (root devDependency, pruned on Hostless), no smoke launch.
const VERSION = '153.0.0';
const BASE = `https://unpkg.com/@sparticuz/chromium@${VERSION}/bin`;

export async function localBrowserPath() {
  if (process.env.HMO_TEST_BROWSER_PATH) {
    if (!existsSync(process.env.HMO_TEST_BROWSER_PATH)) throw Error('HMO_TEST_BROWSER_PATH does not exist');
    return process.env.HMO_TEST_BROWSER_PATH;
  }
  if (process.platform !== 'linux' || process.arch !== 'x64') throw Error('Install your native browser with npx playwright install chromium, or set HMO_TEST_BROWSER_PATH');
  const root = fileURLToPath(new URL('./local-browser/', import.meta.url));
  mkdirSync(root, {recursive: true});
  const runtime = join(root, 'runtime');
  const binary = join(runtime, 'chromium');
  if (existsSync(join(runtime, 'ready')) && existsSync(binary)) return binary;
  mkdirSync(runtime, {recursive: true});
  const download = async (name, target) => {
    const response = await fetch(`${BASE}/${name}`, {signal: AbortSignal.timeout(300000)});
    if (!response.ok || !response.body) throw Error(`Chromium download failed: HTTP ${response.status}`);
    await pipeline(response.body, createBrotliDecompress(), createWriteStream(target));
  };
  await download('chromium.br', binary);
  chmodSync(binary, 0o755);
  // SwiftShader GL libs the binary links against; fonts are optional.
  const swiftshaderTar = join(runtime, 'swiftshader.tar');
  await download('swiftshader.tar.br', swiftshaderTar);
  const extracted = spawnSync('tar', ['--no-same-owner', '-xf', swiftshaderTar, '-C', runtime], {stdio: 'inherit'});
  if (extracted.status !== 0) throw Error('Local browser swiftshader extraction failed');
  await writeFile(join(runtime, 'ready'), `chromium-${VERSION}\n`);
  return binary;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(await localBrowserPath());
