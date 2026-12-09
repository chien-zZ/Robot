import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { bundleOptions, ECHO_LOGO_SOURCE } from './bundle-options.mjs';

const altchaWorker = fileURLToPath(import.meta.resolve('altcha/workers/pbkdf2'));

await mkdir('dist', { recursive: true });
await build(bundleOptions);
await Promise.all([
  ...['index.html', 'chat.html', 'card-preview.html'].map(file => copyFile(file, 'dist/' + file)),
  copyFile(altchaWorker, 'dist/altcha-worker.js'),
  copyFile(ECHO_LOGO_SOURCE, 'dist/echo-logo.svg'),
]);
console.log('管理后台已构建：dist');
