import http from 'node:http';
import https from 'node:https';
import ipaddr from 'ipaddr.js';
import { pinnedLookup } from './url-reader.mjs';

export class McpError extends Error {
  constructor(code, { transient = false, retryAt = null, localQueue = false } = {}) {
    super(code);
    this.code = code;
    this.transient = transient;
    this.retryAt = retryAt;
    this.localQueue = localQueue;
  }
}

export function elapsed(metrics, key, started) {
  if (metrics) metrics[key] = (metrics[key] ?? 0) + performance.now() - started;
}

export async function timed(metrics, key, work) {
  const started = performance.now();
  try { return await work(); }
  finally { elapsed(metrics, key, started); }
}

function matchPin(addresses, remote) {
  if (!ipaddr.isValid(remote)) return;
  const connected = ipaddr.process(remote).toNormalizedString();
  return addresses.find(({ address }) => ipaddr.process(address).toNormalizedString() === connected);
}

export function requestMcp(url, { addresses, signal, headers, data, connectMs, beforeSend, method, connection, metrics }) {
  return new Promise((resolve, reject) => {
    const timeout = AbortSignal.timeout(connectMs);
    const started = performance.now();
    let sentAt, permission;
    if (metrics) {
      metrics.connections ??= 0;
      metrics.socketReuses ??= 0;
    }
    // An Agent can carry a previous request's lookup into a replacement socket.
    const lookup = (host, options, callback) => pinnedLookup(connection?.pin ?? addresses)(host, options, callback);
    const tls = url.protocol === 'https:';
    const req = (tls ? https : http).request(url, {
      method: 'POST', agent: connection?.agent ?? false, signal, headers, lookup,
    }, response => {
      if (sentAt !== undefined && method === 'tools/call') elapsed(metrics, 'callWaitMs', sentAt);
      if (sentAt === undefined) {
        response.destroy();
        reject(new McpError('network', { transient: true }));
        return;
      }
      sentAt = undefined;
      permission.then(() => resolve(response), error => {
        response.destroy();
        reject(error);
      });
    });
    const connectFailed = () => req.destroy(new McpError('timeout', { transient: true }));
    timeout.addEventListener('abort', connectFailed, { once: true });
    req.once('socket', socket => {
      const assertReady = () => {
        signal.throwIfAborted();
        if (req.destroyed || socket.destroyed) throw new McpError('network', { transient: true });
      };
      const ready = () => {
        timeout.removeEventListener('abort', connectFailed);
        permission = (async () => {
          assertReady();
          await beforeSend(method, () => {
            assertReady();
            req.end(data);
            if (metrics && req.reusedSocket) metrics.socketReuses++;
            sentAt = performance.now();
          }, assertReady);
        })();
        permission.catch(error => req.destroy(error));
      };
      if (req.reusedSocket) {
        ready();
        return;
      }
      let tcpAt;
      socket.once('connect', () => {
        tcpAt = performance.now();
        elapsed(metrics, 'tcpMs', started);
        if (metrics) metrics.connections++;
      });
      socket.once(tls ? 'secureConnect' : 'connect', () => {
        if (tls && tcpAt !== undefined) elapsed(metrics, 'tlsMs', tcpAt);
        const pin = matchPin(connection?.pin ?? addresses, socket.remoteAddress);
        if (!pin) {
          req.destroy(new McpError('endpoint'));
          return;
        }
        if (connection) connection.pin = [pin];
        ready();
      });
    });
    req.once('error', error => {
      if (sentAt !== undefined && method === 'tools/call') elapsed(metrics, 'callWaitMs', sentAt);
      reject(error);
    });
    req.once('close', () => timeout.removeEventListener('abort', connectFailed));
  });
}
