/** Offline self-check: protocol fidelity, fingerprint stability, scheduling, protobuf decoding. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { loadConfig, mergeConfig, stableStringify, sseEvents, now } from '../src/util.ts';
import { ModelRouter } from '../src/models.ts';
import { openaiToGemini, openaiNonStream, OpenAISSE, responsesToGemini, responsesNonStream, ResponsesSSE } from '../src/protocol/openai.ts';
import { claudeToGemini, claudeNonStream, ClaudeSSE } from '../src/protocol/claude.ts';
import { geminiRequest, geminiNonStream } from '../src/protocol/gemini.ts';
import { buildEnvelope, computePrefixKey, computeSessionKey, computeRequestId, classify } from '../src/upstream.ts';
import { Scheduler } from '../src/selector.ts';
import { decodeProto, collectText } from '../src/protobuf.ts';
import {
  loadRuntimeState, flushRuntimeState, RuntimeStateStore, ensureAccessToken, coolDown,
  loadAccounts, persistTokens, extractQuota, type Account,
} from '../src/accounts.ts';
import { Dispatcher } from '../src/dispatch.ts';
import { resolveRemoteMedia, isBlockedAddress } from '../src/protocol/core.ts';
import http from 'node:http';

const cfg = loadConfig();
const acct = (id: string): Account => ({
  id, refresh_token: 'x', enabled: true, weight: 1, inFlight: 0, cooldownUntil: 0,
  modelCooldown: {}, consecutiveErrors: 0, lastUsed: 0, project_id: `proj-${id}`,
});

describe('[1] Gemini native: byte-for-byte passthrough', () => {
  const body = {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: { temperature: 0.7, maxOutputTokens: 999, thinkingConfig: { includeThoughts: true } },
    safetySettings: [{ category: 'X', threshold: 'Y' }],
    tools: [{ functionDeclarations: [{ name: 'f', parametersJsonSchema: { type: 'object', $schema: 'x' } }] }],
    customVendorField: { a: 1 },
  };
  const { request } = geminiRequest(body);

  test('request object is the original object', () => {
    assert.equal(request, body);
  });

  test('no field removed or rewritten', () => {
    assert.equal(stableStringify(request), stableStringify(body));
  });

  test('envelope wraps without touching request field values', () => {
    const env = buildEnvelope({ account: acct('a1'), cfg, token: 't', model: 'm', request, sessionKey: 's', prefixKey: 'p', requestId: 'r', stream: true });
    assert.equal(env.request.generationConfig.maxOutputTokens, 999);
    assert.equal(env.request.safetySettings.length, 1);
    assert.equal(env.request.tools[0].functionDeclarations[0].parametersJsonSchema.$schema, 'x');
  });
});

describe('[2] OpenAI -> internal: full field coverage', () => {
  const body = {
    model: 'gpt-4o', stream: true, temperature: 0.2, top_p: 0.9, max_completion_tokens: 4096, n: 2, seed: 7, stop: ['END'], presence_penalty: 0.1, frequency_penalty: 0.2,
    response_format: { type: 'json_schema', json_schema: { schema: { type: 'object' } } }, reasoning_effort: 'high',
    tool_choice: { type: 'function', function: { name: 'lookup' } }, parallel_tool_calls: false,
    tools: [{ type: 'function', function: { name: 'lookup', description: 'd', parameters: { type: 'object' }, strict: true } }],
    messages: [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'USER' },
      { role: 'assistant', content: null, reasoning_content: 'THOUGHT', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":1}' } }, { id: 'c2', type: 'function', function: { name: 'lookup', arguments: '{"q":2}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
      { role: 'tool', tool_call_id: 'c2', content: '{"ok":2}' },
      { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    ],
    vendor_unknown_field: { keep: 'me' },
  };
  const { request, stream } = openaiToGemini(body);

  test('stream flag', () => assert.equal(stream, true));
  test('system -> systemInstruction', () => assert.equal(request.systemInstruction.parts[0].text, 'SYS'));
  test('tool_calls -> functionCall with args + id', () => {
    assert.ok(request.contents[1].parts.some((p: any) => p.functionCall?.name === 'lookup' && p.functionCall.id === 'c1' && p.functionCall.args.q === 1));
  });
  test('consecutive tool + user merged cleanly', () => {
    assert.equal(request.contents.length, 3);
    assert.equal(request.contents[2].parts.filter((p: any) => p.functionResponse).length, 2);
    assert.equal(request.contents[2].parts[0].functionResponse.id, 'c1');
  });
  test('tool result resolves name from id', () => assert.equal(request.contents[2].parts[0].functionResponse.name, 'lookup'));
  test('multimodal inlineData', () => assert.ok(request.contents[2].parts.some((p: any) => p.inlineData?.data === 'AAAA')));
  test('reasoning_content preserved as thought part', () => assert.ok(request.contents[1].parts.some((p: any) => p.thought && p.text === 'THOUGHT')));
  test('tools use parametersJsonSchema without invalid proto keys', () => {
    assert.equal(request.tools[0].functionDeclarations[0].parametersJsonSchema?.type, 'object');
    assert.equal(request.tools[0].functionDeclarations[0].strict, undefined);
  });
  test('tool_choice mapped without invalid parallelCalls', () => {
    assert.equal(request.toolConfig.functionCallingConfig.allowedFunctionNames[0], 'lookup');
    assert.equal(request.toolConfig.functionCallingConfig.parallelCalls, undefined);
  });
  test('generationConfig full mapping + thinkingBudget guard', () => {
    assert.equal(request.generationConfig.maxOutputTokens, 25600);
    assert.equal(request.generationConfig.responseJsonSchema.type, 'object');
    assert.equal(request.generationConfig.thinkingConfig.thinkingBudget, 24576);
    assert.equal(request.generationConfig.candidateCount, 2);
    assert.equal(request.generationConfig.seed, 7);
  });
  test('no unknown proto sidecar injected', () => assert.equal(request.xRelayPassthrough, undefined));
  test('empty tool arguments parses to {} not {raw:""}', () => {
    const emptyArgs = openaiToGemini({ model: 'gpt-4o', messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c0', type: 'function', function: { name: 'ping', arguments: '' } }] }] }).request;
    assert.equal(JSON.stringify(emptyArgs.contents[0].parts[0].functionCall.args), '{}');
  });
  test('responsesToGemini maps instructions + input + reasoning', () => {
    const respReq = responsesToGemini({ model: 'gpt-5', instructions: 'SYS', input: 'hello', max_output_tokens: 512, reasoning: { effort: 'low' } });
    assert.equal(respReq.request.systemInstruction.parts[0].text, 'SYS');
    assert.equal(respReq.request.contents[0].parts[0].text, 'hello');
    assert.equal(respReq.request.generationConfig.thinkingConfig.thinkingBudget, 1024);
  });
});

describe('[3] Claude -> internal: thinking signature replay', () => {
  const body = {
    model: 'claude-sonnet-4-5', max_tokens: 2048, temperature: 0.5, top_k: 40, top_p: 0.8, stream: true,
    thinking: { type: 'enabled', budget_tokens: 8000 },
    system: [{ type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } }],
    tools: [{ name: 'lookup', description: 'd', input_schema: { type: 'object' } }],
    tool_choice: { type: 'any' },
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'U' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'T', signature: 'SIG123' }, { type: 'tool_use', id: 'tu1', name: 'lookup', input: { q: 2 } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'R', is_error: false }] },
    ],
    vendor_extra: 42,
  };
  const { request } = claudeToGemini(body);

  test('system blocks clean (no xCacheControl)', () => {
    assert.equal(request.systemInstruction.parts[0].text, 'SYS');
    assert.equal(request.systemInstruction.parts[0].xCacheControl, undefined);
  });
  test('thinking part', () => assert.ok(request.contents[1].parts.some((p: any) => p.thought && p.text === 'T')));
  test('signature + id attached to functionCall', () => {
    assert.ok(request.contents[1].parts.some((p: any) => p.functionCall?.id === 'tu1' && p.thoughtSignature === 'SIG123'));
  });
  test('tool_result resolves name + id', () => {
    assert.equal(request.contents[2].parts[0].functionResponse.name, 'lookup');
    assert.equal(request.contents[2].parts[0].functionResponse.id, 'tu1');
  });
  test('tool_choice any', () => assert.equal(request.toolConfig.functionCallingConfig.mode, 'ANY'));
  test('thinking budget + maxOutputTokens guard + strips incompatible sampling', () => {
    assert.equal(request.generationConfig.thinkingConfig.thinkingBudget, 8000);
    assert.equal(request.generationConfig.maxOutputTokens, 9024);
    assert.equal(request.generationConfig.temperature, undefined);
    assert.equal(request.generationConfig.topK, undefined);
    assert.equal(request.generationConfig.topP, undefined);
  });
  test('no unknown proto sidecar on claude', () => assert.equal(request.xRelayPassthrough, undefined));
  test('signature replayed from cache when absent', () => {
    const replay = claudeToGemini({ model: 'm', messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'lookup', input: { q: 2 } }] }] }).request;
    assert.equal(replay.contents[0].parts[0].thoughtSignature, 'SIG123');
  });
});

describe('[4] Response encoders', () => {
  const chunks = [
    { candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'why' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'hello' }, { functionCall: { name: 'f', args: { a: 1 } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, cachedContentTokenCount: 60 } },
  ];

  test('openai content + reasoning + tool_calls + finish_reason', () => {
    const oai = openaiNonStream(chunks, { model: 'm', id: 'i', created: 1, includeUsage: true }, {});
    assert.equal(oai.choices[0].message.content, 'hello');
    assert.equal(oai.choices[0].message.reasoning_content, 'why');
    assert.equal(oai.choices[0].message.tool_calls[0].function.name, 'f');
    assert.equal(oai.choices[0].finish_reason, 'tool_calls');
  });

  test('openai cached tokens surfaced', () => {
    const oai = openaiNonStream(chunks, { model: 'm', id: 'i', created: 1, includeUsage: true }, {});
    assert.equal(oai.usage.prompt_tokens_details.cached_tokens, 60);
  });

  test('openai SSE works without retaining chunks array', () => {
    const sse = new OpenAISSE({ model: 'm', id: 'i', created: 1, includeUsage: true });
    const out = [sse.start(), ...chunks.flatMap((c) => sse.onChunk(c)), sse.finish([])].join('');
    assert.ok(out.includes('"role":"assistant"'));
    assert.ok(out.includes('hello'));
    assert.ok(out.includes('tool_calls'));
    assert.ok(out.includes('"finish_reason":"tool_calls"'));
    assert.ok(out.includes('"cached_tokens":60'));
    assert.ok(out.includes('[DONE]'));
  });

  test('responsesNonStream encodes output_text + function_call + usage', () => {
    const resp = responsesNonStream(chunks, { model: 'm', id: 'resp_1', created: 1, includeUsage: true });
    assert.equal(resp.object, 'response');
    assert.equal(resp.output_text, 'hello');
    assert.ok(resp.output.some((o: any) => o.type === 'function_call' && o.name === 'f'));
    assert.equal(resp.usage.input_tokens, 100);
  });

  test('responses SSE emits created/delta/completed', () => {
    const rsse = new ResponsesSSE({ model: 'm', id: 'resp_1', created: 1, includeUsage: true });
    const rout = [rsse.start(), ...chunks.flatMap((c) => rsse.onChunk(c)), rsse.finish(chunks)].join('');
    assert.ok(rout.includes('event: response.created'));
    assert.ok(rout.includes('event: response.output_text.delta'));
    assert.ok(rout.includes('event: response.completed'));
  });

  test('claude content blocks', () => {
    const cl = claudeNonStream(chunks, { model: 'm', id: 'msg_1' });
    assert.ok(cl.content.some((c: any) => c.type === 'text'));
    assert.ok(cl.content.some((c: any) => c.type === 'tool_use'));
    assert.ok(cl.content.some((c: any) => c.type === 'thinking'));
  });

  test('claude SSE works without retaining chunks array', () => {
    const csse = new ClaudeSSE({ model: 'm', id: 'msg_1' });
    const cout = [csse.start(), ...chunks.flatMap((c) => csse.onChunk(c)), csse.finish([])].join('');
    assert.ok(cout.includes('event: message_start'));
    assert.ok(cout.includes('content_block_delta'));
    assert.ok(cout.includes('"input_tokens":100'));
    assert.ok(cout.includes('"cache_read_input_tokens":60'));
    assert.ok(cout.includes('event: message_stop'));
  });

  test('gemini native response keeps 1 candidate + parts', () => {
    const gem = geminiNonStream(chunks);
    assert.equal(gem.candidates.length, 1);
    assert.ok(gem.candidates[0].content.parts.some((p: any) => p.text === 'hello'));
  });

  test('sseEvents flushes trailing data without newline', async () => {
    const tailEvents: string[] = [];
    for await (const ev of sseEvents((async function* () { yield Buffer.from('data: {"ok":1}'); })())) tailEvents.push(ev.data);
    assert.equal(tailEvents[0], '{"ok":1}');
  });
});

describe('[5] Fingerprint / cache-key stability', () => {
  const request = { contents: [{ role: 'user', parts: [{ text: 'same' }] }], systemInstruction: { parts: [{ text: 'S' }] } };
  const sk = computeSessionKey(request, 'm', cfg);
  const pk = computePrefixKey(request, 'm', cfg);
  const env1 = buildEnvelope({ account: acct('a1'), cfg, token: 't', model: 'm', request: JSON.parse(JSON.stringify(request)), sessionKey: sk, prefixKey: pk, requestId: 'r', stream: true });
  const env2 = buildEnvelope({ account: acct('a1'), cfg, token: 't', model: 'm', request: JSON.parse(JSON.stringify(request)), sessionKey: sk, prefixKey: pk, requestId: 'r', stream: true });

  test('identical input -> byte-identical envelope', () => assert.equal(stableStringify(env1), stableStringify(env2)));
  test('prefix key stable', () => assert.equal(computePrefixKey(JSON.parse(JSON.stringify(request)), 'm', cfg), pk));
  test('prefix key changes with prefix', () => {
    assert.notEqual(computePrefixKey({ ...request, contents: [{ role: 'user', parts: [{ text: 'other' }] }] }, 'm', cfg), pk);
  });
  test('requestId stable across retries', () => {
    assert.equal(computeRequestId(sk, stableStringify(request), 'm', cfg), computeRequestId(sk, stableStringify(JSON.parse(JSON.stringify(request))), 'm', cfg));
  });
  test('sessionId deterministic', () => assert.equal(env1.request.sessionId, env2.request.sessionId));
});

describe('[6] Scheduler: affinity, concurrency, cooldown, serialization', () => {
  test('affinity, inFlight tracking, and cooldown exclusion', () => {
    const list = [acct('a1'), acct('a2'), acct('a3')];
    const s = new Scheduler(list, cfg);
    const ctx = { sessionKey: 'sess-A', prefixKey: 'pref-A', model: 'm' };
    const first = s.pick(ctx);
    assert.ok(first);
    assert.equal(first.id, s.pick(ctx)?.id);
    assert.ok(s.pick({ sessionKey: 'sess-B', prefixKey: 'pref-B', model: 'm' }));

    s.bind(first, ctx);
    assert.equal(s.stats.byAccount[first.id].inFlight, 1);
    s.release(first);
    assert.equal(s.stats.byAccount[first.id].inFlight, 0);

    first.cooldownUntil = now() + 60000;
    assert.notEqual(s.pick(ctx)?.id, first.id);
  });

  test('same-session requests serialized and waits counted', async () => {
    const s = new Scheduler([acct('a1')], cfg);
    let concurrent = 0, max = 0;
    await Promise.all(Array.from({ length: 6 }, () => s.withSessionLock('same', async () => {
      concurrent++; max = Math.max(max, concurrent);
      await new Promise((r) => setTimeout(r, 5));
      concurrent--;
    })));
    assert.equal(max, 1);
    assert.ok(s.stats.serializedWaits >= 1);
  });

  test('session lock times out instead of hanging behind a stuck request', async () => {
    const s = new Scheduler([acct('a1')], { ...cfg, scheduler: { ...cfg.scheduler, sessionLockTimeoutMs: 30 } });
    let releaseStuck!: () => void;
    const stuck = s.withSessionLock('hung', () => new Promise<string>((r) => { releaseStuck = () => r('stuck'); }));
    const started = now();
    const res = await s.withSessionLock('hung', async () => 'proceeded');
    const elapsed = now() - started;
    releaseStuck();
    await stuck;
    assert.equal(res, 'proceeded');
    assert.ok(elapsed < 500, `expected quick timeout, got ${elapsed}ms`);
  });

  test('aborted waiter exits immediately without breaking lock for other waiters', async () => {
    const s = new Scheduler([acct('a1')], cfg);
    let releaseA!: () => void;
    const order: string[] = [];
    const pA = s.withSessionLock('k', async () => {
      order.push('A-start');
      await new Promise<void>((r) => { releaseA = r; });
      order.push('A-end');
    });
    const ac = new AbortController();
    let bRan = false;
    const pB = s.withSessionLock('k', async () => { bRan = true; }, ac.signal);
    const pC = s.withSessionLock('k', async () => { order.push('C'); });

    ac.abort();
    await assert.rejects(pB, { name: 'AbortError' });
    assert.equal(bRan, false);
    assert.deepEqual(order, ['A-start']);

    releaseA();
    await Promise.all([pA, pC]);
    assert.deepEqual(order, ['A-start', 'A-end', 'C']);
  });
});

describe('[7] Model mapping + error classification', () => {
  const r = new ModelRouter(cfg);

  test('model alias, regex rule, passthrough, and models/ prefix', () => {
    assert.equal(r.map('gpt-4o'), 'gemini-3-flash');
    assert.equal(r.map('gemini-3-pro-high'), 'gemini-3.1-pro-high');
    assert.equal(r.map('some-new-model'), 'some-new-model');
    assert.equal(r.map('models/gemini-2.5-pro'), 'gemini-2.5-pro');
  });

  test('error classification rules', () => {
    assert.equal(classify(429, 'RESOURCE_EXHAUSTED').retryable, true);
    const cQuota = classify(429, '{"error":{"details":[{"reason":"QUOTA_EXHAUSTED","retryDelay":"600s"}]}}');
    assert.equal(cQuota.reason, 'quota');
    assert.equal(cQuota.retryAfterMs, 600_000);
    assert.equal(classify(429, 'MODEL_CAPACITY_EXHAUSTED').reason, 'capacity');
    assert.equal(classify(401, '').retryable, true);
    assert.equal(classify(400, 'bad request').retryable, false);
    assert.equal(classify(503, '').kind, '5xx');
    assert.equal(classify(0, 'ECONNRESET').kind, 'network');
    assert.equal(classify(400, 'prompt has 4030 tokens').kind, 'client');
    assert.equal(classify(400, 'field quota_project is invalid').kind, 'client');
  });

  test('capacity 429 cools model only, not global account', () => {
    const capAcct = acct('cap1');
    coolDown(capAcct, '429', cfg, 'gemini-3-flash', 'capacity');
    assert.ok(capAcct.modelCooldown['gemini-3-flash'] > now());
    assert.equal(capAcct.cooldownUntil, 0);
  });

  test('quota floor skips <=5% in pick and allows in pickRelaxed', () => {
    const lowQ = acct('lowq'); lowQ.quotaRemaining = 3;
    const hiQ = acct('hiq'); hiQ.quotaRemaining = 80;
    const qSched = new Scheduler([lowQ, hiQ], cfg);
    assert.equal(qSched.pick({ sessionKey: 'q1', prefixKey: 'q1', model: 'm' })?.id, 'hiq');
    const lowOnly = new Scheduler([lowQ], cfg);
    assert.equal(lowOnly.pick({ sessionKey: 'q2', prefixKey: 'q2', model: 'm' }), null);
    assert.equal(lowOnly.pickRelaxed({ sessionKey: 'q2', prefixKey: 'q2', model: 'm' })?.id, 'lowq');
  });

  test('concurrent 429 burst deduplicated within window', () => {
    const dedupeAcct = acct('d1');
    const dSched = new Scheduler([dedupeAcct], cfg);
    const dDisp: any = new Dispatcher([dedupeAcct], dSched, { ...cfg, cache: { ...cfg.cache, quotaRefreshMs: 0 } });
    dDisp.onFailure(dedupeAcct, '429', 'm', undefined, 'rate');
    dDisp.onFailure(dedupeAcct, '429', 'm', undefined, 'rate');
    assert.equal(dedupeAcct.consecutiveErrors, 1);
  });

  test('config overlay merges sections, replaces arrays', () => {
    const mc = mergeConfig({ port: 1, upstream: { userAgent: 'ua', baseUrls: ['a', 'b'] } }, { upstream: { baseUrls: ['c'] } });
    assert.equal(mc.upstream.userAgent, 'ua');
    assert.equal(mc.upstream.baseUrls.join(), 'c');
    assert.equal(mc.port, 1);
  });

  test('adding an account only moves sessions onto the new account', () => {
    const base = ['r1', 'r2', 'r3', 'r4'].map(acct);
    const s4 = new Scheduler(base, cfg), s5 = new Scheduler([...base, acct('r5')], cfg);
    let moved = 0;
    for (let i = 0; i < 200; i++) {
      const c = { sessionKey: `sess-${i}`, prefixKey: `p-${i}`, model: 'm' };
      const a = s4.pick(c)!.id, b = s5.pick(c)!.id;
      if (a !== b && b !== 'r5') moved++;
    }
    assert.equal(moved, 0);
  });

  test('hasEligible false when only account is cooling', () => {
    const busy = acct('busy'); busy.cooldownUntil = now() + 60_000;
    assert.equal(new Scheduler([busy], cfg).hasEligible({ sessionKey: 'h', prefixKey: 'h', model: 'm' }), false);
  });

  test('aborted client never reaches account selection', async () => {
    const abAcct = acct('ab1');
    const abDisp = new Dispatcher([abAcct], new Scheduler([abAcct], cfg), { ...cfg, cache: { ...cfg.cache, quotaRefreshMs: 0 } });
    const ac = new AbortController(); ac.abort();
    const abRes: any = { headersSent: true, writableEnded: true, setHeader() {} };
    const abOut = await abDisp.handle({ frontend: { stream: false, model: 'm' } as any, request: { contents: [] }, res: abRes, signal: ac.signal });
    assert.equal(abOut.prompt, 0);
    assert.equal(abAcct.inFlight, 0);
    assert.equal(abDisp.metrics().requests, 0);
  });
});

describe('[8] Protobuf wire decoder', () => {
  // field 1 varint 300, field 2 string "ok", field 3 nested {field1: 7}
  const buf = new Uint8Array([0x08, 0xac, 0x02, 0x12, 0x02, 0x6f, 0x6b, 0x1a, 0x02, 0x08, 0x07]);
  const f = decodeProto(buf);

  test('varint, string, nested message, and collectText', () => {
    assert.equal(f[0].kind, 'varint');
    assert.equal((f[0] as any).value, 300n);
    assert.equal((f[1] as any).text, 'ok');
    assert.ok(Array.isArray((f[2] as any).nested));
    assert.equal((f[2] as any).nested[0].value, 7n);
    assert.ok(collectText(f).some((h) => h.path === '2' && h.text === 'ok'));
  });
});

describe('[9] Runtime state persistence & account lifecycle', () => {
  test('restores project_id + active cooldowns and skips expired', () => {
    const stateFile = `/tmp/agy-selfcheck-state-${process.pid}.json`;
    const stateCfg = { stateFile };
    const a = acct('p1');
    a.project_id = 'proj-persisted';
    a.cooldownUntil = now() + 60_000;
    a.modelCooldown = { 'gemini-3-flash': now() + 60_000, 'expired-m': now() - 1000 };
    flushRuntimeState(stateCfg, [a]);
    const b = acct('p1');
    b.project_id = undefined;
    loadRuntimeState(stateCfg, [b]);
    rmSync(stateFile, { force: true });
    assert.equal(b.project_id, 'proj-persisted');
    assert.ok(b.cooldownUntil > now());
    assert.ok(b.modelCooldown['gemini-3-flash'] > now());
    assert.equal(b.modelCooldown['expired-m'], undefined);
  });

  test('RuntimeStateStore instances are isolated across files', () => {
    const f1 = `/tmp/agy-store-1-${process.pid}.json`;
    const f2 = `/tmp/agy-store-2-${process.pid}.json`;
    const s1 = new RuntimeStateStore({ stateFile: f1 });
    const s2 = new RuntimeStateStore({ stateFile: f2 });
    const a1 = acct('iso1'); a1.project_id = 'proj-1';
    const a2 = acct('iso2'); a2.project_id = 'proj-2';
    s1.scheduleSave([a1]);
    s2.scheduleSave([a2]);
    s1.flush();
    s2.flush();
    const r1 = acct('iso1'); r1.project_id = undefined;
    const r2 = acct('iso2'); r2.project_id = undefined;
    s1.load([r1]);
    s2.load([r2]);
    rmSync(f1, { force: true });
    rmSync(f2, { force: true });
    assert.equal(r1.project_id, 'proj-1');
    assert.equal(r2.project_id, 'proj-2');
  });

  test('revoked account skipped, throws retryable 401, and resets on new refresh_token', async () => {
    const rev = acct('rev1');
    rev.refreshRevoked = true;
    rev.cooldownUntil = now() + 3_600_000;
    const revSched = new Scheduler([rev], cfg);
    assert.equal(revSched.pick({ sessionKey: 's', prefixKey: 'p', model: 'm' }), null);
    assert.equal(revSched.pickRelaxed({ sessionKey: 's', prefixKey: 'p', model: 'm' }), null);

    let revErr: any;
    try { await ensureAccessToken(rev, cfg); } catch (e) { revErr = e; }
    assert.equal(revErr?.status, 401);
    assert.equal(classify(revErr.status, '', revErr).retryable, true);

    const disp = new Dispatcher([rev], revSched, { ...cfg, cache: { ...cfg.cache, quotaRefreshMs: 0 } });
    const reloadedSame = disp.reloadAccounts([acct('rev1')]);
    assert.equal(reloadedSame[0].refreshRevoked, true);
    assert.ok(reloadedSame[0].cooldownUntil > now());

    const fresh = acct('rev1');
    fresh.refresh_token = 'new-refresh-token';
    const reloadedNew = disp.reloadAccounts([fresh]);
    assert.equal(reloadedNew[0].refreshRevoked, false);
    assert.equal(reloadedNew[0].cooldownUntil, 0);
  });

  test('accountsDir loads per-file JSON and skips malformed files', () => {
    const tmpDir = `/tmp/agy-selfcheck-accounts-${process.pid}`;
    rmSync(tmpDir, { recursive: true, force: true });
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(`${tmpDir}/acct-one.json`, JSON.stringify({ refresh_token: '1//one', proxy: 'http://127.0.0.1:8888' }));
    writeFileSync(`${tmpDir}/acct-broken.json`, '{not-valid-json');
    const prevEnv = process.env.AGY_ACCOUNTS_JSON;
    delete process.env.AGY_ACCOUNTS_JSON;
    const loadedDir = loadAccounts({ ...cfg, accountsFile: '/tmp/agy-nonexistent.json', accountsDir: tmpDir });
    if (prevEnv !== undefined) process.env.AGY_ACCOUNTS_JSON = prevEnv;
    rmSync(tmpDir, { recursive: true, force: true });
    assert.equal(loadedDir.length, 1);
    assert.equal(loadedDir[0].id, 'acct-one');
    assert.equal(loadedDir[0].proxy, 'http://127.0.0.1:8888');
  });

  test('persistTokens writes rotated tokens back to both main and accountsDir files with mode 0600', () => {
    const pDir = `/tmp/agy-persist-${process.pid}`;
    rmSync(pDir, { recursive: true, force: true });
    mkdirSync(`${pDir}/accounts`, { recursive: true });
    writeFileSync(`${pDir}/main.json`, JSON.stringify([{ id: 'm1', refresh_token: 'old-m1' }]), { mode: 0o644 });
    writeFileSync(`${pDir}/accounts/solo.json`, JSON.stringify({ refresh_token: 'old-solo' }), { mode: 0o644 });
    const pAccts = loadAccounts({ ...cfg, accountsFile: `${pDir}/main.json`, accountsDir: `${pDir}/accounts` });
    for (const a of pAccts) { a.refresh_token = `new-${a.id}`; a.access_token = `at-${a.id}`; }
    const prevEnv = process.env.AGY_PERSIST_TOKENS;
    process.env.AGY_PERSIST_TOKENS = '1';
    persistTokens(cfg, pAccts);
    if (prevEnv === undefined) delete process.env.AGY_PERSIST_TOKENS; else process.env.AGY_PERSIST_TOKENS = prevEnv;
    const main = JSON.parse(readFileSync(`${pDir}/main.json`, 'utf8'));
    const solo = JSON.parse(readFileSync(`${pDir}/accounts/solo.json`, 'utf8'));
    assert.equal(main[0].refresh_token, 'new-m1');
    assert.equal(main[0].access_token, 'at-m1');
    assert.equal(solo.refresh_token, 'new-solo');
    assert.equal(solo.access_token, 'at-solo');
    assert.equal(statSync(`${pDir}/main.json`).mode & 0o777, 0o600);
    assert.equal(statSync(`${pDir}/accounts/solo.json`).mode & 0o777, 0o600);
    rmSync(pDir, { recursive: true, force: true });
  });

  test('extractQuota handles fraction and percent keys', () => {
    assert.equal(extractQuota({ quota: { remainingFraction: 0.5 } }), 50);
    assert.equal(extractQuota({ remainingPercent: 30 }), 30);
  });

  test('ModelRouter.fallbacksFor reads configured fallback chain', () => {
    const tmpModels = `/tmp/agy-selfcheck-models-${process.pid}.json`;
    writeFileSync(tmpModels, JSON.stringify({ aliases: {}, rules: [], fallbacks: { 'gemini-3.1-pro-high': ['gemini-3.1-pro-low', 'gemini-2.5-pro'] } }));
    const fbRouter = new ModelRouter({ modelsFile: tmpModels });
    rmSync(tmpModels, { force: true });
    assert.deepEqual(fbRouter.fallbacksFor('gemini-3.1-pro-high'), ['gemini-3.1-pro-low', 'gemini-2.5-pro']);
    assert.deepEqual(fbRouter.fallbacksFor('other'), []);
  });
});

describe('Remote media fetch guard', () => {
  test('private, loopback and mapped addresses are blocked; public ones allowed', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1']) {
      assert.equal(isBlockedAddress(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '142.250.0.1', '2001:4860:4860::8888']) assert.equal(isBlockedAddress(ip), false, ip);
  });

  test('resolveRemoteMedia never fetches a loopback URL (direct or by hostname)', async () => {
    let hits = 0;
    const srv = http.createServer((_req, res) => { hits++; res.end('x'); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as any).port;
    const req = { contents: [{ role: 'user', parts: [
      { fileData: { fileUri: `http://127.0.0.1:${port}/a.png`, mimeType: 'image/png' } },
      { fileData: { fileUri: `http://localhost:${port}/b.png`, mimeType: 'image/png' } },
    ] }] };
    await resolveRemoteMedia(req);
    srv.close();
    assert.equal(hits, 0);
    assert.ok(req.contents[0].parts.every((p: any) => p.fileData && !p.inlineData));
  });
});
