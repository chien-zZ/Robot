import { build } from 'esbuild';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bundleOptions, ECHO_LOGO_SOURCE, optionalTravelEntryPoints, travelDemoBundleOptions,
} from './bundle-options.mjs';

const altchaWorker = fileURLToPath(import.meta.resolve('altcha/workers/pbkdf2'));

export async function buildFrontend({ rootDir = '.', outdir = 'dist', nodePaths = [] } = {}) {
  const absRoot = resolve(rootDir);
  const absOut = resolve(absRoot, outdir);
  const shared = { absWorkingDir: absRoot, outdir: absOut, ...(nodePaths.length ? { nodePaths } : {}) };
  const travelEntries = optionalTravelEntryPoints(absRoot);
  await mkdir(absOut, { recursive: true });
  await Promise.all([
    rm(join(absOut, 'chat-travel-demo.js'), { force: true }),
    rm(join(absOut, 'chat-travel.css'), { force: true }),
  ]);
  await build({ ...bundleOptions, ...shared });
  if (travelEntries.length) {
    await build({ ...travelDemoBundleOptions({ entryPoints: travelEntries }), ...shared });
  }
  await Promise.all([
    ...['index.html', 'chat.html', 'card-preview.html'].map(file => copyFile(join(absRoot, file), join(absOut, file))),
    copyFile(altchaWorker, join(absOut, 'altcha-worker.js')),
    copyFile(join(absRoot, ECHO_LOGO_SOURCE), outdir === 'dist' ? join(absRoot, 'dist/echo-logo.svg') : join(absOut, 'echo-logo.svg')),
  ]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildFrontend();
  console.log('管理后台已构建：dist');
}
