import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import type { IncomingMessage } from 'node:http';
import { log } from './util.ts';

export type NetInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  /** override the process-wide proxy choice for this single call */
  proxy?: string;
};

export type NetResponse = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  stream: IncomingMessage;
  text: () => Promise<string>;
  json: () => Promise<any>;
};

let cachedProxy: string | null | undefined;
let probing: Promise<string | null> | undefined;
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });
const proxyAgents = new Map<string, https.Agent>();

function getProxyAgent(proxyStr: string): https.Agent {
  let agent = proxyAgents.get(proxyStr);
  if (agent) return agent;
  agent = new https.Agent({ keepAlive: true, maxSockets: 64 });
  (agent as any).createConnection = (opts: any, cb: any) => {
    const target = new URL(`https://${opts.servername || opts.host}:${opts.port || 443}`);
    tunnel(proxyStr, target).then((sock) => cb(null, sock), (err) => cb(err));
  };
  proxyAgents.set(proxyStr, agent);
  return agent;
}

function envProxy(): string | undefined {
  return process.env.AGY_UPSTREAM_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || undefined;
}

function tcpReachable(host: string, port: number, ms = 700): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.setTimeout(ms, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/**
 * Pick a working egress once. Explicit AGY_UPSTREAM_PROXY wins; otherwise we
 * probe the configured env proxy then the common local system-proxy ports,
 * and finally fall back to direct. This is deliberately runtime-detected:
 * no environment-specific values are baked into the relay.
 */
export async function resolveProxy(): Promise<string | null> {
  if (cachedProxy !== undefined) return cachedProxy;
  if (probing) return probing;
  probing = (async () => {
    const explicit = process.env.AGY_UPSTREAM_PROXY;
    if (explicit === 'direct' || explicit === 'none') {
      cachedProxy = null;
      log('info', 'egress: direct (explicit)');
      return null;
    }
    const candidates: (string | null)[] = [];
    if (explicit) candidates.push(explicit);
    const env = envProxy();
    if (env && !candidates.includes(env)) candidates.push(env);
    for (const port of [7897, 7890, 1087, 10809]) {
      const candidate = `http://127.0.0.1:${port}`;
      if (!candidates.includes(candidate) && await tcpReachable('127.0.0.1', port)) candidates.push(candidate);
    }
    candidates.push(null);
    for (const c of candidates) {
      if (c === null) { cachedProxy = null; log('info', 'egress: direct (no proxy)'); return null; }
      try {
        const ok = await canConnect(c);
        if (ok) { cachedProxy = c; log('info', `egress: proxy ${c}`); return c; }
      } catch { /* try next */ }
    }
    cachedProxy = null;
    return null;
  })().finally(() => { probing = undefined; });
  return probing;
}

function canConnect(proxy: string): Promise<boolean> {
  const p = new URL(proxy);
  const target = 'daily-cloudcode-pa.googleapis.com:443';
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: p.hostname,
      port: Number(p.port || 80),
      method: 'CONNECT',
      path: target,
      headers: { Host: target, ...(p.username ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}` } : {}) },
      timeout: 4000,
    });
    req.once('connect', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode === 200);
    });
    req.once('timeout', () => { req.destroy(); resolve(false); });
    req.once('error', (e) => reject(e));
    req.end();
  });
}

function tunnel(proxyStr: string, target: URL): Promise<tls.TLSSocket> {
  const p = new URL(proxyStr);
  const authority = `${target.hostname}:${Number(target.port || 443)}`;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: p.hostname,
      port: Number(p.port || 80),
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority, 'Proxy-Connection': 'keep-alive', ...(p.username ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}` } : {}) },
      timeout: 15000,
    });
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`proxy CONNECT ${res.statusCode}`));
        return;
      }
      const secured = tls.connect({ socket, servername: target.hostname }, () => resolve(secured));
      secured.once('error', reject);
    });
    req.once('timeout', () => { req.destroy(); reject(new Error('proxy CONNECT timeout')); });
    req.once('error', reject);
    req.end();
  });
}

/** Raw HTTPS request with optional CONNECT proxy (keep-alive pooled). Returns as soon as headers arrive. */
export async function netRequest(urlStr: string, init: NetInit = {}): Promise<NetResponse> {
  const url = new URL(urlStr);
  // Plain HTTP is only used by the local mock upstream in the e2e test.
  const plainHttp = url.protocol === 'http:';
  const proxy = plainHttp ? null : (init.proxy === undefined ? await resolveProxy() : (init.proxy || null));
  const headers: Record<string, string> = { ...(init.headers || {}) };
  if (init.body !== undefined && !headers['content-length']) headers['content-length'] = String(Buffer.byteLength(init.body));

  return new Promise((resolve, reject) => {
    const options: any = {
      method: init.method || 'GET',
      headers,
      hostname: url.hostname,
      port: url.port || (plainHttp ? 80 : 443),
      path: url.pathname + url.search,
      servername: url.hostname,
      agent: plainHttp ? false : (proxy ? getProxyAgent(proxy) : httpsAgent),
    };
    const transport = plainHttp ? http : https;
    const req = transport.request(options, (res) => {
      const text = async () => {
        const parts: Buffer[] = [];
        for await (const c of res) parts.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        return Buffer.concat(parts).toString('utf8');
      };
      resolve({ status: res.statusCode || 0, headers: res.headers, stream: res, text, json: async () => JSON.parse(await text()) });
    });
    const timeout = init.timeoutMs ?? 30000;
    req.setTimeout(timeout, () => req.destroy(new Error(`request timeout ${timeout}ms`)));
    req.once('error', reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

export async function fetchJson(urlStr: string, init: NetInit = {}): Promise<{ status: number; headers: any; data: any; raw: string }> {
  const res = await netRequest(urlStr, init);
  const raw = await res.text();
  let data: any = null;
  try { data = JSON.parse(raw); } catch { /* keep raw */ }
  return { status: res.status, headers: res.headers, data, raw };
}
