import http from 'node:http';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { ROOT, loadConfig, loadJson, readBody, sendJson, log, deterministicId, HttpError, stableStringify, now } from './util.ts';
import { loadAccounts, accountSnapshot, loadRuntimeState, flushRuntimeState } from './accounts.ts';
import { Scheduler } from './selector.ts';
import { ModelRouter } from './models.ts';
import { Dispatcher } from './dispatch.ts';
import type { Frontend } from './dispatch.ts';
import { openaiToGemini, openaiNonStream, OpenAISSE, responsesToGemini, responsesNonStream, ResponsesSSE } from './protocol/openai.ts';
import { claudeToGemini, claudeNonStream, ClaudeSSE } from './protocol/claude.ts';
import { geminiRequest, geminiStreamChunk, geminiNonStream, countTokens } from './protocol/gemini.ts';
import { resolveRemoteMedia } from './protocol/core.ts';
import { KeyStore } from './keys.ts';

const cfg = loadConfig();
let accounts = loadAccounts(cfg);
loadRuntimeState(cfg, accounts);
const scheduler = new Scheduler(accounts, cfg);
const router = new ModelRouter(cfg);
const dispatcher = new Dispatcher(accounts, scheduler, cfg, now(), (ids) => router.addDiscovered(ids));
const keystore = new KeyStore(cfg);

function reloadAll(): { accounts: number; keys: number } {
  const nextCfg = loadConfig();
  const parsedAccounts = loadAccounts(nextCfg);
  router.reload(nextCfg);
  const nextAccounts = dispatcher.reloadAccounts(parsedAccounts);
  loadRuntimeState(nextCfg, nextAccounts);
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

function cors(res: any): void {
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

function makeFrontend(protocol: Frontend['protocol'], body: any, model: string, stream: boolean): Frontend {
  const reqId = protocol === 'claude' ? `msg_${deterministicId(`${now()}|${Math.random()}`).slice(0, 24)}`
    : protocol === 'responses' ? `resp_${deterministicId(`${now()}|${Math.random()}`).slice(0, 24)}`
    : `chatcmpl-${deterministicId(`${now()}|${Math.random()}`).slice(0, 24)}`;
  const created = Math.floor(now() / 1000);

  if (protocol === 'responses') {
    const sse = stream ? new ResponsesSSE({ model, id: reqId, created, includeUsage: true }) : null;
    return {
      protocol, stream, model, reqId,
      begin(res) { res.writeHead(200, sseHeaders()); res.write(sse!.start()); },
      emit(res, chunk) { for (const s of sse!.onChunk(chunk)) res.write(s); },
      finish(res, chunks) { res.write(sse!.finish(chunks)); res.end(); },
      finalize(chunks) { return responsesNonStream(chunks, { model, id: reqId, created, includeUsage: true }); },
      errorBody: (e) => clientError('openai', e),
      streamError(res, e) {
        res.write(`event: error\ndata: ${stableStringify(clientError('openai', e).body)}\n\n`);
        res.end();
      },
    };
  }

  if (protocol === 'openai') {
    const sse = stream ? new OpenAISSE({ model, id: reqId, created, includeUsage: body?.stream_options?.include_usage === true }) : null;
    return {
      protocol, stream, model, reqId,
      begin(res) { res.writeHead(200, sseHeaders()); res.write(sse!.start()); },
      emit(res, chunk) { for (const s of sse!.onChunk(chunk)) res.write(s); },
      finish(res, chunks) { res.write(sse!.finish(chunks)); res.end(); },
      finalize(chunks) { return openaiNonStream(chunks, { model, id: reqId, created, includeUsage: true }, body); },
      errorBody: (e) => clientError('openai', e),
      streamError(res, e) {
        const b = clientError('openai', e).body;
        res.write(`data: ${stableStringify({ error: b.error })}\n\ndata: [DONE]\n\n`);
        res.end();
      },
    };
  }

  if (protocol === 'claude') {
    const sse = stream ? new ClaudeSSE({ model, id: reqId, stopSequences: body?.stop_sequences }) : null;
    return {
      protocol, stream, model, reqId,
      begin(res) { res.writeHead(200, sseHeaders()); res.write(sse!.start()); },
      emit(res, chunk) { for (const s of sse!.onChunk(chunk)) res.write(s); },
      finish(res, chunks) { res.write(sse!.finish(chunks)); res.end(); },
      finalize(chunks) { return claudeNonStream(chunks, { model, id: reqId }); },
      errorBody: (e) => clientError('claude', e),
      streamError(res, e) {
        res.write(`event: error\ndata: ${stableStringify(clientError('claude', e).body)}\n\n`);
        res.end();
      },
    };
  }

  if (protocol === 'gemini' || protocol === 'raw') {
    return {
      protocol, stream, model, reqId,
      begin(res) { res.writeHead(200, sseHeaders()); },
      emit(res, chunk) { res.write(geminiStreamChunk(chunk)); },
      finish(_res, _chunks) { _res.end(); },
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

function sendDenial(res: any, denial: { status: number; message: string; retryAfterMs?: number }): void {
  const extra = denial.retryAfterMs ? { 'retry-after': String(Math.max(1, Math.ceil(denial.retryAfterMs / 1000))) } : {};
  sendJson(res, denial.status, { error: { message: denial.message } }, extra);
}

/** Charge a finished request to its key, and always release the concurrency slot. */
async function withUsage(apiKey: any, run: () => Promise<{ prompt: number; completion: number }>): Promise<void> {
  try {
    const usage = await run();
    keystore.leave(apiKey, usage.prompt + usage.completion);
  } catch (e) {
    keystore.leave(apiKey, 0);
    throw e;
  }
}

async function route(req: any, res: any): Promise<void> {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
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
    const mapped = router.map(body.model);
    if (!mapped) { sendJson(res, 400, { error: { message: `unknown model ${body.model}` } }); return; }
    const { request, stream } = responsesToGemini(body, { enableThinking: router.isThinking(mapped) || router.isThinking(String(body.model || '')) });
    const denial = keystore.enter(apiKey);
    if (denial) { sendDenial(res, denial); return; }
    await resolveRemoteMedia(request);
    const frontend = makeFrontend('responses', body, mapped, stream);
    await withUsage(apiKey, () => dispatcher.handle({ frontend, request, fallbackModels: router.fallbacksFor(mapped), sessionHeader: String(req.headers['x-session-id'] || body.user || ''), res, signal: ac.signal }));
    return;
  }

  // ---- OpenAI ----
  if (path === '/v1/chat/completions' || path === '/chat/completions') {
    const mapped = router.map(body.model);
    if (!mapped) { sendJson(res, 400, { error: { message: `unknown model ${body.model}` } }); return; }
    const { request, stream } = openaiToGemini(body, { enableThinking: router.isThinking(mapped) || router.isThinking(String(body.model || '')) });
    const denial = keystore.enter(apiKey);
    if (denial) { sendDenial(res, denial); return; }
    await resolveRemoteMedia(request);
    const frontend = makeFrontend('openai', body, mapped, stream);
    await withUsage(apiKey, () => dispatcher.handle({ frontend, request, fallbackModels: router.fallbacksFor(mapped), sessionHeader: String(req.headers['x-session-id'] || body.user || ''), res, signal: ac.signal }));
    return;
  }

  // ---- Anthropic ----
  if (path === '/v1/messages/count_tokens') {
    sendJson(res, 200, { input_tokens: countTokens(claudeToGemini(body).request).totalTokens });
    return;
  }
  if (path === '/v1/messages' || path === '/messages') {
    const mapped = router.map(body.model);
    if (!mapped) { sendJson(res, 400, { error: { message: `unknown model ${body.model}` } }); return; }
    const { request, stream } = claudeToGemini(body, { enableThinking: router.isThinking(mapped) || router.isThinking(String(body.model || '')) });
    const denial = keystore.enter(apiKey);
    if (denial) { sendDenial(res, denial); return; }
    await resolveRemoteMedia(request);
    const frontend = makeFrontend('claude', body, mapped, stream);
    await withUsage(apiKey, () => dispatcher.handle({ frontend, request, fallbackModels: router.fallbacksFor(mapped), sessionHeader: String(req.headers['x-session-id'] || body.metadata?.user_id || ''), res, signal: ac.signal }));
    return;
  }

  // ---- Gemini native ----
  const gm = path.match(/^\/v1beta\/models\/([^:]+):([A-Za-z]+)$/) || path.match(/^\/models\/([^:]+):([A-Za-z]+)$/);
  if (gm) {
    const action = gm[2];
    const mapped = router.map(decodeURIComponent(gm[1]));
    if (!mapped) { sendJson(res, 400, { error: { message: `unknown model ${gm[1]}` } }); return; }
    if (action === 'countTokens') { sendJson(res, 200, countTokens(body)); return; }
    const stream = action === 'streamGenerateContent' || url.searchParams.get('alt') === 'sse';
    const { request } = geminiRequest(body);
    const denial = keystore.enter(apiKey);
    if (denial) { sendDenial(res, denial); return; }
    const frontend = makeFrontend('gemini', body, mapped, stream);
    await withUsage(apiKey, () => dispatcher.handle({ frontend, request, fallbackModels: router.fallbacksFor(mapped), sessionHeader: String(req.headers['x-session-id'] || ''), res, signal: ac.signal }));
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
  flushRuntimeState(cfg, accounts);
  server.close(() => process.exit(0));
};

process.on('SIGHUP', () => { try { reloadAll(); } catch (e: any) { log('error', `SIGHUP reload failed: ${e.message}`); } });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
