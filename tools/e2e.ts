/**
 * End-to-end test against a local mock Cloud Code upstream.
 * Verifies the real HTTP surface (no accounts / no network needed):
 * three protocols, streaming, model mapping, byte-level passthrough,
 * stable request ids, session affinity, and error-triggered account switch.
 *
 *   npm run e2e
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { ROOT } from '../src/util.ts';

const MOCK_PORT = 18080;
const RELAY_PORT = 18081;
const BASE = `http://127.0.0.1:${RELAY_PORT}`;

type Seen = { url: string; auth: string; ua: string; body: any; raw: string };
const seen: Seen[] = [];
const force429 = new Set<string>();
const force401Once = new Set<string>();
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

async function post(path: string, body: any, headers: Record<string, string> = {}): Promise<{ status: number; text: string; headers: Headers }> {
  const r = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...('authorization' in headers || 'x-api-key' in headers ? {} : { 'x-api-key': 'k-admin' }), ...headers },
    body: JSON.stringify(body),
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

describe('e2e relay against mock upstream', () => {
  let child: ChildProcess;

  before(async () => {
    writeFileSync('/tmp/agy-e2e-usage.json', '{}');
    writeFileSync('/tmp/agy-e2e-state.json', '{}');
    await new Promise<void>((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));
    child = spawn(process.execPath, [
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
    assert.ok(await waitReady(), `relay did not start:\n${serverLog}`);
  });

  after(async () => {
    child?.kill('SIGTERM');
    await new Promise<void>((r) => mock.close(() => r()));
  });

  test('health and models endpoints', async () => {
    const health = parseJson(await (await fetch(`${BASE}/health`)).text());
    assert.equal(health?.accounts, 2);
    const models = parseJson(await (await fetch(`${BASE}/v1/models`, { headers: { 'x-api-key': 'k-admin' } })).text());
    assert.ok(Array.isArray(models?.data) && models.data.length > 0);
  });

  test('OpenAI chat non-stream + model mapping + fingerprint headers', async () => {
    seen.length = 0;
    const oai = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'hello' }] });
    const oaiJson = parseJson(oai.text);
    assert.equal(oai.status, 200, oai.text.slice(0, 200));
    assert.equal(oaiJson?.choices?.[0]?.message?.content, 'MOCK-OK');
    assert.equal(oaiJson?.usage?.prompt_tokens, 100);
    assert.equal(oaiJson?.usage?.prompt_tokens_details?.cached_tokens, 60);
    assert.equal(seen[0]?.body?.model, 'gemini-3-flash');
    assert.equal(oai.headers.get('x-mapped-model'), 'gemini-3-flash');
    assert.ok(seen[0]?.ua?.startsWith('antigravity/'));
    assert.ok(seen[0]?.auth?.startsWith('Bearer tok-'));
  });

  test('OpenAI chat SSE stream includes usage and [DONE]', async () => {
    const oaiStream = await post('/v1/chat/completions', { model: 'gpt-4o', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'stream' }] });
    assert.equal(oaiStream.status, 200);
    assert.ok(oaiStream.text.includes('MOCK-OK'));
    assert.ok(oaiStream.text.includes('[DONE]'));
    assert.ok(oaiStream.text.includes('"role":"assistant"'));
    assert.ok(oaiStream.text.includes('"cached_tokens":60'));
  });

  test('OpenAI Responses API non-stream and SSE', async () => {
    const resp = await post('/v1/responses', { model: 'gpt-4o', input: 'hello responses' });
    const respJson = parseJson(resp.text);
    assert.equal(resp.status, 200);
    assert.equal(respJson?.object, 'response');
    assert.equal(respJson?.output_text, 'MOCK-OK');
    assert.equal(respJson?.usage?.input_tokens, 100);

    const respStream = await post('/v1/responses', { model: 'gpt-4o', stream: true, input: 'stream responses' });
    assert.equal(respStream.status, 200);
    assert.ok(respStream.text.includes('event: response.created'));
    assert.ok(respStream.text.includes('event: response.completed'));
  });

  test('Claude Messages non-stream and SSE', async () => {
    const cl = await post('/v1/messages', { model: 'claude-sonnet-4-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] });
    const clJson = parseJson(cl.text);
    assert.equal(cl.status, 200);
    assert.equal(clJson?.content?.[0]?.text, 'MOCK-OK');
    assert.equal(clJson?.type, 'message');

    const clStream = await post('/v1/messages', { model: 'claude-sonnet-4-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }] });
    assert.ok(clStream.text.includes('event: message_start'));
    assert.ok(clStream.text.includes('"input_tokens":100'));
    assert.ok(clStream.text.includes('event: message_stop'));
  });

  test('tool call encoding for Claude and OpenAI', async () => {
    const tool = await post('/v1/messages', { model: 'claude-sonnet-4-5', max_tokens: 100, messages: [{ role: 'user', content: 'FORCE_TOOL' }] });
    const toolJson = parseJson(tool.text);
    assert.ok(toolJson?.content?.some((c: any) => c.type === 'tool_use' && c.name === 'lookup'));

    const oaiTool = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'FORCE_TOOL' }] });
    const oaiToolJson = parseJson(oaiTool.text);
    assert.equal(oaiTool.status, 200);
    assert.equal(oaiToolJson?.choices?.[0]?.finish_reason, 'tool_calls');
  });

  test('upstream 400 propagated without retry', async () => {
    seen.length = 0;
    const bad400 = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'FORCE_400' }] });
    assert.equal(bad400.status, 400);
    assert.equal(seen.length, 1);
  });

  test('401 refreshes same account token and recovers', async () => {
    seen.length = 0;
    const recovered401 = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'FORCE_401' }] });
    assert.equal(recovered401.status, 200);
    assert.equal(seen.length, 2);
    assert.notEqual(seen[0].auth, seen[1].auth);
    assert.equal(seen[0].auth.split('-')[1], seen[1].auth.split('-')[1]);
  });

  test('Gemini native literal passthrough and ?key= query auth', async () => {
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
    assert.equal(gem.status, 200);
    assert.equal(gemJson?.candidates?.[0]?.content?.parts?.[0]?.text, 'MOCK-OK');

    const gemQueryAuth = await fetch(`${BASE}/v1beta/models/gemini-2.5-pro:generateContent?key=k-admin`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'qauth' }] }] }),
    });
    assert.equal(gemQueryAuth.status, 200);

    const upstreamReq = seen[0]?.body?.request;
    assert.equal(upstreamReq?.generationConfig?.maxOutputTokens, 777);
    assert.equal(upstreamReq?.safetySettings?.[0]?.threshold, 'BLOCK_NONE');
    assert.equal(upstreamReq?.tools?.[0]?.functionDeclarations?.[0]?.parametersJsonSchema?.$schema, 'keep-me');
    assert.equal(upstreamReq?.vendorExtra?.untouched, true);
    assert.equal(upstreamReq?.generationConfig?.thinkingConfig?.includeThoughts, true);
  });

  test('raw envelope passthrough', async () => {
    seen.length = 0;
    const rawEnv = { model: 'gemini-2.5-pro', requestType: 'agent', userAgent: 'antigravity', requestId: 'client-supplied', request: { contents: [{ role: 'user', parts: [{ text: 'raw' }] }], customTopLevel: 1 } };
    const raw = await post('/raw/streamGenerateContent', rawEnv);
    assert.equal(raw.status, 200);
    assert.equal(seen[0]?.body?.requestId, 'client-supplied');
    assert.equal(seen[0]?.body?.request?.customTopLevel, 1);
  });

  test('429 switches account and reuses identical request bytes', async () => {
    seen.length = 0;
    const recovered = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'FORCE_429' }] });
    const recJson = parseJson(recovered.text);
    assert.equal(recovered.status, 200);
    assert.equal(recJson?.choices?.[0]?.message?.content, 'RECOVERED');
    assert.ok(seen.length >= 2);
    assert.notEqual(seen[0].auth, seen[1].auth);
    assert.equal(seen[0].raw, seen[1].raw);
    assert.equal(seen[0].body.requestId, seen[1].body.requestId);
  });

  test('same session sticks to one account', async () => {
    seen.length = 0;
    const stickyHeaders = { 'x-session-id': 'e2e-session-1' };
    await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'same-prefix' }] }, stickyHeaders);
    await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'same-prefix' }, { role: 'assistant', content: 'MOCK-OK' }, { role: 'user', content: 'follow up' }] }, stickyHeaders);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].auth, seen[1].auth);
  });

  test('admin endpoints auth, reload, and metrics stats', async () => {
    assert.equal((await fetch(`${BASE}/metrics`)).status, 401);
    assert.equal((await fetch(`${BASE}/metrics`, { headers: { 'x-api-key': 'k-limited' } })).status, 403);
    assert.equal((await post('/reload', {}, { 'x-api-key': 'k-limited' })).status, 403);

    const adminReload = await post('/reload', {}, { 'x-api-key': 'k-admin' });
    assert.equal(adminReload.status, 200);
    assert.equal(parseJson(adminReload.text)?.accounts, 2);

    const metrics = parseJson(await (await fetch(`${BASE}/metrics`, { headers: { 'x-api-key': 'k-admin' } })).text());
    assert.ok(metrics?.cache?.upstreamCachedTokens > 0);
    assert.ok(metrics?.accountSwitches >= 1);
    assert.notEqual(metrics?.retries, undefined);
  });

  test('per-key auth, RPM limit with Retry-After, and usage accounting', async () => {
    assert.equal((await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'x' }] }, { authorization: '' })).status, 401);
    assert.equal((await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'x' }] }, { authorization: 'Bearer wrong' })).status, 401);

    const good = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'limited' }] }, { 'x-api-key': 'k-limited' });
    assert.equal(good.status, 200);
    assert.equal(parseJson(good.text)?.choices?.[0]?.message?.content, 'MOCK-OK');

    const second = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'limited' }] }, { 'x-api-key': 'k-limited' });
    assert.equal(second.status, 429);
    assert.ok(Number(second.headers.get('retry-after')) >= 1);

    const keyMetrics = parseJson(await (await fetch(`${BASE}/metrics`, { headers: { 'x-api-key': 'k-admin' } })).text());
    const limited = keyMetrics?.keys?.find((k: any) => k.name === 'limited');
    assert.equal(limited?.tokens, 105);
    assert.equal(limited?.requests, 1);
  });
});
