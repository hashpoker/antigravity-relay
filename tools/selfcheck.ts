/** Offline self-check: protocol fidelity, fingerprint stability, scheduling, protobuf decoding. */
import { loadConfig, mergeConfig, stableStringify, sseEvents } from '../src/util.ts';
import { ModelRouter } from '../src/models.ts';
import { openaiToGemini, openaiNonStream, OpenAISSE, responsesToGemini, responsesNonStream, ResponsesSSE } from '../src/protocol/openai.ts';
import { claudeToGemini, claudeNonStream, ClaudeSSE, signatureCache } from '../src/protocol/claude.ts';
import { geminiRequest, geminiNonStream } from '../src/protocol/gemini.ts';
import { buildEnvelope, computePrefixKey, computeSessionKey, computeRequestId, classify } from '../src/upstream.ts';
import { Scheduler } from '../src/selector.ts';
import { decodeProto, collectText } from '../src/protobuf.ts';
import { mkdirSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { loadRuntimeState, flushRuntimeState, ensureAccessToken, coolDown, loadAccounts, persistTokens, extractQuota, type Account } from '../src/accounts.ts';
import { Dispatcher } from '../src/dispatch.ts';
import { now } from '../src/util.ts';

let pass = 0, fail = 0;
const ok = (name: string, cond: any, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${detail}`); }
};

const cfg = loadConfig();
const acct = (id: string): Account => ({
  id, refresh_token: 'x', enabled: true, weight: 1, inFlight: 0, cooldownUntil: 0,
  modelCooldown: {}, consecutiveErrors: 0, lastUsed: 0, project_id: `proj-${id}`,
});

console.log('\n[1] Gemini native: byte-for-byte passthrough');
{
  const body = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { temperature: 0.7, maxOutputTokens: 999, thinkingConfig: { includeThoughts: true } }, safetySettings: [{ category: 'X', threshold: 'Y' }], tools: [{ functionDeclarations: [{ name: 'f', parametersJsonSchema: { type: 'object', $schema: 'x' } }] }], customVendorField: { a: 1 } };
  const { request } = geminiRequest(body);
  ok('request object is the original object', request === body);
  ok('no field removed or rewritten', stableStringify(request) === stableStringify(body));
  const env = buildEnvelope({ account: acct('a1'), cfg, token: 't', model: 'm', request, sessionKey: 's', prefixKey: 'p', requestId: 'r', stream: true });
  ok('envelope wraps without touching request field values', env.request.generationConfig.maxOutputTokens === 999 && env.request.safetySettings.length === 1 && env.request.tools[0].functionDeclarations[0].parametersJsonSchema.$schema === 'x');
}

console.log('\n[2] OpenAI -> internal: full field coverage');
{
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
  ok('stream flag', stream === true);
  ok('system -> systemInstruction', request.systemInstruction.parts[0].text === 'SYS');
  ok('tool_calls -> functionCall with args + id', request.contents[1].parts.some((p: any) => p.functionCall?.name === 'lookup' && p.functionCall.id === 'c1' && p.functionCall.args.q === 1));
  ok('consecutive tool + user merged cleanly', request.contents.length === 3 && request.contents[2].parts.filter((p: any) => p.functionResponse).length === 2 && request.contents[2].parts[0].functionResponse.id === 'c1');
  ok('tool result resolves name from id', request.contents[2].parts[0].functionResponse.name === 'lookup');
  ok('multimodal inlineData', request.contents[2].parts.some((p: any) => p.inlineData?.data === 'AAAA'));
  ok('reasoning_content preserved as thought part', request.contents[1].parts.some((p: any) => p.thought && p.text === 'THOUGHT'));
  ok('tools use parametersJsonSchema without invalid proto keys', request.tools[0].functionDeclarations[0].parametersJsonSchema?.type === 'object' && request.tools[0].functionDeclarations[0].strict === undefined);
  ok('tool_choice mapped without invalid parallelCalls', request.toolConfig.functionCallingConfig.allowedFunctionNames[0] === 'lookup' && request.toolConfig.functionCallingConfig.parallelCalls === undefined);
  ok('generationConfig full mapping + thinkingBudget guard', request.generationConfig.maxOutputTokens === 25600 && request.generationConfig.responseJsonSchema.type === 'object' && request.generationConfig.thinkingConfig.thinkingBudget === 24576 && request.generationConfig.candidateCount === 2 && request.generationConfig.seed === 7);
  ok('no unknown proto sidecar injected', request.xRelayPassthrough === undefined);
  const emptyArgs = openaiToGemini({ model: 'gpt-4o', messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c0', type: 'function', function: { name: 'ping', arguments: '' } }] }] }).request;
  ok('empty tool arguments parses to {} not {raw:""}', JSON.stringify(emptyArgs.contents[0].parts[0].functionCall.args) === '{}');
  const respReq = responsesToGemini({ model: 'gpt-5', instructions: 'SYS', input: 'hello', max_output_tokens: 512, reasoning: { effort: 'low' } });
  ok('responsesToGemini maps instructions + input + reasoning', respReq.request.systemInstruction.parts[0].text === 'SYS' && respReq.request.contents[0].parts[0].text === 'hello' && respReq.request.generationConfig.thinkingConfig.thinkingBudget === 1024);
}

console.log('\n[3] Claude -> internal: thinking signature replay');
{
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
  ok('system blocks clean (no xCacheControl)', request.systemInstruction.parts[0].text === 'SYS' && request.systemInstruction.parts[0].xCacheControl === undefined);
  ok('thinking part', request.contents[1].parts.some((p: any) => p.thought && p.text === 'T'));
  ok('signature + id attached to functionCall', request.contents[1].parts.some((p: any) => p.functionCall?.id === 'tu1' && p.thoughtSignature === 'SIG123'));
  ok('tool_result resolves name + id', request.contents[2].parts[0].functionResponse.name === 'lookup' && request.contents[2].parts[0].functionResponse.id === 'tu1');
  ok('tool_choice any', request.toolConfig.functionCallingConfig.mode === 'ANY');
  ok('thinking budget + maxOutputTokens guard + strips incompatible sampling', request.generationConfig.thinkingConfig.thinkingBudget === 8000 && request.generationConfig.maxOutputTokens === 9024 && request.generationConfig.temperature === undefined && request.generationConfig.topK === undefined && request.generationConfig.topP === undefined);
  ok('no unknown proto sidecar on claude', request.xRelayPassthrough === undefined);
  const replay = claudeToGemini({ model: 'm', messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'lookup', input: { q: 2 } }] }] }).request;
  ok('signature replayed from cache when absent', replay.contents[0].parts[0].thoughtSignature === 'SIG123');
}

console.log('\n[4] Response encoders');
{
  const chunks = [
    { candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'why' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'hello' }, { functionCall: { name: 'f', args: { a: 1 } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, cachedContentTokenCount: 60 } },
  ];
  const oai = openaiNonStream(chunks, { model: 'm', id: 'i', created: 1, includeUsage: true }, {});
  ok('openai content + reasoning + tool_calls + finish_reason', oai.choices[0].message.content === 'hello' && oai.choices[0].message.reasoning_content === 'why' && oai.choices[0].message.tool_calls[0].function.name === 'f' && oai.choices[0].finish_reason === 'tool_calls');
  ok('openai cached tokens surfaced', oai.usage.prompt_tokens_details.cached_tokens === 60);
  const sse = new OpenAISSE({ model: 'm', id: 'i', created: 1, includeUsage: true });
  const out = [sse.start(), ...chunks.flatMap((c) => sse.onChunk(c)), sse.finish(chunks)].join('');
  ok('openai SSE has role/text/tool/tool_calls finish/done', out.includes('"role":"assistant"') && out.includes('hello') && out.includes('tool_calls') && out.includes('"finish_reason":"tool_calls"') && out.includes('[DONE]'));
  const resp = responsesNonStream(chunks, { model: 'm', id: 'resp_1', created: 1, includeUsage: true });
  ok('responsesNonStream encodes output_text + function_call + usage', resp.object === 'response' && resp.output_text === 'hello' && resp.output.some((o: any) => o.type === 'function_call' && o.name === 'f') && resp.usage.input_tokens === 100);
  const rsse = new ResponsesSSE({ model: 'm', id: 'resp_1', created: 1, includeUsage: true });
  const rout = [rsse.start(), ...chunks.flatMap((c) => rsse.onChunk(c)), rsse.finish(chunks)].join('');
  ok('responses SSE emits created/delta/completed', rout.includes('event: response.created') && rout.includes('event: response.output_text.delta') && rout.includes('event: response.completed'));
  const cl = claudeNonStream(chunks, { model: 'm', id: 'msg_1' });
  ok('claude content blocks', cl.content.some((c: any) => c.type === 'text') && cl.content.some((c: any) => c.type === 'tool_use') && cl.content.some((c: any) => c.type === 'thinking'));
  const csse = new ClaudeSSE({ model: 'm', id: 'msg_1' });
  const cout = [csse.start(), ...chunks.flatMap((c) => csse.onChunk(c)), csse.finish(chunks)].join('');
  ok('claude SSE event sequence + input/cache usage', cout.includes('event: message_start') && cout.includes('content_block_delta') && cout.includes('"input_tokens":100') && cout.includes('"cache_read_input_tokens":60') && cout.includes('event: message_stop'));
  const gem = geminiNonStream(chunks);
  ok('gemini native response keeps 1 candidate + parts', gem.candidates.length === 1 && gem.candidates[0].content.parts.some((p: any) => p.text === 'hello'));
  const tailEvents: string[] = [];
  for await (const ev of sseEvents((async function* () { yield Buffer.from('data: {"ok":1}'); })())) tailEvents.push(ev.data);
  ok('sseEvents flushes trailing data without newline', tailEvents[0] === '{"ok":1}');
}

console.log('\n[5] Fingerprint / cache-key stability');
{
  const request = { contents: [{ role: 'user', parts: [{ text: 'same' }] }], systemInstruction: { parts: [{ text: 'S' }] } };
  const sk = computeSessionKey(request, 'm', cfg);
  const pk = computePrefixKey(request, 'm', cfg);
  const env1 = buildEnvelope({ account: acct('a1'), cfg, token: 't', model: 'm', request: JSON.parse(JSON.stringify(request)), sessionKey: sk, prefixKey: pk, requestId: 'r', stream: true });
  const env2 = buildEnvelope({ account: acct('a1'), cfg, token: 't', model: 'm', request: JSON.parse(JSON.stringify(request)), sessionKey: sk, prefixKey: pk, requestId: 'r', stream: true });
  ok('identical input -> byte-identical envelope', stableStringify(env1) === stableStringify(env2));
  ok('prefix key stable', computePrefixKey(JSON.parse(JSON.stringify(request)), 'm', cfg) === pk);
  ok('prefix key changes with prefix', computePrefixKey({ ...request, contents: [{ role: 'user', parts: [{ text: 'other' }] }] }, 'm', cfg) !== pk);
  ok('requestId stable across retries', computeRequestId(sk, stableStringify(request), 'm', cfg) === computeRequestId(sk, stableStringify(JSON.parse(JSON.stringify(request))), 'm', cfg));
  ok('sessionId deterministic', env1.request.sessionId === env2.request.sessionId);
}

console.log('\n[6] Scheduler: affinity, concurrency, cooldown, serialization');
{
  const list = [acct('a1'), acct('a2'), acct('a3')];
  const s = new Scheduler(list, cfg);
  const ctx = { sessionKey: 'sess-A', prefixKey: 'pref-A', model: 'm' };
  const first = s.pick(ctx);
  ok('picks an account', !!first);
  const again = s.pick(ctx);
  ok('same session -> same account (cache affinity)', first?.id === again?.id);
  const other = s.pick({ sessionKey: 'sess-B', prefixKey: 'pref-B', model: 'm' });
  ok('different session may spread', !!other);
  if (first) {
    s.bind(first, ctx);
    ok('inFlight tracked', s.stats.byAccount[first.id].inFlight === 1);
    s.release(first);
    ok('inFlight released', s.stats.byAccount[first.id].inFlight === 0);
    first.cooldownUntil = now() + 60000;
    const next = s.pick(ctx);
    ok('cooldown excludes account', next?.id !== first.id);
  }
  let concurrent = 0, max = 0;
  await Promise.all(Array.from({ length: 6 }, () => s.withSessionLock('same', async () => {
    concurrent++; max = Math.max(max, concurrent);
    await new Promise((r) => setTimeout(r, 5));
    concurrent--;
  })));
  ok('same-session requests serialized', max === 1);
  ok('serialized waits counted', s.stats.serializedWaits >= 1);
}

console.log('\n[7] Model mapping + error classification');
{
  const r = new ModelRouter(cfg);
  ok('alias', r.map('gpt-4o') === 'gemini-3-flash');
  ok('regex rule', r.map('gemini-3-pro-high') === 'gemini-3.1-pro-high');
  ok('unknown passthrough', r.map('some-new-model') === 'some-new-model');
  ok('models/ prefix stripped', r.map('models/gemini-2.5-pro') === 'gemini-2.5-pro');
  ok('429 retryable', classify(429, 'RESOURCE_EXHAUSTED').retryable === true);
  const cQuota = classify(429, '{"error":{"details":[{"reason":"QUOTA_EXHAUSTED","retryDelay":"600s"}]}}');
  ok('429 QUOTA_EXHAUSTED parsed with retryDelay', cQuota.reason === 'quota' && cQuota.retryAfterMs === 600_000);
  const cCap = classify(429, 'MODEL_CAPACITY_EXHAUSTED');
  ok('429 MODEL_CAPACITY_EXHAUSTED parsed as capacity', cCap.reason === 'capacity');
  const capAcct = acct('cap1');
  coolDown(capAcct, '429', cfg, 'gemini-3-flash', 'capacity');
  ok('capacity 429 cools model only, not global account', capAcct.modelCooldown['gemini-3-flash'] > now() && capAcct.cooldownUntil === 0);
  const lowQ = acct('lowq'); lowQ.quotaRemaining = 3;
  const hiQ = acct('hiq'); hiQ.quotaRemaining = 80;
  const qSched = new Scheduler([lowQ, hiQ], cfg);
  ok('quota floor skips <=5% in pick', qSched.pick({ sessionKey: 'q1', prefixKey: 'q1', model: 'm' })?.id === 'hiq');
  const lowOnly = new Scheduler([lowQ], cfg);
  ok('quota floor allows <=5% in pickRelaxed fallback', lowOnly.pick({ sessionKey: 'q2', prefixKey: 'q2', model: 'm' }) === null && lowOnly.pickRelaxed({ sessionKey: 'q2', prefixKey: 'q2', model: 'm' })?.id === 'lowq');
  const dedupeAcct = acct('d1');
  const dSched = new Scheduler([dedupeAcct], cfg);
  const dDisp: any = new Dispatcher([dedupeAcct], dSched, { ...cfg, cache: { ...cfg.cache, quotaRefreshMs: 0 } });
  dDisp.onFailure(dedupeAcct, '429', 'm', undefined, 'rate');
  dDisp.onFailure(dedupeAcct, '429', 'm', undefined, 'rate');
  ok('concurrent 429 burst deduplicated within window', dedupeAcct.consecutiveErrors === 1);
  ok('401 retryable', classify(401, '').retryable === true);
  ok('400 not retryable', classify(400, 'bad request').retryable === false);
  ok('5xx retryable', classify(503, '').kind === '5xx');
  ok('network retryable', classify(0, 'ECONNRESET').kind === 'network');
  const mc = mergeConfig({ port: 1, upstream: { userAgent: 'ua', baseUrls: ['a', 'b'] } }, { upstream: { baseUrls: ['c'] } });
  ok('config overlay merges sections, replaces arrays', mc.upstream.userAgent === 'ua' && mc.upstream.baseUrls.join() === 'c' && mc.port === 1);
  ok('"403" digits in a 400 message stay client', classify(400, 'prompt has 4030 tokens').kind === 'client');
  ok('bare "quota" prose in a 400 stays client', classify(400, 'field quota_project is invalid').kind === 'client');
  // rendezvous: adding one account must move only sessions that now land on the new account
  const base = ['r1', 'r2', 'r3', 'r4'].map(acct);
  const s4 = new Scheduler(base, cfg), s5 = new Scheduler([...base, acct('r5')], cfg);
  let moved = 0;
  for (let i = 0; i < 200; i++) {
    const c = { sessionKey: `sess-${i}`, prefixKey: `p-${i}`, model: 'm' };
    const a = s4.pick(c)!.id, b = s5.pick(c)!.id;
    if (a !== b && b !== 'r5') moved++;
  }
  ok('adding an account only moves sessions onto the new account', moved === 0, `moved=${moved}`);
  const busy = acct('busy'); busy.cooldownUntil = now() + 60_000;
  ok('hasEligible false when only account is cooling', new Scheduler([busy], cfg).hasEligible({ sessionKey: 'h', prefixKey: 'h', model: 'm' }) === false);
  const abAcct = acct('ab1');
  const abDisp = new Dispatcher([abAcct], new Scheduler([abAcct], cfg), { ...cfg, cache: { ...cfg.cache, quotaRefreshMs: 0 } });
  const ac = new AbortController(); ac.abort();
  const abRes: any = { headersSent: true, writableEnded: true, setHeader() {} };
  const abOut = await abDisp.handle({ frontend: { stream: false, model: 'm' } as any, request: { contents: [] }, res: abRes, signal: ac.signal });
  ok('aborted client never reaches account selection', abOut.prompt === 0 && abAcct.inFlight === 0 && abDisp.metrics().requests === 0);
}

console.log('\n[8] Protobuf wire decoder');
{
  // field 1 varint 300, field 2 string "ok", field 3 nested {field1: 7}
  const buf = new Uint8Array([0x08, 0xac, 0x02, 0x12, 0x02, 0x6f, 0x6b, 0x1a, 0x02, 0x08, 0x07]);
  const f = decodeProto(buf);
  ok('varint decoded', f[0].kind === 'varint' && (f[0] as any).value === 300n);
  ok('string decoded', (f[1] as any).text === 'ok');
  ok('nested message decoded', Array.isArray((f[2] as any).nested) && (f[2] as any).nested[0].value === 7n);
  ok('collectText paths', collectText(f).some((h) => h.path === '2' && h.text === 'ok'));
}

console.log('\n[9] Runtime state persistence');
{
  const stateCfg = { stateFile: '/tmp/agy-selfcheck-state.json' };
  const a = acct('p1');
  a.project_id = 'proj-persisted';
  a.cooldownUntil = now() + 60_000;
  a.modelCooldown = { 'gemini-3-flash': now() + 60_000, 'expired-m': now() - 1000 };
  flushRuntimeState(stateCfg, [a]);
  const b = acct('p1');
  b.project_id = undefined;
  loadRuntimeState(stateCfg, [b]);
  ok('restores project_id + active cooldowns and skips expired', b.project_id === 'proj-persisted' && b.cooldownUntil > now() && b.modelCooldown['gemini-3-flash'] > now() && !b.modelCooldown['expired-m']);

  const rev = acct('rev1');
  rev.refreshRevoked = true;
  rev.cooldownUntil = now() + 3_600_000;
  const revSched = new Scheduler([rev], cfg);
  ok('revoked account skipped by pick and pickRelaxed', revSched.pick({ sessionKey: 's', prefixKey: 'p', model: 'm' }) === null && revSched.pickRelaxed({ sessionKey: 's', prefixKey: 'p', model: 'm' }) === null);
  let revErr: any;
  try { await ensureAccessToken(rev, cfg); } catch (e) { revErr = e; }
  ok('revoked error classifies as retryable 401', revErr?.status === 401 && classify(revErr.status, '', revErr).retryable === true);
  const disp = new Dispatcher([rev], revSched, { ...cfg, cache: { ...cfg.cache, quotaRefreshMs: 0 } });
  const reloadedSame = disp.reloadAccounts([acct('rev1')]);
  ok('reload with same refresh_token keeps revoked + cooldown', reloadedSame[0].refreshRevoked === true && reloadedSame[0].cooldownUntil > now());
  const fresh = acct('rev1');
  fresh.refresh_token = 'new-refresh-token';
  const reloadedNew = disp.reloadAccounts([fresh]);
  ok('reload with new refresh_token clears revoked + cooldown', reloadedNew[0].refreshRevoked === false && reloadedNew[0].cooldownUntil === 0);

  const tmpDir = '/tmp/agy-selfcheck-accounts';
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });
  writeFileSync(`${tmpDir}/acct-one.json`, JSON.stringify({ refresh_token: '1//one', proxy: 'http://127.0.0.1:8888' }));
  writeFileSync(`${tmpDir}/acct-broken.json`, '{not-valid-json');
  const prevEnv = process.env.AGY_ACCOUNTS_JSON;
  delete process.env.AGY_ACCOUNTS_JSON;
  const loadedDir = loadAccounts({ ...cfg, accountsFile: '/tmp/agy-nonexistent.json', accountsDir: tmpDir });
  if (prevEnv !== undefined) process.env.AGY_ACCOUNTS_JSON = prevEnv;
  rmSync(tmpDir, { recursive: true, force: true });
  ok('accountsDir loads per-file JSON and skips malformed files', loadedDir.length === 1 && loadedDir[0].id === 'acct-one' && loadedDir[0].proxy === 'http://127.0.0.1:8888');
  {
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
    ok('persistTokens writes rotated refresh_token back', main[0].refresh_token === 'new-m1' && main[0].access_token === 'at-m1');
    ok('persistTokens also writes accountsDir files', solo.refresh_token === 'new-solo' && solo.access_token === 'at-solo');
    ok('persisted credential files are 0600', (statSync(`${pDir}/main.json`).mode & 0o777) === 0o600 && (statSync(`${pDir}/accounts/solo.json`).mode & 0o777) === 0o600);
    rmSync(pDir, { recursive: true, force: true });
  }
  ok('quota fraction 0.5 read as 50%', extractQuota({ quota: { remainingFraction: 0.5 } }) === 50);
  ok('quota percent 30 kept as 30%', extractQuota({ remainingPercent: 30 }) === 30);

  const tmpModels = '/tmp/agy-selfcheck-models.json';
  writeFileSync(tmpModels, JSON.stringify({ aliases: {}, rules: [], fallbacks: { 'gemini-3.1-pro-high': ['gemini-3.1-pro-low', 'gemini-2.5-pro'] } }));
  const fbRouter = new ModelRouter({ modelsFile: tmpModels });
  rmSync(tmpModels, { force: true });
  ok('ModelRouter.fallbacksFor reads configured fallback chain', fbRouter.fallbacksFor('gemini-3.1-pro-high').join(',') === 'gemini-3.1-pro-low,gemini-2.5-pro' && fbRouter.fallbacksFor('other').length === 0);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exit(1);
