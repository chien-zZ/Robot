import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { addressesFor } from './url-reader.mjs';
import { McpError } from './mcp-http.mjs';

function trusted(endpoint) {
  try {
    const entries = JSON.parse(process.env.ROBOT_MCP_TRUSTED_ENDPOINTS ?? '[]');
    return Array.isArray(entries) && !endpoint.includes('*') && entries.includes(endpoint);
  } catch { return false; }
}

export function validEndpoint(value) {
  if (typeof value !== 'string' || value.length > 2048 || !URL.canParse(value) || /[?#\\\s]/u.test(value)) return false;
  const url = new URL(value);
  if (url.username || url.password || url.port === '0') return false;
  if (url.protocol === 'https:') return !trusted(url.href) || value === url.href;
  return value === url.href && /^http:\/\/127\.0\.0\.1:[1-9]\d*\/.+/u.test(value) && trusted(value);
}

export async function mcpAddresses(endpoint, { resolve = lookup, publicResolve, signal } = {}) {
  if (!validEndpoint(endpoint)) throw new McpError('endpoint');
  const url = new URL(endpoint);
  if (!trusted(endpoint)) return addressesFor(url, resolve, publicResolve, signal);
  const host = url.hostname.replace(/^\[|\]$/gu, '');
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await resolve(host, { all: true });
  const ranges = new Set(addresses.map(({ address }) => ipaddr.process(address).range()));
  if (ranges.size !== 1 || !['unicast', 'loopback', 'private', 'uniqueLocal'].includes([...ranges][0])) {
    throw new McpError('endpoint');
  }
  if (ranges.has('unicast')) return addressesFor(url, async () => addresses, publicResolve, signal);
  return addresses;
}
