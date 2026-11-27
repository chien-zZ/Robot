import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { bundleOptions } from './bundle-options.mjs';

await mkdir('dist', { recursive: true });
await build(bundleOptions);
await Promise.all(['index.html', 'chat.html'].map(file => copyFile(file, 'dist/' + file)));
console.log('管理后台已构建：dist');
