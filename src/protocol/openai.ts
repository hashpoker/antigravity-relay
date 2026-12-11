import {
  copyGeminiFields, mergeConsecutiveContents, mediaToGeminiPart, geminiPartToOpenAI, textOfParts, thoughtOfParts,
  functionCallsOf, mergeUsage, usageSum, finishReasonOf, modelOf, mapFinishToOpenAI, mergeChunks, type UsageTotals,
} from './core.ts';
import { deterministicId, stableStringify } from '../util.ts';

function toParts(content: any): any[] {
  if (content === null || content === undefined) return [{ text: '' }];
  if (typeof content === 'string') return [{ text: content }];
  if (Array.isArray(content)) return content.map(mediaToGeminiPart);
  if (typeof content === 'object') return [mediaToGeminiPart(content)];
  return [{ text: String(content) }];
}

export function openaiToGemini(body: any, opts: { enableThinking?: boolean } = {}): { request: any; stream: boolean } {
  const contents: any[] = [];
  const systemParts: any[] = [];
  const toolNames = new Map<string, string>();

  for (const msg of body?.messages || []) {
    const role = msg?.role;
    if (role === 'system' || role === 'developer') {
      for (const p of toParts(msg.content)) systemParts.push(p);
      continue;
    }
    if (role === 'assistant') {
      const parts: any[] = [];
      if (msg.reasoning_content) parts.push({ text: String(msg.reasoning_content), thought: true });
      if (msg.content !== null && msg.content !== undefined && msg.content !== '') {
        for (const p of toParts(msg.content)) parts.push(p);
      }
      for (const tc of msg.tool_calls || []) {
        const name = tc.function?.name || tc.name || 'unknown';
        if (tc.id) toolNames.set(String(tc.id), name);
        let args: any = {};
        const rawArgs = tc.function?.arguments;
        if (typeof rawArgs === 'string') {
          const trimmed = rawArgs.trim();
          if (trimmed) {
            try { args = JSON.parse(trimmed); } catch { args = { raw: rawArgs }; }
          }
        } else if (rawArgs && typeof rawArgs === 'object') {
          args = rawArgs;
        }
        const fc: any = { name, args };
        if (tc.id) fc.id = String(tc.id);
        parts.push({ functionCall: fc, ...(tc.thought_signature ? { thoughtSignature: tc.thought_signature } : {}) });
      }
      const legacy = msg.function_call;
      if (legacy) parts.push({ functionCall: { name: legacy.name, args: safeParse(legacy.arguments) } });
      if (!parts.length) parts.push({ text: '' });
      contents.push({ role: 'model', parts });
      continue;
    }
    if (role === 'tool' || role === 'function') {
      const id = String(msg.tool_call_id || msg.name || 'tool');
      const name = toolNames.get(id) || msg.name || id;
      const response = typeof msg.content === 'string' ? safeParse(msg.content) : msg.content;
      const fr: any = { name, response: { content: response } };
      if (msg.tool_call_id) fr.id = String(msg.tool_call_id);
      contents.push({ role: 'user', parts: [{ functionResponse: fr }] });
      continue;
    }
    contents.push({ role: role === 'model' ? 'model' : 'user', parts: toParts(msg.content) });
  }

  const request: any = { contents: mergeConsecutiveContents(contents) };
  if (systemParts.length) request.systemInstruction = { role: 'system', parts: systemParts };

  const tools = (body?.tools || []).filter((t: any) => t?.type === 'function' || t?.function).map((t: any) => {
    const f = t.function || t;
    const decl: any = { name: f.name, ...(f.description !== undefined ? { description: f.description } : {}) };
    if (f.parameters !== undefined) decl.parametersJsonSchema = f.parameters;
    return decl;
  });
  if (tools.length) request.tools = [{ functionDeclarations: tools }];

  const choice = body?.tool_choice;
  if (choice !== undefined) {
    const mode = typeof choice === 'string'
      ? ({ auto: 'AUTO', none: 'NONE', required: 'ANY' } as any)[choice] || 'AUTO'
      : 'ANY';
    const cfg: any = { mode };
    if (typeof choice === 'object' && choice.function?.name) cfg.allowedFunctionNames = [choice.function.name];
    request.toolConfig = { functionCallingConfig: cfg };
  }

  const gen: any = {};
  if (body.temperature !== undefined) gen.temperature = body.temperature;
  if (body.top_p !== undefined) gen.topP = body.top_p;
  if (body.top_k !== undefined) gen.topK = body.top_k;
  const maxTokens = body.max_tokens ?? body.max_completion_tokens;
  if (maxTokens !== undefined) gen.maxOutputTokens = maxTokens;
  if (body.stop !== undefined) gen.stopSequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (body.n !== undefined) gen.candidateCount = body.n;
  if (body.seed !== undefined) gen.seed = body.seed;
  if (body.presence_penalty !== undefined) gen.presencePenalty = body.presence_penalty;
  if (body.frequency_penalty !== undefined) gen.frequencyPenalty = body.frequency_penalty;
  if (body.response_format) {
    const rf = body.response_format;
    if (rf.type === 'json_object') gen.responseMimeType = 'application/json';
    if (rf.type === 'json_schema') {
      gen.responseMimeType = 'application/json';
      if (rf.json_schema?.schema) gen.responseJsonSchema = rf.json_schema.schema;
    }
    if (rf.type === 'text') gen.responseMimeType = 'text/plain';
  }
  const effort = body.reasoning_effort ?? body.thinking;
  if (effort !== undefined) {
    const budgets: any = { minimal: 512, low: 1024, medium: 8192, high: 24576 };
    if (typeof effort === 'object') {
      gen.thinkingConfig = { includeThoughts: effort.type !== 'disabled', ...(effort.budget_tokens ? { thinkingBudget: effort.budget_tokens } : {}) };
    } else if (typeof effort === 'number') gen.thinkingConfig = { includeThoughts: true, thinkingBudget: effort };
    else gen.thinkingConfig = { includeThoughts: true, thinkingBudget: budgets[effort] ?? 8192 };
  } else if (opts.enableThinking) {
    gen.thinkingConfig = { includeThoughts: true };
  }
  if (gen.thinkingConfig?.includeThoughts) {
    if (/claude/i.test(String(body.model || ''))) {
      delete gen.temperature;
      delete gen.topK;
      if (gen.topP !== undefined && gen.topP < 0.95) delete gen.topP;
    }
    if (gen.thinkingConfig.thinkingBudget && gen.maxOutputTokens !== undefined && gen.maxOutputTokens <= gen.thinkingConfig.thinkingBudget) {
      gen.maxOutputTokens = gen.thinkingConfig.thinkingBudget + 1024;
    }
  }
  if (body.logprobs !== undefined) { gen.responseLogprobs = body.logprobs; if (body.top_logprobs !== undefined) gen.logprobs = body.top_logprobs; }
  if (body.modalities) gen.responseModalities = body.modalities;
  if (Object.keys(gen).length) request.generationConfig = gen;

  copyGeminiFields(body, request);
  return { request, stream: body?.stream === true };
}

function safeParse(s: any): any {
  if (typeof s !== 'string') return s ?? {};
  try { return JSON.parse(s); } catch { return { content: s }; }
}

type OaiCtx = { model: string; id: string; created: number; includeUsage: boolean };

function toolCallsFromChunk(chunk: any, startIndex: number, reqId: string): any[] {
  const calls = functionCallsOf(chunk?.candidates?.[0]?.content?.parts);
  return calls.map((c, i) => ({
    index: startIndex + i,
    id: c.id || `call_${deterministicId(`${reqId}|${c.name}|${startIndex + i}`).slice(0, 20)}`,
    type: 'function',
    function: { name: c.name, arguments: typeof c.args === 'string' ? c.args : stableStringify(c.args || {}) },
  }));
}

export function openaiNonStream(chunks: any[], ctx: OaiCtx, _body: any): any {
  const merged = mergeChunks(chunks);
  const parts = merged.candidates?.[0]?.content?.parts || [];
  const text = textOfParts(parts);
  const thought = thoughtOfParts(parts);
  const images = parts.filter((p: any) => p.inlineData || p.fileData).map(geminiPartToOpenAI);
  const calls = functionCallsOf(parts);
  const message: any = { role: 'assistant', content: text || null };
  if (thought) message.reasoning_content = thought;
  if (images.length) message.images = images;
  if (calls.length) {
    message.tool_calls = calls.map((c, i) => ({
      id: c.id || `call_${deterministicId(`${ctx.id}|${c.name}|${i}`).slice(0, 20)}`,
      type: 'function',
      function: { name: c.name, arguments: typeof c.args === 'string' ? c.args : stableStringify(c.args || {}) },
    }));
    if (!text) message.content = null;
  }
  const u = usageSum(chunks);
  const finish = mapFinishToOpenAI(finishReasonOf(chunks.find((c) => finishReasonOf(c)) || merged), calls.length > 0);
  return {
    id: ctx.id, object: 'chat.completion', created: ctx.created, model: modelOf(merged, ctx.model),
    choices: [{ index: 0, message, finish_reason: finish, ...(merged.candidates?.[0]?.logprobsResult ? { logprobs: merged.candidates[0].logprobsResult } : {}) }],
    usage: { prompt_tokens: u.prompt, completion_tokens: u.completion, total_tokens: u.total, ...(u.cached ? { prompt_tokens_details: { cached_tokens: u.cached } } : {}) },
  };
}

export class OpenAISSE {
  private toolIndex = 0;
  private hasTool = false;
  private started = false;
  private finished = false;
  private usage: UsageTotals = { prompt: 0, completion: 0, cached: 0, total: 0 };
  private finishReason?: string;
  private ctx: OaiCtx;
  constructor(ctx: OaiCtx) { this.ctx = ctx; }

  private line(delta: any, finish: string | null = null, usage?: any): string {
    const chunk: any = {
      id: this.ctx.id, object: 'chat.completion.chunk', created: this.ctx.created, model: this.ctx.model,
      choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
    };
    if (usage) chunk.usage = usage;
    return `data: ${stableStringify(chunk)}\n\n`;
  }

  start(): string { this.started = true; return this.line({ role: 'assistant', content: '' }); }

  onChunk(chunk: any): string[] {
    mergeUsage(this.usage, chunk);
    if (!this.finishReason) this.finishReason = finishReasonOf(chunk);
    const out: string[] = [];
    const parts = chunk?.candidates?.[0]?.content?.parts || [];
    const text = textOfParts(parts);
    const thought = thoughtOfParts(parts);
    const images = parts.filter((p: any) => p.inlineData || p.fileData).map(geminiPartToOpenAI);
    const calls = toolCallsFromChunk(chunk, this.toolIndex, this.ctx.id);
    if (calls.length) this.hasTool = true;
    this.toolIndex += calls.length;
    const delta: any = {};
    if (text) delta.content = text;
    if (thought) delta.reasoning_content = thought;
    if (images.length) delta.images = images;
    if (calls.length) delta.tool_calls = calls;
    if (Object.keys(delta).length) out.push(this.line(delta));
    return out;
  }

  finish(chunks: any[] = [], explicitReason?: string): string {
    if (this.finished) return '';
    this.finished = true;
    const u = chunks.length ? usageSum(chunks) : { ...this.usage, total: this.usage.total || this.usage.prompt + this.usage.completion };
    const usage = this.ctx.includeUsage
      ? { prompt_tokens: u.prompt, completion_tokens: u.completion, total_tokens: u.total, ...(u.cached ? { prompt_tokens_details: { cached_tokens: u.cached } } : {}) }
      : undefined;
    const rawReason = chunks.length ? finishReasonOf(chunks.find((c) => finishReasonOf(c)) || {}) : this.finishReason;
    const reason = explicitReason || mapFinishToOpenAI(rawReason, this.hasTool);
    return this.line({}, reason, usage) + 'data: [DONE]\n\n';
  }
}

/** OpenAI Responses API (/v1/responses) -> Gemini internal, reusing openaiToGemini. */
export function responsesToGemini(body: any, opts: { enableThinking?: boolean } = {}): { request: any; stream: boolean } {
  const messages: any[] = [];
  if (body?.instructions) messages.push({ role: 'system', content: body.instructions });
  const input = body?.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue;
      if (typeof item === 'string') { messages.push({ role: 'user', content: item }); continue; }
      if (item.type === 'function_call') {
        messages.push({ role: 'assistant', content: null, tool_calls: [{ id: item.call_id || item.id, type: 'function', function: { name: item.name, arguments: item.arguments ?? '{}' } }] });
      } else if (item.type === 'function_call_output') {
        messages.push({ role: 'tool', tool_call_id: item.call_id, content: typeof item.output === 'string' ? item.output : stableStringify(item.output ?? '') });
      } else if (item.role) {
        const content = Array.isArray(item.content)
          ? item.content.map((p: any) => p?.type === 'input_text' || p?.type === 'output_text' ? { type: 'text', text: p.text ?? '' }
            : p?.type === 'input_image' ? { type: 'image_url', image_url: { url: p.image_url } } : p)
          : item.content;
        messages.push({ role: item.role, content });
      }
    }
  }
  const tools = (body?.tools || []).filter((t: any) => t?.type === 'function').map((t: any) =>
    t.function ? t : { type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } },
  );
  const rf = body?.text?.format;
  const response_format = rf?.type === 'json_object' ? { type: 'json_object' }
    : rf?.type === 'json_schema' ? { type: 'json_schema', json_schema: { schema: rf.schema } } : undefined;
  return openaiToGemini({
    ...body,
    messages,
    ...(tools.length ? { tools } : {}),
    ...(body?.max_output_tokens !== undefined ? { max_tokens: body.max_output_tokens } : {}),
    ...(body?.reasoning?.effort !== undefined ? { reasoning_effort: body.reasoning.effort } : {}),
    ...(response_format ? { response_format } : {}),
  }, opts);
}

export function responsesNonStream(chunks: any[], ctx: OaiCtx): any {
  const merged = mergeChunks(chunks);
  const parts = merged.candidates?.[0]?.content?.parts || [];
  const text = textOfParts(parts);
  const thought = thoughtOfParts(parts);
  const calls = functionCallsOf(parts);
  const output: any[] = [];
  if (thought) output.push({ id: `rs_${ctx.id.slice(-16)}`, type: 'reasoning', summary: [{ type: 'summary_text', text: thought }] });
  if (text || !calls.length) {
    output.push({
      id: `msg_${ctx.id.slice(-16)}`, type: 'message', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    });
  }
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i];
    const callId = c.id || `call_${deterministicId(`${ctx.id}|${c.name}|${i}`).slice(0, 20)}`;
    output.push({
      id: `fc_${callId.slice(0, 20)}`, type: 'function_call', status: 'completed', call_id: callId,
      name: c.name, arguments: typeof c.args === 'string' ? c.args : stableStringify(c.args || {}),
    });
  }
  const u = usageSum(chunks);
  return {
    id: ctx.id, object: 'response', created_at: ctx.created, status: 'completed',
    model: modelOf(merged, ctx.model), output, output_text: text,
    usage: {
      input_tokens: u.prompt, output_tokens: u.completion, total_tokens: u.total,
      ...(u.cached ? { input_tokens_details: { cached_tokens: u.cached } } : {}),
    },
  };
}

export class ResponsesSSE {
  private finished = false;
  private ctx: OaiCtx;
  constructor(ctx: OaiCtx) { this.ctx = ctx; }

  private ev(type: string, data: any): string {
    return `event: ${type}\ndata: ${stableStringify({ type, ...data })}\n\n`;
  }

  start(): string {
    return this.ev('response.created', {
      response: { id: this.ctx.id, object: 'response', created_at: this.ctx.created, status: 'in_progress', model: this.ctx.model, output: [] },
    });
  }

  onChunk(chunk: any): string[] {
    const out: string[] = [];
    const parts = chunk?.candidates?.[0]?.content?.parts || [];
    const text = textOfParts(parts);
    if (text) out.push(this.ev('response.output_text.delta', { delta: text }));
    return out;
  }

  finish(chunks: any[]): string {
    if (this.finished) return '';
    this.finished = true;
    return this.ev('response.completed', { response: responsesNonStream(chunks, this.ctx) });
  }
}
