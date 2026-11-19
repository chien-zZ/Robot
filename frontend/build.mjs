import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';

await mkdir('dist', { recursive: true });
await build({ entryPoints: ['src/app.js', 'src/app.css'], bundle: true, outdir: 'dist', format: 'esm', target: 'es2022' });
await copyFile('index.html', 'dist/index.html');
console.log('管理后台已构建：dist');
