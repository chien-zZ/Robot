import React from 'react';
import { createPortal } from 'react-dom';
import { Button, Drawer, Radio } from 'antd';
import { requestJson } from './http.js';
import { createRequestUuid, openStreamFetch } from './chat-api.js';
import { readDurableResponse } from './chat-durable.js';
import {
  applyTurnEvent, clearTurnRetry, ensureTravelSlot, resetTurnForRunning, setTurnOutcome,
} from './chat-transcript.js';

export const TRAVEL_DEMO_SCRIPT_URL = '/chat-travel-demo.js';
export const TRAVEL_DEMO_STYLE_URL = '/chat-travel.css';
export const TRAVEL_HOST_SYMBOL = Symbol.for('echo.chat.travelHost');

const STYLE_ATTR = 'data-travel-demo-style';
const FORWARD_METHODS = [
  'loadStatus', 'loadDraft', 'confirmDraft', 'withdrawDraft',
  'reviseDraft', 'selectReviseReceipt', 'selectReceipt', 'submitResume',
];

let cachedExt = null;

export function installTravelRuntimeHost() {
  globalThis[TRAVEL_HOST_SYMBOL] = {
    react: React,
    reactDom: { createPortal },
    antd: { Button, Drawer, Radio },
    http: { requestJson },
    chatApi: { createRequestUuid, openStreamFetch },
    chatDurable: { readDurableResponse },
    chatTranscript: { applyTurnEvent, clearTurnRetry, ensureTravelSlot, resetTurnForRunning, setTurnOutcome },
  };
}

function isValidExtension(mod) {
  return Boolean(
    mod
    && typeof mod.createController === 'function'
    && typeof mod.TaskPortals === 'function'
    && typeof mod.HeaderWidget === 'function',
  );
}

function toggleTravelStyle(active) {
  if (typeof document === 'undefined') return;
  const existing = document.querySelectorAll(`link[${STYLE_ATTR}]`);
  if (!active) return existing.forEach(el => el.remove());
  if (existing.length || !document.head) return;
  const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: TRAVEL_DEMO_STYLE_URL });
  link.setAttribute(STYLE_ATTR, '1');
  document.head.append(link);
}

async function importTravelExtension() {
  if (typeof globalThis.__echoLoadTravelDemo === 'function') return globalThis.__echoLoadTravelDemo();
  if (cachedExt) return cachedExt;
  const url = TRAVEL_DEMO_SCRIPT_URL;
  const mod = await import(url);
  if (isValidExtension(mod)) cachedExt = mod;
  return mod;
}

export function createTravelDemoProxy(deps) {
  let inner = null;
  let loadSeq = 0;
  let loading = false;
  const pendingOps = [];

  const enqueueOrRun = (kind, value) => {
    if (inner) return inner[kind](value);
    if (loading && deps.getUiState?.()?.travelDemo === true) {
      pendingOps.push({ kind, value, threadEpoch: deps.getThreadEpoch() });
    }
    return null;
  };

  function resetLocal() {
    loading = false;
    pendingOps.length = 0;
    inner?.clear();
    inner = null;
    toggleTravelStyle(false);
    deps.messages?.querySelectorAll('.turn-travel-slot:empty').forEach(el => el.remove());
  }

  async function activate(epoch) {
    const seq = ++loadSeq;
    loading = true;
    installTravelRuntimeHost();
    try {
      const mod = await importTravelExtension();
      if (seq !== loadSeq || epoch !== deps.getEpoch() || !deps.getAccount()) return null;
      if (deps.getUiState?.()?.travelDemo !== true || !isValidExtension(mod)) throw Error('unavailable');
      loading = false;
      toggleTravelStyle(true);
      inner = mod.createController(deps);
      deps.onPatch({ travelExt: mod });
      const te = deps.getThreadEpoch();
      for (const item of pendingOps.splice(0)) if (item.threadEpoch === te) inner[item.kind](item.value);
      return mod;
    } catch {
      if (seq !== loadSeq || epoch !== deps.getEpoch()) return null;
      resetLocal();
      deps.onPatch({ travelDemo: false, travelExt: null, travelTasks: [] });
      return null;
    }
  }

  const proxy = {
    activate,
    deactivate() {
      loadSeq += 1;
      resetLocal();
    },
    syncTurn: turn => enqueueOrRun('syncTurn', turn),
    discoverTurn: turn => enqueueOrRun('discoverTurn', turn),
    refreshTask: id => enqueueOrRun('refreshTask', id),
    onLeave: deps.onLeave,
    abort: () => inner?.abort(),
    clear() {
      pendingOps.length = 0;
      inner?.clear();
    },
  };
  for (const method of FORWARD_METHODS) proxy[method] = (...args) => (inner ? inner[method](...args) : null);
  return proxy;
}
