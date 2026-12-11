import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

export type Json = Record<string, any>;

export type ApiKeyConfig = {
  key: string;
  name?: string;
  enabled?: boolean;
  admin?: boolean;
  rpm?: number;
  concurrent?: number;
  dailyTokens?: number;
};

export type UpstreamConfig = {
  baseUrls: string[];
  apiVersion: string;
  userAgent: string;
  clientId: string;
  clientSecret: string;
  tokenUrl: string;
  metadata?: Record<string, string>;
  extraHeaders?: Record<string, string>;
  firstByteTimeoutMs?: number;
  idleTimeoutMs?: number;
};

export type FingerprintConfig = {
  injectSessionId: boolean;
  reuseRequestIdOnRetry: boolean;
  strictPassthrough: boolean;
};

export type CacheConfig = {
  prefixMessages: number;
  stickyTtlMs: number;
  quotaRefreshMs: number;
  metadataRefreshConcurrency?: number;
};

export type SchedulerConfig = {
  maxConcurrencyPerAccount: number;
  serializeSameSession: boolean;
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  quotaFloorPct?: number;
  failDedupeMs?: number;
  sessionLockTimeoutMs?: number;
  cooldownMs: Record<string, number>;
};

export type Config = {
  port: number;
  host: string;
  apiKeys: Array<string | ApiKeyConfig>;
  upstream: UpstreamConfig;
  fingerprint: FingerprintConfig;
  cache: CacheConfig;
  scheduler: SchedulerConfig;
  accountsFile?: string;
  accountsDir?: string;
  modelsFile?: string;
  usageFile?: string;
  stateFile?: string;
  watchConfig?: boolean;
};

export const ROOT = resolve(import.meta.dirname, '..');

export function loadJson<T = Json>(rel: string, fallback?: T): T {
  const p = resolve(ROOT, rel);
  if (!existsSync(p)) {
    if (fallback !== undefined) return fallback;
    throw new Error(`missing config file: ${p}`);
  }
  return JSON.parse(readFileSync(p, 'utf8')) as T;
}

/** Merge config/local.json and AGY_CONFIG over the defaults, one level deep: sections (upstream, scheduler...) merge; arrays/scalars replace */
export function mergeConfig<T extends Json>(base: T, overlay: Json): T {
  const merged: Json = { ...base, ...overlay };
  for (const key of Object.keys(base)) {
    if (base[key] && typeof base[key] === 'object' && !Array.isArray(base[key]) && overlay[key]) {
      merged[key] = { ...base[key], ...overlay[key] };
    }
  }
  return merged as T;
}

export function loadConfig(): Config {
  let merged = mergeConfig(loadJson<Config>('config/default.json'), loadJson<Json>('config/local.json', {}));
  const envFile = process.env.AGY_CONFIG;
  if (envFile) merged = mergeConfig(merged, JSON.parse(readFileSync(envFile, 'utf8')));
  if (process.env.AGY_PORT) merged.port = Number(process.env.AGY_PORT);
  if (process.env.AGY_HOST) merged.host = process.env.AGY_HOST;
  if (process.env.AGY_API_KEYS) merged.apiKeys = process.env.AGY_API_KEYS.split(',').filter(Boolean);
  if (process.env.AGY_USAGE_FILE) merged.usageFile = process.env.AGY_USAGE_FILE;
  if (process.env.AGY_STATE_FILE) merged.stateFile = process.env.AGY_STATE_FILE;
  if (process.env.AGY_CLIENT_ID) merged.upstream = { ...merged.upstream, clientId: process.env.AGY_CLIENT_ID };
  if (process.env.AGY_CLIENT_SECRET) merged.upstream = { ...merged.upstream, clientSecret: process.env.AGY_CLIENT_SECRET };
  return merged;
}

/** Deterministic serialization. Never reorder keys: upstream prefix caching is byte-sensitive. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(value);
}

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function hashUnit(seed: string): number {
  const h = createHash('sha256').update(seed).digest();
  return h.readUInt32BE(0) / 0x100000000;
}

export function deterministicId(seed: string, prefix = ''): string {
  return prefix + sha256Hex(seed).slice(0, 32);
}

export function redact(input: string): string {
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]{12,}/gi, '$1<redacted>')
    .replace(/(1\/\/[A-Za-z0-9._\-]{20,})/g, '<refresh_token>')
    .replace(/(ya29\.[A-Za-z0-9._\-]{20,})/g, '<access_token>')
    .replace(/([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '<email>');
}

let verbose = process.env.AGY_VERBOSE === '1';

export function log(level: 'info' | 'warn' | 'error' | 'debug', msg: string, extra?: unknown): void {
  if (level === 'debug' && !verbose) return;
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${redact(msg)}`;
  const sink = level === 'error' ? console.error : console.log;
  if (extra === undefined) sink(line);
  else sink(line, redact(typeof extra === 'string' ? extra : stableStringify(extra)));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function jitter(ms: number): number {
  return Math.round(ms * (0.8 + Math.random() * 0.4));
}

export async function readBody(req: any, limitBytes = 64 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += b.length;
    if (size > limitBytes) throw new HttpError(413, 'request body too large');
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class HttpError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.body = body ?? { error: { message, type: 'relay_error' } };
  }
}

/** SSE line framer tolerant to CRLF, multi-line data, and non-SSE JSON arrays. */
export async function* sseEvents(stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>): AsyncGenerator<{ data: string; raw: string }> {
  const decoder = new TextDecoder();
  let buf = '';
  let dataLines: string[] = [];
  let rawLines: string[] = [];
  const it: AsyncIterator<Uint8Array> = Symbol.asyncIterator in stream
    ? (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
    : (stream as ReadableStream<Uint8Array>).getReader() as any;

  const next = async (): Promise<IteratorResult<Uint8Array>> => {
    if ('read' in it && typeof (it as any).read === 'function') {
      const r = await (it as any).read();
      if (r.done) return { done: true, value: undefined };
      return { done: false, value: r.value };
    }
    return await (it as any).next();
  };

  for (;;) {
    const r = await next();
    if (r.done) break;
    buf += decoder.decode(r.value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      rawLines.push(line);
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      } else if (line === '') {
        if (dataLines.length) {
          yield { data: dataLines.join('\n'), raw: rawLines.join('\n') };
          dataLines = [];
          rawLines = [];
        } else {
          rawLines = [];
        }
      }
    }
  }
  buf += decoder.decode();
  if (buf.trim()) {
    const tail = buf.replace(/\r$/, '');
    rawLines.push(tail);
    if (tail.startsWith('data:')) dataLines.push(tail.slice(5).replace(/^ /, ''));
  }
  if (dataLines.length) yield { data: dataLines.join('\n'), raw: rawLines.join('\n') };
}

export function sseWrite(res: any, event: string | null, data: unknown): void {
  if (event) res.write(`event: ${event}\n`);
  const payload = typeof data === 'string' ? data : stableStringify(data);
  for (const line of payload.split('\n')) res.write(`data: ${line}\n`);
  res.write('\n');
}

export function jsonHeaders(extra: Json = {}): Json {
  return { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra };
}

export function sendJson(res: any, status: number, body: unknown, extra: Json = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, jsonHeaders(extra));
  res.end(stableStringify(body));
}

export function now(): number { return Date.now(); }
