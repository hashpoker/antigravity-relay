import { sseEvents, deterministicId, log, now, stableStringify } from './util.ts';
import { netRequest, type NetResponse } from './net.ts';
import type { Account } from './accounts.ts';

export type UpstreamCall = {
  account: Account;
  cfg: any;
  token: string;
  model: string;
  /** Gemini GenerateContentRequest, passed through byte-for-byte except optional sessionId. */
  request: any;
  sessionKey: string;
  prefixKey: string;
  requestId: string;
  /** raw mode: let the caller choose the exact v1internal method */
  method?: string;
  /** raw Cloud Code envelope mode: caller supplied the full envelope already */
  rawEnvelope?: any;
  stream: boolean;
  extraHeaders?: Record<string, string>;
  signal?: AbortSignal;
  baseUrlIndex?: number;
};

export type ErrorKind = '401' | '403' | '429' | '5xx' | 'network' | 'client' | 'stream';

export type Classified = {
  kind: ErrorKind;
  retryable: boolean;
  message: string;
  status: number;
  retryAfterMs?: number;
  canSwitchBeforeOutput: boolean;
};

export function classify(status: number, raw: string, err?: any, beforeOutput = true): Classified {
  const msg = (err?.message || raw || '').slice(0, 400);
  let kind: ErrorKind = 'client';
  let retryable = false;
  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate.?limit|too many requests/i.test(msg)) { kind = '429'; retryable = true; }
  else if (status === 401 || /UNAUTHENTICATED|invalid_grant|token.?expired/i.test(msg)) { kind = '401'; retryable = true; }
  else if (status === 403 || /PERMISSION_DENIED|forbidden|not eligible|403/i.test(msg)) { kind = '403'; retryable = true; }
  else if (status >= 500 || status === 0) { kind = status === 0 ? 'network' : '5xx'; retryable = true; }
  else if (/timeout|ECONN|socket|aborted|fetch failed|EOF|TLS/i.test(msg)) { kind = 'network'; retryable = true; }
  let retryAfterMs: number | undefined;
  const m = msg.match(/retry(?:After| in)?[^\d]{0,20}(\d+)\s*(s|sec|ms)?/i);
  if (m) retryAfterMs = Math.min(120000, Number(m[1]) * (m[2] === 'ms' ? 1 : 1000));
  return {
    kind,
    retryable: retryable && beforeOutput,
    message: msg,
    status,
    retryAfterMs,
    canSwitchBeforeOutput: beforeOutput,
  };
}

/** Headers mirror what the desktop client sends. Nothing random per request. */
export function fingerprintHeaders(a: Account, cfg: any, token: string, stream: boolean): Record<string, string> {
  return {
    'content-type': 'application/json',
    'authorization': `Bearer ${token}`,
    'user-agent': a.userAgent || cfg.upstream.userAgent,
    ...(stream ? { 'accept': 'text/event-stream' } : {}),
    ...(cfg.upstream.extraHeaders || {}),
  };
}

/**
 * Wrap a Gemini request in the Cloud Code envelope.
 * `request` is never normalized, reordered, stripped or re-serialized by field:
 * JSON.stringify preserves insertion order, so the upstream cache prefix stays stable.
 */
export function buildEnvelope(call: UpstreamCall): any {
  if (call.rawEnvelope) return call.rawEnvelope;
  const request = call.request;
  const env: any = {
    model: call.model,
    project: call.account.project_id,
    requestType: request?.requestType || 'agent',
    userAgent: 'antigravity',
    requestId: call.requestId,
    request,
    metadata: { ideType: 'ANTIGRAVITY', ...(call.cfg.upstream.metadata || {}) },
  };
  if (!env.project) delete env.project;
  if (call.cfg.fingerprint?.injectSessionId && request && typeof request === 'object') {
    if (request.sessionId === undefined) request.sessionId = deterministicId(call.sessionKey, 's-');
  }
  if (call.cfg.fingerprint?.strictPassthrough) {
    delete env.requestType;
    delete env.userAgent;
    delete env.metadata;
  }
  return env;
}

export async function callUpstream(call: UpstreamCall): Promise<NetResponse> {
  const urls: string[] = call.cfg.upstream.baseUrls || [];
  const base = urls[(call.baseUrlIndex ?? 0) % Math.max(1, urls.length)];
  const method = call.method || 'streamGenerateContent';
  const wantsSse = call.method ? /stream/i.test(call.method) : true;
  const url = `${base}/${call.cfg.upstream.apiVersion}:${method}${wantsSse ? '?alt=sse' : ''}`;
  const envelope = buildEnvelope(call);
  const body = stableStringify(envelope);
  const headers = { ...fingerprintHeaders(call.account, call.cfg, call.token, call.stream), ...(call.extraHeaders || {}) };
  log('debug', `upstream ${call.account.id} method=${method} bytes=${Buffer.byteLength(body)} requestId=${call.requestId}`);
  return netRequest(url, {
    method: 'POST',
    headers,
    body,
    timeoutMs: call.cfg.upstream?.firstByteTimeoutMs ?? 180000,
    proxy: call.account.proxy,
  });
}

/** Iterate upstream chunks with first-byte and idle watchdogs.
 *  Timers are always cleared on the success path so they cannot destroy a live stream later. */
export async function* upstreamEvents(
  res: NetResponse,
  cfg: any,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const first = cfg.upstream?.firstByteTimeoutMs ?? 180000;
  const idle = cfg.upstream?.idleTimeoutMs ?? 300000;
  let gotFirst = false;
  const stream: any = res.stream;
  const iterator: AsyncIterator<Uint8Array> = stream[Symbol.asyncIterator]();
  const onAbort = () => { try { stream.destroy(new Error('client_aborted')); } catch { /* already gone */ } };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const label = gotFirst ? 'upstream_idle_timeout' : 'upstream_first_byte_timeout';
      const wait = gotFirst ? idle : first;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          try { stream.destroy(new Error(label)); } catch { /* already gone */ }
          reject(new Error(label));
        }, wait);
        timer.unref?.();
      });
      let r: IteratorResult<Uint8Array>;
      const pending = iterator.next();
      pending.catch(() => { /* avoid unhandled rejection when the watchdog wins */ });
      try { r = await Promise.race([pending, timeout]); }
      finally { if (timer) clearTimeout(timer); }
      if (r.done) break;
      gotFirst = true;
      yield r.value;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Parse either an SSE stream or a whole JSON array response into GenerateContentResponse-ish objects. */
export async function* parseUpstream(chunks: AsyncIterable<Uint8Array>, isSSE: boolean): AsyncGenerator<any> {
  if (!isSSE) {
    const parts: Buffer[] = [];
    for await (const c of chunks) parts.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const text = Buffer.concat(parts).toString('utf8');
    let data: any;
    try { data = JSON.parse(text); } catch { throw new Error(`non-json upstream response: ${text.slice(0, 200)}`); }
    const list = Array.isArray(data) ? data : (data.response || data.responses || [data]);
    for (const item of list) yield item;
    return;
  }
  for await (const ev of sseEvents(chunks)) {
    const raw = ev.data.trim();
    if (!raw || raw === '[DONE]') continue;
    let parsed: any;
    try { parsed = JSON.parse(raw); } catch { log('warn', `unparsable SSE chunk: ${raw.slice(0, 120)}`); continue; }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      if (item?.error) {
        const code = Number(item.error.code) || 0;
        throw Object.assign(new Error(item.error.message || 'upstream error'), { status: code, upstreamError: item.error });
      }
      yield item.response ?? item;
    }
  }
}

export function usageOf(chunk: any): { prompt: number; completion: number; cached: number } {
  const u = chunk?.usageMetadata || chunk?.usage || {};
  return {
    prompt: Number(u.promptTokenCount || u.inputTokens || 0),
    completion: Number(u.candidatesTokenCount || u.outputTokens || 0),
    cached: Number(u.cachedContentTokenCount || u.cacheReadInputTokens || u.cachedTokens || 0),
  };
}

export function computePrefixKey(request: any, model: string, cfg: any): string {
  const n = cfg.cache?.prefixMessages ?? 2;
  const contents = Array.isArray(request?.contents) ? request.contents.slice(0, Math.max(1, n)) : [];
  return deterministicId(stableStringify({ model, systemInstruction: request?.systemInstruction ?? null, prefix: contents }));
}

export function computeSessionKey(request: any, model: string, cfg: any, headerKey?: string): string {
  if (headerKey) return deterministicId(String(headerKey));
  if (request?.sessionId) return deterministicId(String(request.sessionId));
  return computePrefixKey(request, model, cfg);
}

export function computeRequestId(sessionKey: string, envelope: any, cfg: any): string {
  if (!cfg.fingerprint?.reuseRequestIdOnRetry) return `agent-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return deterministicId(`${sessionKey}|${stableStringify(envelope)}`, 'agent-');
}

export function isSSEHeaders(res: NetResponse): boolean {
  const ct = String(res.headers['content-type'] || '');
  return /text\/event-stream/i.test(ct);
}

export { now };
