import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { ROOT, loadConfig, readBody, sendJson, log, deterministicId, HttpError, stableStringify, now, type Config } from './util.ts';
import { loadAccounts, accountSnapshot, RuntimeStateStore } from './accounts.ts';
import { Scheduler } from './selector.ts';
import { ModelRouter } from './models.ts';
import { Dispatcher } from './dispatch.ts';
import type { Frontend } from './dispatch.ts';
import { openaiToGemini, openaiNonStream, OpenAISSE, responsesToGemini, responsesNonStream, ResponsesSSE } from './protocol/openai.ts';
import { claudeToGemini, claudeNonStream, ClaudeSSE } from './protocol/claude.ts';
import { geminiRequest, geminiStreamChunk, geminiNonStream, countTokens } from './protocol/gemini.ts';
import { resolveRemoteMedia } from './protocol/core.ts';
import { KeyStore, type ApiKey, type Denial } from './keys.ts';

let cfg: Config = loadConfig();
let accounts = loadAccounts(cfg);
const stateStore = new RuntimeStateStore(cfg);
stateStore.load(accounts);
const scheduler = new Scheduler(accounts, cfg);
const router = new ModelRouter(cfg);
const dispatcher = new Dispatcher(accounts, scheduler, cfg, now(), (ids) => router.addDiscovered(ids), stateStore);
const keystore = new KeyStore(cfg);

function reloadAll(): { accounts: number; keys: number } {
  const nextCfg = loadConfig();
  const parsedAccounts = loadAccounts(nextCfg);
  router.reload(nextCfg);
  const nextAccounts = dispatcher.reloadAccounts(parsedAccounts, nextCfg);
  stateStore.load(nextAccounts);
  cfg = nextCfg;
  accounts = nextAccounts;
  const keyCount = keystore.reload(nextCfg);
  log('info', `reloaded config: accounts=${accounts.length} keys=${keyCount}`);
  return { accounts: accounts.length, keys: keyCount };
}

function startConfigWatchers(): FSWatcher[] {
  if (process.env.AGY_NO_WATCH === '1' || cfg.watchConfig === false) return [];
  const watchers: FSWatcher[] = [];
  let timer: NodeJS.Timeout | undefined;
  const schedule = (label: string) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      try { reloadAll(); }
      catch (e: any) { log('warn', `auto-reload skipped (${label}): ${e.message}`); }
    }, 500);
    timer.unref?.();
  };
  const cfgDir = dirname(resolve(ROOT, cfg.accountsFile || 'config/accounts.json'));
  const watchedNames = new Set([basename(cfg.accountsFile || 'accounts.json'), basename(cfg.modelsFile || 'models.json'), 'local.json']);
  if (existsSync(cfgDir)) {
    try {
      watchers.push(watch(cfgDir, { persistent: false }, (_ev, name) => {
        if (name && watchedNames.has(String(name))) schedule(String(name));
      }));
    } catch { /* watching is best-effort */ }
  }
  const acctDir = resolve(ROOT, cfg.accountsDir || 'config/accounts');
  if (existsSync(acctDir)) {
    try {
      watchers.push(watch(acctDir, { persistent: false }, (_ev, name) => {
        const s = String(name || '');
        if (s.endsWith('.json') && !s.endsWith('.tmp')) schedule(`accounts/${s}`);
      }));
    } catch { /* watching is best-effort */ }
  }
  return watchers;
}

function cors(res: ServerResponse): void {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key, x-goog-api-key, anthropic-version, x-session-id, x-request-id');
  res.setHeader('access-control-expose-headers', 'x-mapped-model, retry-after');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
}

function clientError(protocol: string, err: any): { status: number; body: any } {
  const message = String(err?.message || err || 'upstream failure');
  const status = err?.status && err.status >= 400 && err.status < 500 ? err.status : 502;
  if (protocol === 'claude') return { status, body: { type: 'error', error: { type: 'api_error', message }, request_id: deterministicId(message).slice(0, 16) } };
  if (protocol === 'gemini' || protocol === 'raw') return { status, body: { error: { code: status, message, status: 'RELAY_FAILURE' } } };
  return { status, body: { error: { message, type: 'relay_error', code: status } } };
}

type SseEncoder = { start(): string; onChunk(chunk: any): string[]; finish(chunks: any[]): string };

function makeSseFrontend(
  protocol: 'responses' | 'openai' | 'claude',
  model: string,
  reqId: string,
  stream: boolean,
  sse: SseEncoder | null,
  finalize: (chunks: any[]) => any,
  errProto: 'openai' | 'claude',
  streamError: (res: ServerResponse, err: any) => void,
): Frontend {
  return {
    protocol, stream, model, reqId,
    begin(res) { res.writeHead(200, sseHeaders()); res.write(sse!.start()); },
    emit(res, chunk) { for (const s of sse!.onChunk(chunk)) res.write(s); },
    finish(res, chunks) { res.write(sse!.finish(chunks)); res.end(); },
    finalize,
    errorBody: (e) => clientError(errProto, e),
    streamError,
  };
}

function makeFrontend(protocol: Frontend['protocol'], body: any, model: string, stream: boolean): Frontend {
  const suffix = deterministicId(`${now()}|${Math.random()}`).slice(0, 24);
  const reqId = protocol === 'claude' ? `msg_${suffix}` : protocol === 'responses' ? `resp_${suffix}` : `chatcmpl-${suffix}`;
  const created = Math.floor(now() / 1000);
  const writeEventErr = (errProto: 'openai' | 'claude') => (res: ServerResponse, e: any) => {
    res.write(`event: error\ndata: ${stableStringify(clientError(errProto, e).body)}\n\n`);
    res.end();
  };

  if (protocol === 'responses') {
    const ctx = { model, id: reqId, created, includeUsage: true };
    return makeSseFrontend(protocol, model, reqId, stream, stream ? new ResponsesSSE(ctx) : null, (c) => responsesNonStream(c, ctx), 'openai', writeEventErr('openai'));
  }
  if (protocol === 'openai') {
    const sse = stream ? new OpenAISSE({ model, id: reqId, created, includeUsage: body?.stream_options?.include_usage === true }) : null;
    return makeSseFrontend(protocol, model, reqId, stream, sse, (c) => openaiNonStream(c, { model, id: reqId, created, includeUsage: true }, body), 'openai', (res, e) => {
      res.write(`data: ${stableStringify({ error: clientError('openai', e).body.error })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
  }
  if (protocol === 'claude') {
    const sse = stream ? new ClaudeSSE({ model, id: reqId, stopSequences: body?.stop_sequences }) : null;
    return makeSseFrontend(protocol, model, reqId, stream, sse, (c) => claudeNonStream(c, { model, id: reqId }), 'claude', writeEventErr('claude'));
  }
  if (protocol === 'gemini' || protocol === 'raw') {
    return {
      protocol, stream, model, reqId,
      begin(res) { res.writeHead(200, sseHeaders()); },
      emit(res, chunk) { res.write(geminiStreamChunk(chunk)); },
      finish(res) { res.end(); },
      finalize(chunks) { return protocol === 'raw' ? (chunks.length === 1 ? chunks[0] : chunks) : geminiNonStream(chunks); },
      errorBody: (e) => clientError('gemini', e),
      streamError(res, e) { res.write(`data: ${stableStringify(clientError('gemini', e).body)}\n\n`); res.end(); },
    };
  }
  throw new HttpError(400, 'unsupported protocol');
}

function sseHeaders(): Record<string, string> {
  return { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'connection': 'keep-alive', 'x-accel-buffering': 'no' };
}

function sendDenial(res: ServerResponse, denial: Denial): void {
  const extra = denial.retryAfterMs ? { 'retry-after': String(Math.max(1, Math.ceil(denial.retryAfterMs / 1000))) } : {};
  sendJson(res, denial.status, { error: { message: denial.message } }, extra);
}

/** Charge a finished request to its key, and always release the concurrency slot. */
async function withUsage(apiKey: ApiKey, run: () => Promise<{ prompt: number; completion: number }>): Promise<void> {
  try {
    const usage = await run();
    keystore.leave(apiKey, usage.prompt + usage.completion);
  } catch (e) {
    keystore.leave(apiKey, 0);
    throw e;
  }
}

type ProtocolDispatch = {
  protocol: Exclude<Frontend['protocol'], 'raw'>;
  rawModel: string | undefined;
  body: any;
  convert: (enableThinking: boolean) => { request: any; stream: boolean };
  resolveMedia?: boolean;
  sessionHint?: string;
  apiKey: ApiKey;
  req: IncomingMessage;
  res: ServerResponse;
  signal: AbortSignal;
};

async function dispatchProtocol(opts: ProtocolDispatch): Promise<void> {
  const mapped = router.map(opts.rawModel);
  if (!mapped) { sendJson(opts.res, 400, { error: { message: `unknown model ${opts.rawModel}` } }); return; }
  const enableThinking = router.isThinking(mapped) || router.isThinking(String(opts.rawModel || ''));
  const { request, stream } = opts.convert(enableThinking);
  const denial = keystore.enter(opts.apiKey);
  if (denial) { sendDenial(opts.res, denial); return; }
  const frontend = makeFrontend(opts.protocol, opts.body, mapped, stream);
  const sessionHeader = String(opts.req.headers['x-session-id'] || opts.sessionHint || '');
  await withUsage(opts.apiKey, async () => {
    if (opts.resolveMedia) await resolveRemoteMedia(request);
    return dispatcher.handle({
      frontend, request, fallbackModels: router.fallbacksFor(mapped),
      sessionHeader, res: opts.res, signal: opts.signal,
    });
  });
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;
  const method = req.method || 'GET';
  cors(res);
  if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (path === '/health') {
    sendJson(res, 200, { ok: true, accounts: accounts.length, enabled: accounts.filter((a) => a.enabled).length, protocol: ['openai', 'claude', 'gemini', 'raw'], upstream: cfg.upstream.baseUrls[0] });
    return;
  }
  const apiKey = keystore.authenticate(req);
  if (!apiKey) { sendJson(res, 401, { error: { message: 'invalid api key' } }); return; }
  if (!apiKey.enabled) { sendJson(res, 403, { error: { message: `api key "${apiKey.name}" is disabled` } }); return; }

  if (path === '/metrics' || path === '/accounts' || path === '/affinity' || path === '/keys' || path === '/reload') {
    if (!apiKey.admin) { sendJson(res, 403, { error: { message: 'admin key required' } }); return; }
  }
  if (path === '/metrics') { sendJson(res, 200, { ...dispatcher.metrics(), keys: keystore.snapshot() }); return; }
  if (path === '/accounts') { sendJson(res, 200, { accounts: accountSnapshot(accounts) }); return; }
  if (path === '/affinity') {
    const session = url.searchParams.get('session') || 'demo';
    sendJson(res, 200, { session, ranking: scheduler.affinity({ sessionKey: session, prefixKey: session, model: '' }) });
    return;
  }
  if (path === '/keys') {
    sendJson(res, 200, { keys: keystore.snapshot() });
    return;
  }
  if (method === 'POST' && path === '/reload') {
    sendJson(res, 200, { ok: true, ...reloadAll() });
    return;
  }

  if (method === 'GET' && (path === '/v1/models' || path === '/models')) { sendJson(res, 200, router.openaiList()); return; }
  if (method === 'GET' && (path === '/v1beta/models' || path === '/v1/models/')) { sendJson(res, 200, router.geminiList()); return; }
  if (method === 'GET' && path === '/') {
    sendJson(res, 200, {
      name: 'antigravity-relay',
      endpoints: ['/v1/chat/completions', '/v1/responses', '/v1/messages', '/v1/messages/count_tokens', '/v1beta/models/*:generateContent', '/v1beta/models/*:streamGenerateContent', '/raw/:method', '/health', '/metrics', '/accounts', '/keys', '/reload'],
      accounts: accounts.length,
    });
    return;
  }
  if (method !== 'POST') { sendJson(res, 404, { error: { message: 'not found' } }); return; }

  const rawBody = await readBody(req);
  let body: any;
  try { body = rawBody ? JSON.parse(rawBody) : {}; }
  catch { sendJson(res, 400, { error: { message: 'invalid JSON body' } }); return; }

  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });

  // ---- raw Cloud Code passthrough: the caller controls the entire envelope ----
  if (path.startsWith('/raw/')) {
    const upstreamMethod = path.slice(5) || 'streamGenerateContent';
    const mapped = body?.model ? router.map(body.model) : null;
    if (mapped && body.model !== mapped) body.model = mapped;
    const model = String(body?.model || 'unknown');
    const stream = /stream/i.test(upstreamMethod) || url.searchParams.get('alt') === 'sse';
    const denial = keystore.enter(apiKey);
    if (denial) { sendDenial(res, denial); return; }
    const frontend = makeFrontend('raw', body, model, stream);
    await withUsage(apiKey, () => dispatcher.handle({
      frontend, request: body?.request || body, rawEnvelope: body,
      sessionHeader: String(req.headers['x-session-id'] || ''), res,
      upstreamMethod, signal: ac.signal,
    }));
    return;
  }

  // ---- OpenAI Responses ----
  if (path === '/v1/responses' || path === '/responses') {
    await dispatchProtocol({
      protocol: 'responses', rawModel: body.model, body, resolveMedia: true, sessionHint: body.user,
      convert: (enableThinking) => responsesToGemini(body, { enableThinking }),
      apiKey, req, res, signal: ac.signal,
    });
    return;
  }

  // ---- OpenAI Chat ----
  if (path === '/v1/chat/completions' || path === '/chat/completions') {
    await dispatchProtocol({
      protocol: 'openai', rawModel: body.model, body, resolveMedia: true, sessionHint: body.user,
      convert: (enableThinking) => openaiToGemini(body, { enableThinking }),
      apiKey, req, res, signal: ac.signal,
    });
    return;
  }

  // ---- Anthropic ----
  if (path === '/v1/messages/count_tokens') {
    sendJson(res, 200, { input_tokens: countTokens(claudeToGemini(body).request).totalTokens });
    return;
  }
  if (path === '/v1/messages' || path === '/messages') {
    await dispatchProtocol({
      protocol: 'claude', rawModel: body.model, body, resolveMedia: true, sessionHint: body.metadata?.user_id,
      convert: (enableThinking) => claudeToGemini(body, { enableThinking }),
      apiKey, req, res, signal: ac.signal,
    });
    return;
  }

  // ---- Gemini native ----
  const gm = path.match(/^\/v1beta\/models\/([^:]+):([A-Za-z]+)$/) || path.match(/^\/models\/([^:]+):([A-Za-z]+)$/);
  if (gm) {
    const action = gm[2];
    const rawModel = decodeURIComponent(gm[1]);
    if (action === 'countTokens') {
      if (!router.map(rawModel)) { sendJson(res, 400, { error: { message: `unknown model ${gm[1]}` } }); return; }
      sendJson(res, 200, countTokens(body));
      return;
    }
    const stream = action === 'streamGenerateContent' || url.searchParams.get('alt') === 'sse';
    await dispatchProtocol({
      protocol: 'gemini', rawModel, body,
      convert: () => ({ request: geminiRequest(body).request, stream }),
      apiKey, req, res, signal: ac.signal,
    });
    return;
  }

  sendJson(res, 404, { error: { message: `unknown endpoint ${path}` } });
}

const server = http.createServer((req, res) => {
  const started = now();
  res.on('finish', () => log('debug', `${req.method} ${req.url} -> ${res.statusCode} ${now() - started}ms`));
  route(req, res).catch((e: any) => {
    log('error', `unhandled ${req.method} ${req.url}: ${e?.stack || e?.message}`);
    if (!res.headersSent) sendJson(res, e?.status || 500, { error: { message: e?.message || 'internal error' } });
    else res.end();
  });
});

if (!keystore.keys.length && !['127.0.0.1', 'localhost', '::1'].includes(cfg.host)) {
  log('error', `refusing to start: apiKeys is empty and host is ${cfg.host} (public). Add keys in config/local.json or set apiKeys: [] only on 127.0.0.1.`);
  process.exit(1);
}

server.listen(cfg.port, cfg.host, () => {
  log('info', `antigravity-relay listening on http://${cfg.host}:${cfg.port}`);
  log('info', `accounts=${accounts.length} upstream=${cfg.upstream.baseUrls[0]} ua="${cfg.upstream.userAgent}"`);
  if (!accounts.length) log('warn', 'no accounts configured: fill config/accounts.json or set AGY_ACCOUNTS_JSON');
});

const watchers = startConfigWatchers();
const shutdown = () => {
  for (const w of watchers) try { w.close(); } catch { /* ignore */ }
  keystore.flush();
  stateStore.flush(accounts);
  server.close(() => process.exit(0));
};

process.on('SIGHUP', () => { try { reloadAll(); } catch (e: any) { log('error', `SIGHUP reload failed: ${e.message}`); } });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
