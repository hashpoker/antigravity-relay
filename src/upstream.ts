import { sseEvents, deterministicId, log, now, stableStringify, type Config } from './util.ts';
import { netRequest, type NetResponse } from './net.ts';
import type { Account } from './accounts.ts';

export type UpstreamCall = {
  account: Account;
  cfg: Config;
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
  /** pre-serialized request JSON (from the dispatcher), reused to avoid re-stringifying the body */
  requestJson?: string;
  stream: boolean;
  extraHeaders?: Record<string, string>;
  signal?: AbortSignal;
  baseUrlIndex?: number;
};

export type ErrorKind = '401' | '403' | '429' | '5xx' | 'network' | 'client' | 'stream';
export type RateLimitReason = 'quota' | 'rate' | 'capacity';

export type Classified = {
  kind: ErrorKind;
  reason?: RateLimitReason;
  retryable: boolean;
  message: string;
  status: number;
  retryAfterMs?: number;
  canSwitchBeforeOutput: boolean;
};

export function classify(status: number, raw: string, err?: any, beforeOutput = true): Classified {
  const full = String(err?.message || raw || '');
  const msg = full.slice(0, 400);
  let kind: ErrorKind = 'client';
  let reason: RateLimitReason | undefined;
  let retryable = false;
  // body match uses upstream status enums only: bare "quota"/"rate limit" prose in a 400 must stay a client error
  if (status === 429 || /RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|RATE_LIMIT_EXCEEDED|MODEL_CAPACITY_EXHAUSTED|too many requests/i.test(full)) {
    kind = '429';
    retryable = true;
    if (/MODEL_CAPACITY_EXHAUSTED|capacity|overloaded/i.test(full)) reason = 'capacity';
    else if (/QUOTA_EXHAUSTED|quotaReset|daily.?quota|insufficient.?quota/i.test(full)) reason = 'quota';
    else reason = 'rate';
  }
  else if (status === 401 || /UNAUTHENTICATED|invalid_grant|token.?expired/i.test(msg)) { kind = '401'; retryable = true; }
  else if (status === 403 || /PERMISSION_DENIED|forbidden|not eligible/i.test(msg)) { kind = '403'; retryable = true; }
  else if (status >= 500 || status === 0) { kind = status === 0 ? 'network' : '5xx'; retryable = true; }
  else if (/timeout|ECONN|socket|aborted|fetch failed|EOF|TLS/i.test(msg)) { kind = 'network'; retryable = true; }
  let retryAfterMs: number | undefined;
  const delayMatch = full.match(/"(?:retryDelay|quotaResetDelay)"\s*:\s*"(\d+(?:\.\d+)?)(ms|s|m|h)?"/i)
    || msg.match(/retry(?:After| in)?[^\d]{0,20}(\d+(?:\.\d+)?)\s*(ms|s|sec|m|min)?/i);
  if (delayMatch) {
    const n = Number(delayMatch[1]);
    const unit = (delayMatch[2] || 's').toLowerCase();
    const mult = unit === 'ms' ? 1 : (unit === 'm' || unit === 'min' ? 60_000 : unit === 'h' ? 3_600_000 : 1000);
    const cap = reason === 'quota' ? 1_800_000 : 120_000;
    retryAfterMs = Math.min(cap, Math.round(n * mult));
  }
  return {
    kind,
    reason,
    retryable: retryable && beforeOutput,
    message: msg,
    status,
    retryAfterMs,
    canSwitchBeforeOutput: beforeOutput,
  };
}

/** Headers mirror what the desktop client sends. Nothing random per request. */
export function fingerprintHeaders(a: Account, cfg: Config, token: string, stream: boolean): Record<string, string> {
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

/**
 * Serialize the envelope around an already-serialized request, byte-identical
 * to stableStringify(envelope): same key order, same omission rules as
 * buildEnvelope (project omitted when falsy, requestType/userAgent/metadata
 * omitted in strictPassthrough). Avoids re-stringifying a large request body
 * on every attempt.
 */
export function assembleEnvelopeBody(envelope: any, requestJson: string): string {
  const out: string[] = ['{'];
  out.push(`"model":${JSON.stringify(envelope.model)}`);
  if (envelope.project) out.push(`,"project":${JSON.stringify(envelope.project)}`);
  if (envelope.requestType !== undefined) out.push(`,"requestType":${JSON.stringify(envelope.requestType)}`);
  if (envelope.userAgent !== undefined) out.push(`,"userAgent":${JSON.stringify(envelope.userAgent)}`);
  out.push(`,"requestId":${JSON.stringify(envelope.requestId)}`);
  out.push(`,"request":${requestJson}`);
  if (envelope.metadata !== undefined) out.push(`,"metadata":${JSON.stringify(envelope.metadata)}`);
  out.push('}');
  return out.join('');
}

export async function callUpstream(call: UpstreamCall): Promise<NetResponse> {
  const urls: string[] = call.cfg.upstream.baseUrls || [];
  const base = urls[(call.baseUrlIndex ?? 0) % Math.max(1, urls.length)];
  const method = call.method || 'streamGenerateContent';
  const wantsSse = call.method ? /stream/i.test(call.method) : true;
  const url = `${base}/${call.cfg.upstream.apiVersion}:${method}${wantsSse ? '?alt=sse' : ''}`;
  const envelope = buildEnvelope(call);
  const body = call.rawEnvelope || !call.requestJson
    ? stableStringify(envelope)
    : assembleEnvelopeBody(envelope, call.requestJson);
  const headers = { ...fingerprintHeaders(call.account, call.cfg, call.token, call.stream), ...(call.extraHeaders || {}) };
  log('debug', `upstream ${call.account.id} method=${method} bytes=${Buffer.byteLength(body)} requestId=${call.requestId}`);
  return netRequest(url, {
    method: 'POST',
    headers,
    body,
    // Socket timeout must match the stream idle watchdog, not the first-byte
    // one: a long thinking gap is idle time, and the watchdog (not the
    // socket) owns that decision.
    timeoutMs: call.cfg.upstream?.idleTimeoutMs ?? 300000,
    proxy: call.account.proxy,
  });
}

/** Iterate upstream chunks with first-byte and idle watchdogs.
 *  Timers are always cleared on the success path so they cannot destroy a live stream later. */
export async function* upstreamEvents(
  res: NetResponse,
  cfg: Config,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const first = cfg.upstream?.firstByteTimeoutMs ?? 180000;
  const idle = cfg.upstream?.idleTimeoutMs ?? 300000;
  const stream: any = res.stream;
  const iterator: AsyncIterator<Uint8Array> = stream[Symbol.asyncIterator]();
  const onAbort = () => { try { stream.destroy(new Error('client_aborted')); } catch { /* already gone */ } };
  signal?.addEventListener('abort', onAbort, { once: true });
  // One resettable watchdog: destroying the Node stream rejects iterator.next()
  // directly without retaining per-chunk Promise.race reaction closures.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (label: string, ms: number): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      try { stream.destroy(new Error(label)); } catch { /* already gone */ }
    }, ms);
    timer.unref?.();
  };
  try {
    arm('upstream_first_byte_timeout', first);
    for (;;) {
      const r = await iterator.next();
      if (r.done) break;
      arm('upstream_idle_timeout', idle);
      yield r.value;
    }
  } finally {
    if (timer) clearTimeout(timer);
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

export function computePrefixKey(request: any, model: string, cfg: Config): string {
  const n = cfg.cache?.prefixMessages ?? 2;
  const contents = Array.isArray(request?.contents) ? request.contents.slice(0, Math.max(1, n)) : [];
  return deterministicId(stableStringify({ model, systemInstruction: request?.systemInstruction ?? null, prefix: contents }));
}

export function computeSessionKey(request: any, model: string, cfg: Config, headerKey?: string): string {
  if (headerKey) return deterministicId(String(headerKey));
  if (request?.sessionId) return deterministicId(String(request.sessionId));
  return computePrefixKey(request, model, cfg);
}

export function computeRequestId(sessionKey: string, requestJson: string, model: string, cfg: Config): string {
  if (!cfg.fingerprint?.reuseRequestIdOnRetry) return `agent-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return deterministicId(`${sessionKey}|${model}|${requestJson}`, 'agent-');
}

export function isSSEHeaders(res: NetResponse): boolean {
  const ct = String(res.headers['content-type'] || '');
  return /text\/event-stream/i.test(ct);
}

export { now };
