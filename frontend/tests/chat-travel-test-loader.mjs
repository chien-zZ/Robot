import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createTravelHostBridgePlugin } from '../bundle-options.mjs';

const { outputFiles: [travelDemoIife] } = await build({
  entryPoints: [fileURLToPath(new URL('../src/chat-travel-demo.jsx', import.meta.url))],
  bundle: true,
  format: 'iife',
  globalName: '__echoTravelDemoBundle',
  target: 'es2022',
  write: false,
  plugins: [createTravelHostBridgePlugin()],
});

export function attachTravelDemoLoader(window, onCall) {
  window.__echoLoadTravelDemo = async () => {
    onCall?.();
    return window.eval(`${travelDemoIife.text}\n;__echoTravelDemoBundle;`);
  };
}
