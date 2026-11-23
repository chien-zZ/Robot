import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';

await mkdir('dist', { recursive: true });
await build({ entryPoints: ['src/app.js', 'src/app.css', 'src/chat.js', 'src/chat.css'],
  bundle: true, outdir: 'dist', format: 'esm', target: 'es2022' });
await Promise.all(['index.html', 'chat.html'].map(file => copyFile(file, 'dist/' + file)));
console.log('管理后台已构建：dist');
