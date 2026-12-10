/**
 * End-to-end test against a local mock Cloud Code upstream.
 * Verifies the real HTTP surface (no accounts / no network needed):
 * three protocols, streaming, model mapping, byte-level passthrough,
 * stable request ids, session affinity, and error-triggered account switch.
 *
 *   npm run e2e
 */
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { ROOT } from '../src/util.ts';

const MOCK_PORT = 18080;
const RELAY_PORT = 18081;
const BASE = `http://127.0.0.1:${RELAY_PORT}`;

type Seen = { url: string; auth: string; ua: string; body: any; raw: string };
const seen: Seen[] = [];
let force429 = new Set<string>();
let force401Once = new Set<string>();
let tokenSeq = 0;

const chunk1 = (text = 'MOCK-OK') => ({ candidates: [{ content: { role: 'model', parts: [{ text }] } }] });
const chunk2 = (extra: any = {}) => ({
  candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105, cachedContentTokenCount: 60 },
  ...extra,
});

function textOfRequest(body: any): string {
  try { return body?.request?.contents?.[0]?.parts?.[0]?.text || ''; } catch { return ''; }
}

const mock = http.createServer(async (req, res) => {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c as Buffer);
  const raw = Buffer.concat(parts).toString('utf8');
  const body = raw ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : {};
  const url = req.url || '';

  if (url === '/token') {
    const form = new URLSearchParams(raw);
    tokenSeq++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: `tok-${form.get('refresh_token')}-${tokenSeq}`, expires_in: 3600 }));
    return;
  }
  if (url.includes(':loadCodeAssist')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ cloudaicompanionProject: 'mock-project' }));
    return;
  }
  if (url.includes(':fetchAvailableModels')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: { 'gemini-3-flash': {}, 'claude-sonnet-4-5': {} } }));
    return;
  }
  if (url.includes(':retrieveUserQuotaSummary')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ remainingPercentage: 95 }));
    return;
  }
  if (url.includes(':streamGenerateContent')) {
    seen.push({ url, auth: String(req.headers.authorization || ''), ua: String(req.headers['user-agent'] || ''), body, raw });
    const prompt = textOfRequest(body);
    if (prompt === 'FORCE_400') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 400, message: 'INVALID_ARGUMENT: bad field' } }));
      return;
    }
    if (prompt === 'FORCE_401' && !force401Once.has(body.requestId)) {
      force401Once.add(body.requestId);
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 401, message: 'UNAUTHENTICATED' } }));
      return;
    }
    if (prompt === 'FORCE_429' && !force429.has(body.requestId)) {
      force429.add(body.requestId);
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(chunk1(prompt === 'FORCE_429' ? 'RECOVERED' : 'MOCK-OK'))}\n\n`);
    if (prompt === 'FORCE_TOOL') {
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { q: 1 } }, thoughtSignature: 'SIG-E2E' }] } }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify(chunk2())}\n\n`);
    res.end();
    return;
  }
  res.writeHead(404); res.end('{}');
});

let pass = 0, fail = 0;
const ok = (name: string, cond: any, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${detail}`); }
};

async function post(path: string, body: any, headers: any = {}): Promise<{ status: number; text: string; headers: any }> {
  const r = await fetch(`${BASE}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...('authorization' in headers || 'x-api-key' in headers ? {} : { 'x-api-key': 'k-admin' }), ...headers }, body: JSON.stringify(body),
  });
  return { status: r.status, text: await r.text(), headers: r.headers };
}
const parseJson = (s: string) => { try { return JSON.parse(s); } catch { return null; } };

async function waitReady(): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function main(): Promise<void> {
  const { writeFileSync } = await import('node:fs');
  writeFileSync('/tmp/agy-e2e-usage.json', '{}');
  writeFileSync('/tmp/agy-e2e-state.json', '{}');
  await new Promise<void>((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));
  const child: ChildProcess = spawn(process.execPath, [
    '--experimental-strip-types', '--no-warnings', resolve(ROOT, 'src/server.ts'),
  ], {
    cwd: ROOT,
    env: {
      ...process.env,
      AGY_CONFIG: resolve(ROOT, 'config/mock.json'),
      AGY_ACCOUNTS_JSON: JSON.stringify([
        { id: 'e2e-a', refresh_token: 'AAA', enabled: true, weight: 1 },
        { id: 'e2e-b', refresh_token: 'BBB', enabled: true, weight: 1 },
      ]),
      AGY_UPSTREAM_PROXY: '',
      AGY_USAGE_FILE: '/tmp/agy-e2e-usage.json',
      AGY_STATE_FILE: '/tmp/agy-e2e-state.json',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout?.on('data', (d) => { serverLog += d.toString(); });
  child.stderr?.on('data', (d) => { serverLog += d.toString(); });

  try {
    if (!await waitReady()) { console.error('relay did not start:\n' + serverLog); process.exit(1); }
    console.log(`\n[e2e] relay up on ${BASE}\n`);

    const health = parseJson((await (await fetch(`${BASE}/health`)).text()));
    ok('health reports 2 accounts', health?.accounts === 2);
    const models = parseJson((await (await fetch(`${BASE}/v1/models`, { headers: { 'x-api-key': 'k-admin' } })).text()));
    ok('GET /v1/models returns a list', Array.isArray(models?.data) && models.data.length > 0);

    // --- OpenAI non-stream + model mapping ---
    seen.length = 0;
    const oai = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'hello' }] });
    const oaiJson = parseJson(oai.text);
    ok('openai non-stream status 200', oai.status === 200, oai.text.slice(0, 200));
    ok('openai text + usage', oaiJson?.choices?.[0]?.message?.content === 'MOCK-OK' && oaiJson?.usage?.prompt_tokens === 100);
    ok('cached tokens surfaced', oaiJson?.usage?.prompt_tokens_details?.cached_tokens === 60);
    ok('model alias mapped upstream', seen[0]?.body?.model === 'gemini-3-flash');
    ok('x-mapped-model diagnostic header present', oai.headers.get('x-mapped-model') === 'gemini-3-flash');
    ok('fingerprint headers present', seen[0]?.ua?.startsWith('antigravity/') && seen[0]?.auth?.startsWith('Bearer tok-'));

    // --- OpenAI stream ---
    const oaiStream = await post('/v1/chat/completions', { model: 'gpt-4o', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'stream' }] });
    ok('openai SSE complete', oaiStream.status === 200 && oaiStream.text.includes('MOCK-OK') && oaiStream.text.includes('[DONE]') && oaiStream.text.includes('"role":"assistant"'));

    // --- OpenAI Responses API (non-stream + stream) ---
    const resp = await post('/v1/responses', { model: 'gpt-4o', input: 'hello responses' });
    const respJson = parseJson(resp.text);
    ok('responses non-stream status 200 + output_text', resp.status === 200 && respJson?.object === 'response' && respJson?.output_text === 'MOCK-OK' && respJson?.usage?.input_tokens === 100);
    const respStream = await post('/v1/responses', { model: 'gpt-4o', stream: true, input: 'stream responses' });
    ok('responses SSE complete', respStream.status === 200 && respStream.text.includes('event: response.created') && respStream.text.includes('event: response.completed'));

    // --- Claude non-stream + stream ---
    const cl = await post('/v1/messages', { model: 'claude-sonnet-4-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] });
    const clJson = parseJson(cl.text);
    ok('claude non-stream content blocks', cl.status === 200 && clJson?.content?.[0]?.text === 'MOCK-OK' && clJson?.type === 'message');
    const clStream = await post('/v1/messages', { model: 'claude-sonnet-4-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }] });
    ok('claude SSE events', clStream.text.includes('event: message_start') && clStream.text.includes('event: message_stop'));

    // --- tool call + thinking signature ---
    const tool = await post('/v1/messages', { model: 'claude-sonnet-4-5', max_tokens: 100, messages: [{ role: 'user', content: 'FORCE_TOOL' }] });
    const toolJson = parseJson(tool.text);
    ok('tool_use block encoded', toolJson?.content?.some((c: any) => c.type === 'tool_use' && c.name === 'lookup'));
    const oaiTool = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'FORCE_TOOL' }] });
    const oaiToolJson = parseJson(oaiTool.text);
    ok('openai tool_calls finish_reason is tool_calls', oaiTool.status === 200 && oaiToolJson?.choices?.[0]?.finish_reason === 'tool_calls');

    // --- 400 non-retryable returns 400 (not hang / not 502) ---
    seen.length = 0;
    const bad400 = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'FORCE_400' }] });
    ok('upstream 400 propagated without hang or retry', bad400.status === 400 && seen.length === 1, `status=${bad400.status} attempts=${seen.length}`);

    // --- 401 refreshes same account token before switching ---
    seen.length = 0;
    const recovered401 = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'FORCE_401' }] });
    ok('401 refreshed same account token and recovered', recovered401.status === 200 && seen.length === 2 && seen[0].auth !== seen[1].auth && seen[0].auth.split('-')[1] === seen[1].auth.split('-')[1], `auths=${seen.map((s) => s.auth).join(' / ')}`);

    // --- Gemini native: literal passthrough ---
    seen.length = 0;
    const gemBody = {
      contents: [{ role: 'user', parts: [{ text: 'native' }] }],
      generationConfig: { temperature: 0.3, maxOutputTokens: 777, thinkingConfig: { includeThoughts: true } },
      safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }],
      tools: [{ functionDeclarations: [{ name: 'f', parametersJsonSchema: { type: 'object', $schema: 'keep-me' } }] }],
      vendorExtra: { untouched: true },
    };
    const gem = await post('/v1beta/models/gemini-2.5-pro:generateContent', gemBody);
    const gemJson = parseJson(gem.text);
    ok('gemini native response', gem.status === 200 && gemJson?.candidates?.[0]?.content?.parts?.[0]?.text === 'MOCK-OK');
    const gemQueryAuth = await fetch(`${BASE}/v1beta/models/gemini-2.5-pro:generateContent?key=k-admin`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'qauth' }] }] }),
    });
    ok('gemini ?key= query auth accepted', gemQueryAuth.status === 200);
    const upstreamReq = seen[0]?.body?.request;
    ok('native request byte-equivalent (no stripping)',
      upstreamReq?.generationConfig?.maxOutputTokens === 777
      && upstreamReq?.safetySettings?.[0]?.threshold === 'BLOCK_NONE'
      && upstreamReq?.tools?.[0]?.functionDeclarations?.[0]?.parametersJsonSchema?.$schema === 'keep-me'
      && upstreamReq?.vendorExtra?.untouched === true
      && upstreamReq?.generationConfig?.thinkingConfig?.includeThoughts === true);

    // --- raw envelope passthrough ---
    seen.length = 0;
    const rawEnv = { model: 'gemini-2.5-pro', requestType: 'agent', userAgent: 'antigravity', requestId: 'client-supplied', request: { contents: [{ role: 'user', parts: [{ text: 'raw' }] }], customTopLevel: 1 } };
    const raw = await post('/raw/streamGenerateContent', rawEnv);
    ok('raw endpoint status 200', raw.status === 200);
    ok('raw envelope forwarded unchanged', seen[0]?.body?.requestId === 'client-supplied' && seen[0]?.body?.request?.customTopLevel === 1);

    // --- error-triggered account switch with identical retry bytes ---
    seen.length = 0;
    const recovered = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'FORCE_429' }] });
    const recJson = parseJson(recovered.text);
    ok('429 recovered by switching account', recovered.status === 200 && recJson?.choices?.[0]?.message?.content === 'RECOVERED');
    ok('retry used a different account', seen.length >= 2 && seen[0].auth !== seen[1].auth, `auth=${seen.map((s) => s.auth).join(' / ')}`);
    ok('retry reused identical request bytes', seen.length >= 2 && seen[0].raw === seen[1].raw && seen[0].body.requestId === seen[1].body.requestId);

    // --- session affinity ---
    seen.length = 0;
    const stickyHeaders = { 'x-session-id': 'e2e-session-1' };
    await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'same-prefix' }] }, stickyHeaders);
    await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'same-prefix' }, { role: 'assistant', content: 'MOCK-OK' }, { role: 'user', content: 'follow up' }] }, stickyHeaders);
    ok('same session sticks to one account', seen.length === 2 && seen[0].auth === seen[1].auth, `${seen[0]?.auth} vs ${seen[1]?.auth}`);

    const unauthMetrics = await fetch(`${BASE}/metrics`);
    ok('metrics requires auth when keys configured', unauthMetrics.status === 401);
    const nonAdminMetrics = await fetch(`${BASE}/metrics`, { headers: { 'x-api-key': 'k-limited' } });
    ok('metrics rejects non-admin key with 403', nonAdminMetrics.status === 403);
    const nonAdminReload = await post('/reload', {}, { 'x-api-key': 'k-limited' });
    ok('reload rejects non-admin key with 403', nonAdminReload.status === 403);
    const adminReload = await post('/reload', {}, { 'x-api-key': 'k-admin' });
    ok('reload succeeds for admin key', adminReload.status === 200 && parseJson(adminReload.text)?.accounts === 2);
    const metrics = parseJson((await (await fetch(`${BASE}/metrics`, { headers: { 'x-api-key': 'k-admin' } })).text()));
    ok('metrics expose cache + switch stats', metrics?.cache?.upstreamCachedTokens > 0 && metrics?.accountSwitches >= 1 && metrics?.retries !== undefined, JSON.stringify(metrics?.cache || {}));

    // --- per-key auth / limits / usage ---
    seen.length = 0;
    const noKey = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'x' }] }, { authorization: '' });
    ok('no key -> 401 when keys configured', noKey.status === 401);
    const badKey = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'x' }] }, { authorization: 'Bearer wrong' });
    ok('wrong key -> 401', badKey.status === 401);
    const good = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'limited' }] }, { 'x-api-key': 'k-limited' });
    ok('key accepted via x-api-key', good.status === 200 && parseJson(good.text)?.choices?.[0]?.message?.content === 'MOCK-OK');
    const second = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'limited' }] }, { 'x-api-key': 'k-limited' });
    ok('rpm=1 -> second request in the same minute is 429 with Retry-After', second.status === 429 && Number(second.headers.get('retry-after')) >= 1, `status=${second.status} retry-after=${second.headers.get('retry-after')}`);
    const keyMetrics = parseJson((await (await fetch(`${BASE}/metrics`, { headers: { 'x-api-key': 'k-admin' } })).text()));
    const limited = keyMetrics?.keys?.find((k: any) => k.name === 'limited');
    ok('usage charged to the right key', limited?.tokens === 105 && limited?.requests === 1, JSON.stringify(limited));
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>((r) => mock.close(() => r()));
  }
  console.log(`\n==== e2e: ${pass} passed, ${fail} failed ====`);
  if (fail) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
