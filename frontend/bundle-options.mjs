export const bundleOptions = {
  entryPoints: ['src/app.js', 'src/app.css', 'src/chat.js', 'src/chat.css'],
  bundle: true,
  outdir: 'dist',
  format: 'esm',
  target: 'es2022',
};
