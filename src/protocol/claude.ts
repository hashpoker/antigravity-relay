import {
  copyGeminiFields, mergeConsecutiveContents, mediaToGeminiPart, textOfParts, thoughtOfParts,
  mergeUsage, usageSum, finishReasonOf, mergeChunks, mapFinishToClaude, geminiPartToOpenAI, type UsageTotals,
} from './core.ts';
import { sha256Hex, stableStringify } from '../util.ts';

/** Claude Code replays thinking signatures on subsequent tool_use turns.
 *  Keep them so a signature-less tool_use in history can still be forwarded intact. */
class SignatureCache {
  private map = new Map<string, { sig: string; at: number }>();
  private cap = 4096;
  put(key: string, sig: string): void {
    if (!sig) return;
    this.map.set(key, { sig, at: Date.now() });
    if (this.map.size > this.cap) {
      const oldest = [...this.map.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.map.delete(oldest[0]);
    }
  }
  get(key: string): string | undefined { return this.map.get(key)?.sig; }
  get size(): number { return this.map.size; }
}
export const signatureCache = new SignatureCache();

function toolKey(name: string, args: any): string {
  return sha256Hex(`${name}|${stableStringify(args ?? {})}`).slice(0, 32);
}

function systemToParts(system: any): any[] {
  if (!system) return [];
  if (typeof system === 'string') return [{ text: system }];
  if (Array.isArray(system)) return system.map((b: any) => {
    if (b?.type === 'text') return { text: b.text ?? '' };
    return mediaToGeminiPart(b);
  });
  return [mediaToGeminiPart(system)];
}

export function claudeToGemini(body: any, opts: { enableThinking?: boolean } = {}): { request: any; stream: boolean } {
  const contents: any[] = [];
  const toolNames = new Map<string, string>();

  for (const msg of body?.messages || []) {
    const blocks: any[] = Array.isArray(msg?.content) ? msg.content : [{ type: 'text', text: msg?.content ?? '' }];
    const parts: any[] = [];
    let pendingSignature: string | undefined;
    for (const b of blocks) {
      switch (b?.type) {
        case 'text': parts.push({ text: String(b.text ?? '') }); break;
        case 'thinking':
          parts.push({ text: String(b.thinking ?? ''), thought: true, ...(b.signature ? { thoughtSignature: b.signature } : {}) });
          if (b.signature) pendingSignature = b.signature;
          break;
        case 'redacted_thinking': parts.push({ text: String(b.data ?? ''), thought: true }); break;
        case 'image': case 'document': case 'file': parts.push(mediaToGeminiPart(b)); break;
        case 'tool_use': {
          const name = String(b.name || 'unknown');
          if (b.id) toolNames.set(String(b.id), name);
          const args = b.input ?? {};
          const sig = b.signature || b.thought_signature || pendingSignature || signatureCache.get(toolKey(name, args));
          const fc: any = { name, args };
          if (b.id) fc.id = String(b.id);
          parts.push({ functionCall: fc, ...(sig ? { thoughtSignature: sig } : {}) });
          if (sig) signatureCache.put(toolKey(name, args), sig);
          break;
        }
        case 'tool_result': {
          const id = String(b.tool_use_id || '');
          const name = toolNames.get(id) || id || 'tool';
          const extraMedia: any[] = [];
          const content = typeof b.content === 'string' ? b.content
            : Array.isArray(b.content) ? b.content.map((x: any) => {
              if (typeof x === 'string') return x;
              if (x?.type === 'image' || x?.type === 'document') { extraMedia.push(mediaToGeminiPart(x)); return '[attachment]'; }
              if (typeof x?.text === 'string') return x.text;
              return stableStringify(x);
            }).join('\n') : b.content;
          const fr: any = { name, response: { content, ...(b.is_error ? { is_error: true } : {}) } };
          if (id) fr.id = id;
          parts.push({ functionResponse: fr }, ...extraMedia);
          break;
        }
        default: parts.push(mediaToGeminiPart(b));
      }
    }
    contents.push({ role: msg?.role === 'assistant' ? 'model' : 'user', parts });
  }

  const request: any = { contents: mergeConsecutiveContents(contents) };
  const sys = systemToParts(body?.system);
  if (sys.length) request.systemInstruction = { role: 'system', parts: sys };

  const toolDecls = (body?.tools || []).filter((t: any) => t?.name).map((t: any) => {
    const decl: any = { name: t.name };
    if (t.description !== undefined) decl.description = t.description;
    if (t.input_schema !== undefined) decl.parametersJsonSchema = t.input_schema;
    else if (t.inputSchema !== undefined) decl.parametersJsonSchema = t.inputSchema;
    return decl;
  });
  if (toolDecls.length) request.tools = [{ functionDeclarations: toolDecls }];

  const tc = body?.tool_choice;
  if (tc) {
    const modes: any = { auto: 'AUTO', any: 'ANY', tool: 'ANY', none: 'NONE' };
    const cfg: any = { mode: modes[tc.type] || 'AUTO' };
    if (tc.name) cfg.allowedFunctionNames = [tc.name];
    request.toolConfig = { functionCallingConfig: cfg };
  }

  const gen: any = {};
  if (body.max_tokens !== undefined) gen.maxOutputTokens = body.max_tokens;
  if (body.temperature !== undefined) gen.temperature = body.temperature;
  if (body.top_p !== undefined) gen.topP = body.top_p;
  if (body.top_k !== undefined) gen.topK = body.top_k;
  if (body.stop_sequences !== undefined) gen.stopSequences = body.stop_sequences;
  if (body.thinking) {
    const t = body.thinking;
    gen.thinkingConfig = {
      includeThoughts: t.type !== 'disabled',
      ...(t.budget_tokens !== undefined ? { thinkingBudget: t.budget_tokens } : {}),
    };
  } else if (opts.enableThinking) {
    gen.thinkingConfig = { includeThoughts: true };
  }
  if (gen.thinkingConfig?.includeThoughts) {
    // Claude extended thinking rejects non-1 temperature, top_k, and top_p < 0.95
    delete gen.temperature;
    delete gen.topK;
    if (gen.topP !== undefined && gen.topP < 0.95) delete gen.topP;
    if (gen.thinkingConfig.thinkingBudget && gen.maxOutputTokens !== undefined && gen.maxOutputTokens <= gen.thinkingConfig.thinkingBudget) {
      gen.maxOutputTokens = gen.thinkingConfig.thinkingBudget + 1024;
    }
  }
  if (body.output_config?.format?.type === 'json_schema' && body.output_config.format.schema) {
    gen.responseMimeType = 'application/json';
    gen.responseJsonSchema = body.output_config.format.schema;
  }
  if (Object.keys(gen).length) request.generationConfig = gen;

  copyGeminiFields(body, request);
  return { request, stream: body?.stream === true };
}

type ClaudeCtx = { model: string; id: string; stopSequences?: string[] };

function formatClaudeUsage(u: UsageTotals): any {
  return {
    input_tokens: u.prompt,
    output_tokens: u.completion,
    ...(u.cached ? { cache_read_input_tokens: u.cached, cache_creation_input_tokens: 0 } : {}),
  };
}

function claudeUsage(chunks: any[]): any {
  return formatClaudeUsage(usageSum(chunks));
}

export function claudeNonStream(chunks: any[], ctx: ClaudeCtx): any {
  const merged = mergeChunks(chunks);
  const parts = merged.candidates?.[0]?.content?.parts || [];
  const content: any[] = [];
  const text = textOfParts(parts);
  const thought = thoughtOfParts(parts);
  if (thought) content.push({ type: 'thinking', thinking: thought, signature: parts.find((p: any) => p.thoughtSignature)?.thoughtSignature || '' });
  if (text) content.push({ type: 'text', text });
  for (const p of parts) {
    if (p.functionCall) {
      const c = p.functionCall;
      const sig = p.thoughtSignature || parts.find((x: any) => x.thought && x.thoughtSignature)?.thoughtSignature;
      content.push({ type: 'tool_use', id: c.id || `toolu_${toolKey(c.name, c.args).slice(0, 20)}`, name: c.name, input: c.args || {} });
      if (sig) signatureCache.put(toolKey(c.name, c.args), sig);
    }
    if (p.inlineData || p.fileData) content.push({ type: 'image', source: geminiPartToOpenAI(p).image_url });
  }
  const finish = mapFinishToClaude(finishReasonOf(chunks.find((c) => finishReasonOf(c)) || merged), content.some((c) => c.type === 'tool_use'));
  return {
    id: ctx.id, type: 'message', role: 'assistant', model: ctx.model, content,
    stop_reason: finish, stop_sequence: null, usage: claudeUsage(chunks),
  };
}

/** Anthropic Messages SSE state machine. */
export class ClaudeSSE {
  private index = 0;
  private openBlock: 'text' | 'thinking' | null = null;
  private started = false;
  private finished = false;
  private hasTool = false;
  private lastThoughtSig = '';
  private usage: UsageTotals = { prompt: 0, completion: 0, cached: 0, total: 0 };
  private finishReason?: string;
  private ctx: ClaudeCtx;
  constructor(ctx: ClaudeCtx) { this.ctx = ctx; }

  private ev(type: string, data: any): string {
    return `event: ${type}\ndata: ${stableStringify({ type, ...data })}\n\n`;
  }

  start(): string {
    this.started = true;
    return this.ev('message_start', {
      message: {
        id: this.ctx.id, type: 'message', role: 'assistant', model: this.ctx.model,
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 1 },
      },
    });
  }

  private close(): string {
    if (!this.openBlock) return '';
    const idx = this.index++;
    this.openBlock = null;
    return this.ev('content_block_stop', { index: idx });
  }

  private openText(): string {
    if (this.openBlock === 'text') return '';
    const prev = this.close();
    this.openBlock = 'text';
    return prev + this.ev('content_block_start', { index: this.index, content_block: { type: 'text', text: '' } });
  }

  private openThinking(): string {
    if (this.openBlock === 'thinking') return '';
    const prev = this.close();
    this.openBlock = 'thinking';
    return prev + this.ev('content_block_start', { index: this.index, content_block: { type: 'thinking', thinking: '', signature: '' } });
  }

  onChunk(chunk: any): string[] {
    mergeUsage(this.usage, chunk);
    if (!this.finishReason) this.finishReason = finishReasonOf(chunk);
    const parts = chunk?.candidates?.[0]?.content?.parts || [];
    const out: string[] = [];
    for (const p of parts) {
      if (p?.thought && typeof p.text === 'string') {
        out.push(this.openThinking());
        if (p.text) out.push(this.ev('content_block_delta', { index: this.index, delta: { type: 'thinking_delta', thinking: p.text } }));
        if (p.thoughtSignature) {
          this.lastThoughtSig = p.thoughtSignature;
          out.push(this.ev('content_block_delta', { index: this.index, delta: { type: 'signature_delta', signature: p.thoughtSignature } }));
        }
      } else if (typeof p?.text === 'string' && p.text) {
        out.push(this.openText());
        out.push(this.ev('content_block_delta', { index: this.index, delta: { type: 'text_delta', text: p.text } }));
      } else if (p?.functionCall) {
        const c = p.functionCall;
        this.hasTool = true;
        const prev = this.close();
        const idx = this.index++;
        const id = c.id || `toolu_${toolKey(c.name, c.args).slice(0, 20)}`;
        out.push(prev);
        out.push(this.ev('content_block_start', { index: idx, content_block: { type: 'tool_use', id, name: c.name, input: {} } }));
        const json = typeof c.args === 'string' ? c.args : stableStringify(c.args || {});
        if (json && json !== '{}') out.push(this.ev('content_block_delta', { index: idx, delta: { type: 'input_json_delta', partial_json: json } }));
        out.push(this.ev('content_block_stop', { index: idx }));
        const sig = p.thoughtSignature || this.lastThoughtSig;
        if (sig) signatureCache.put(toolKey(c.name, c.args), sig);
      } else if (p?.inlineData || p?.fileData) {
        const img = geminiPartToOpenAI(p).image_url;
        const prev = this.close();
        const idx = this.index++;
        out.push(prev);
        out.push(this.ev('content_block_start', { index: idx, content_block: { type: 'image', source: img } }));
        out.push(this.ev('content_block_stop', { index: idx }));
      }
    }
    return out.filter(Boolean);
  }

  finish(chunks: any[] = [], explicitReason?: string): string {
    if (this.finished) return '';
    this.finished = true;
    const u = chunks.length ? claudeUsage(chunks) : formatClaudeUsage(this.usage);
    const rawReason = chunks.length ? finishReasonOf(chunks.find((c) => finishReasonOf(c)) || {}) : this.finishReason;
    const reason = explicitReason || mapFinishToClaude(rawReason, this.hasTool);
    return this.close()
      + this.ev('message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: u })
      + this.ev('message_stop', {});
  }
}
