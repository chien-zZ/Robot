import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const ECHO_LOGO_URL = '/echo-logo.svg';
export const ECHO_LOGO_SOURCE = 'src/assets/echo-logo.svg';
export const TRAVEL_DEMO_SCRIPT_URL = '/chat-travel-demo.js';
export const TRAVEL_DEMO_STYLE_URL = '/chat-travel.css';

const TRAVEL_SCRIPT_FILES = [
  'src/chat-travel-demo.jsx',
  'src/chat-travel.js',
  'src/chat-travel.jsx',
  'src/chat-travel-approvals.jsx',
  'src/chat-travel-api.js',
];
const HOST_REF = "globalThis[Symbol.for('echo.chat.travelHost')]";
const HOST_BRIDGE = {
  react: `export default ${HOST_REF}.react;`,
  'react-dom': `export const { createPortal } = ${HOST_REF}.reactDom;`,
  antd: `export const { Button, Drawer, Radio } = ${HOST_REF}.antd;`,
  './http.js': `export const { requestJson } = ${HOST_REF}.http;`,
  './chat-api.js': `export const { createRequestUuid, openStreamFetch } = ${HOST_REF}.chatApi;`,
  './chat-durable.js': `export const { readDurableResponse } = ${HOST_REF}.chatDurable;`,
  './chat-transcript.js': `export const {
    applyTurnEvent, clearTurnRetry, ensureTravelSlot, resetTurnForRunning, setTurnOutcome,
  } = ${HOST_REF}.chatTranscript;`,
};

export const bundleOptions = {
  entryPoints: ['src/app.js', 'src/app.css', 'src/chat.js', 'src/chat.css', 'src/card-preview.js', 'src/card-preview.css'],
  bundle: true,
  outdir: 'dist',
  format: 'esm',
  target: 'es2022',
  conditions: ['import'],
  external: [ECHO_LOGO_URL, TRAVEL_DEMO_SCRIPT_URL, TRAVEL_DEMO_STYLE_URL],
};

export function createTravelHostBridgePlugin() {
  return {
    name: 'echo-travel-host-bridge',
    setup(build) {
      build.onResolve(
        { filter: /^(react|react-dom|antd|\.\/(?:http|chat-api|chat-durable|chat-transcript)\.js)$/ },
        args => ({ path: args.path, namespace: 'echo-travel-host' }),
      );
      build.onLoad({ filter: /.*/, namespace: 'echo-travel-host' }, args => ({
        contents: HOST_BRIDGE[args.path],
        loader: 'js',
      }));
    },
  };
}

export function optionalTravelEntryPoints(rootDir = '.') {
  const entries = [];
  if (TRAVEL_SCRIPT_FILES.every(file => existsSync(join(rootDir, file)))) {
    entries.push(join(rootDir, TRAVEL_SCRIPT_FILES[0]));
  }
  if (existsSync(join(rootDir, 'src/chat-travel.css'))) {
    entries.push(join(rootDir, 'src/chat-travel.css'));
  }
  return entries;
}

export function travelDemoBundleOptions({ rootDir = '.', outdir = 'dist', entryPoints = optionalTravelEntryPoints(rootDir) } = {}) {
  return {
    entryPoints,
    bundle: true,
    outdir,
    format: 'esm',
    target: 'es2022',
    conditions: ['import'],
    plugins: [createTravelHostBridgePlugin()],
  };
}
