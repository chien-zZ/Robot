export const ECHO_LOGO_URL = '/echo-logo.svg';
export const ECHO_LOGO_SOURCE = 'src/assets/echo-logo.svg';

export const bundleOptions = {
  entryPoints: [
    'src/app.js',
    'src/app.css',
    'src/chat.js',
    'src/chat.css',
    'src/card-preview.js',
    'src/card-preview.css',
  ],
  bundle: true,
  outdir: 'dist',
  format: 'esm',
  target: 'es2022',
  conditions: ['import'],
  external: [ECHO_LOGO_URL],
};
