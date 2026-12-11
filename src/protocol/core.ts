/** Shared helpers for the three frontends. The internal representation is a Gemini
 *  GenerateContentRequest, but no field is ever dropped: unmapped client fields are
 *  carried in a sidecar on the request so the payload remains fully transparent. */
import { now } from '../util.ts';

const GEMINI_PASSTHROUGH_KEYS = ['safetySettings', 'cachedContent', 'labels'];

export function copyGeminiFields(source: any, request: any): any {
  if (!source || typeof source !== 'object') return request;
  for (const k of GEMINI_PASSTHROUGH_KEYS) {
    if (source[k] !== undefined && request[k] === undefined) request[k] = source[k];
  }
  return request;
}

/** Merge consecutive same-role turns and drop redundant empty text parts. */
export function mergeConsecutiveContents(contents: any[]): any[] {
  const out: any[] = [];
  for (const item of contents) {
    if (!item || !Array.isArray(item.parts) || !item.parts.length) continue;
    const cleaned = item.parts.filter((p: any) => !(Object.keys(p || {}).length === 1 && p.text === ''));
    const parts = cleaned.length ? cleaned : item.parts;
    const prev = out[out.length - 1];
    if (prev && prev.role === item.role) prev.parts.push(...parts);
    else out.push({ role: item.role, parts: [...parts] });
  }
  return out;
}

/** Remote media cache: the same URL was re-downloaded on every request.
 *  Byte-budgeted (64 MiB) FIFO eviction; entries expire after 10 minutes.
 *  Cached parts are treated as immutable downstream. */
const MEDIA_CACHE_TTL_MS = 10 * 60 * 1000;
const MEDIA_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const mediaCache = new Map<string, { at: number; bytes: number; part: any }>();
let mediaCacheBytes = 0;

function mediaCacheGet(uri: string): any | undefined {
  const e = mediaCache.get(uri);
  if (!e) return undefined;
  if (now() - e.at > MEDIA_CACHE_TTL_MS) {
    mediaCache.delete(uri);
    mediaCacheBytes -= e.bytes;
    return undefined;
  }
  return e.part;
}

function mediaCachePut(uri: string, part: any, bytes: number): void {
  const prev = mediaCache.get(uri);
  if (prev) mediaCacheBytes -= prev.bytes;
  mediaCache.set(uri, { at: now(), bytes, part });
  mediaCacheBytes += bytes;
  while (mediaCacheBytes > MEDIA_CACHE_MAX_BYTES && mediaCache.size > 1) {
    const oldest = mediaCache.keys().next().value!;
    mediaCacheBytes -= mediaCache.get(oldest)!.bytes;
    mediaCache.delete(oldest);
  }
}

/** Convert remote http(s) fileData parts into inlineData base64 (v1internal rejects external URLs).
 *  Unique URLs in one request are fetched in parallel; results are cached by URL. */
export async function resolveRemoteMedia(request: any): Promise<void> {
  const contents = request?.contents;
  if (!Array.isArray(contents)) return;
  const byUri = new Map<string, Array<{ parts: any[]; i: number }>>();
  for (const c of contents) {
    if (!Array.isArray(c?.parts)) continue;
    for (let i = 0; i < c.parts.length; i++) {
      const uri = c.parts[i]?.fileData?.fileUri;
      if (typeof uri !== 'string' || !/^https?:\/\//i.test(uri)) continue;
      const list = byUri.get(uri) ?? [];
      list.push({ parts: c.parts, i });
      byUri.set(uri, list);
    }
  }
  await Promise.all([...byUri.entries()].map(async ([uri, locs]) => {
    const cached = mediaCacheGet(uri);
    if (cached) {
      for (const { parts, i } of locs) parts[i] = cached;
      return;
    }
    try {
      const res = await fetch(uri, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 10 * 1024 * 1024) return;
      const ct = (res.headers.get('content-type') || locs[0].parts[locs[0].i].fileData.mimeType || 'image/png').split(';')[0].trim();
      const part = { inlineData: { mimeType: ct, data: buf.toString('base64') } };
      mediaCachePut(uri, part, part.inlineData.data.length * 2);
      for (const { parts, i } of locs) parts[i] = part;
    } catch { /* keep original part if unreachable */ }
  }));
}

export function textOfParts(parts: any[] | undefined): string {
  if (!Array.isArray(parts)) return '';
  return parts.map((p) => (p && !p.thought && typeof p.text === 'string' ? p.text : '')).join('');
}

export function thoughtOfParts(parts: any[] | undefined): string {
  if (!Array.isArray(parts)) return '';
  return parts.filter((p) => p?.thought).map((p) => p?.text || '').join('');
}

export function functionCallsOf(parts: any[] | undefined): any[] {
  if (!Array.isArray(parts)) return [];
  return parts.filter((p) => p?.functionCall).map((p) => p.functionCall);
}

export type UsageTotals = { prompt: number; completion: number; cached: number; total: number };

export function mergeUsage(acc: UsageTotals, chunk: any): void {
  const u = chunk?.usageMetadata || chunk?.usage;
  if (!u) return;
  acc.prompt = Math.max(acc.prompt, Number(u.promptTokenCount || u.inputTokens || 0));
  acc.completion = Math.max(acc.completion, Number(u.candidatesTokenCount || u.outputTokens || 0));
  acc.cached = Math.max(acc.cached, Number(u.cachedContentTokenCount || u.cacheReadInputTokens || 0));
  acc.total = Math.max(acc.total, Number(u.totalTokenCount || 0));
}

export function usageSum(chunks: any[]): UsageTotals {
  const acc: UsageTotals = { prompt: 0, completion: 0, cached: 0, total: 0 };
  for (const c of chunks) mergeUsage(acc, c);
  acc.total = acc.total || acc.prompt + acc.completion;
  return acc;
}

export function finishReasonOf(chunk: any): string | undefined {
  return chunk?.candidates?.[0]?.finishReason || chunk?.finishReason;
}

export function modelOf(chunk: any, fallback: string): string {
  return chunk?.modelVersion || chunk?.model || fallback;
}

/** Merge a list of streaming chunks into one GenerateContentResponse-shaped object. */
export function mergeChunks(chunks: any[]): any {
  if (!chunks.length) return { candidates: [] };
  const merged: any = { ...chunks[chunks.length - 1], candidates: [] };
  const parts: any[] = [];
  let finishReason: string | undefined;
  let safetyRatings: any;
  let groundingMetadata: any;
  let logprobsResult: any;
  for (const c of chunks) {
    for (const cand of c?.candidates || []) {
      for (const p of cand?.content?.parts || []) parts.push(p);
      if (cand?.finishReason) finishReason = cand.finishReason;
      if (cand?.safetyRatings) safetyRatings = cand.safetyRatings;
      if (cand?.groundingMetadata) groundingMetadata = cand.groundingMetadata;
      if (cand?.logprobsResult) logprobsResult = cand.logprobsResult;
    }
    if (c?.usageMetadata) merged.usageMetadata = c.usageMetadata;
    if (c?.promptFeedback) merged.promptFeedback = c.promptFeedback;
    if (c?.modelVersion) merged.modelVersion = c.modelVersion;
  }
  const finalCand: any = { content: { role: 'model', parts }, index: 0 };
  if (finishReason) finalCand.finishReason = finishReason;
  if (safetyRatings) finalCand.safetyRatings = safetyRatings;
  if (groundingMetadata) finalCand.groundingMetadata = groundingMetadata;
  if (logprobsResult) finalCand.logprobsResult = logprobsResult;
  merged.candidates = [finalCand];
  return merged;
}

export function mapFinishToOpenAI(reason: string | undefined, hasTool = false): string {
  switch ((reason || '').toUpperCase()) {
    case 'MAX_TOKENS': case 'LENGTH': return 'length';
    case 'SAFETY': case 'RECITATION': case 'BLOCKLIST': case 'PROHIBITED_CONTENT': return 'content_filter';
    case 'FUNCTION_CALL': case 'TOOL_CALL': return 'tool_calls';
    case 'STOP': default: return hasTool ? 'tool_calls' : 'stop';
  }
}

export function mapFinishToClaude(reason: string | undefined, hasTool: boolean): string {
  if (hasTool) return 'tool_use';
  switch ((reason || '').toUpperCase()) {
    case 'MAX_TOKENS': case 'LENGTH': return 'max_tokens';
    case 'SAFETY': case 'RECITATION': return 'refusal';
    default: return 'end_turn';
  }
}

/** OpenAI/Claude image blocks -> Gemini inlineData/fileData, preserving media type and extra keys. */
export function mediaToGeminiPart(block: any): any {
  if (!block || typeof block !== 'object') return { text: String(block ?? '') };
  if (block.type === 'text') return { text: String(block.text ?? '') };
  if (block.type === 'image_url') {
    const url = block.image_url?.url ?? block.image_url;
    if (typeof url === 'string' && url.startsWith('data:')) {
      const m = url.match(/^data:([^;]+);base64,(.*)$/s);
      if (m) return { inlineData: { mimeType: m[1], data: m[2] } };
    }
    return { fileData: { mimeType: block.image_url?.mime_type || 'image/png', fileUri: String(url) } };
  }
  if (block.type === 'image' || block.inlineData || block.inline_data) {
    const src = block.source || block;
    const data = src.data ?? block.inlineData?.data ?? block.inline_data?.data;
    const mime = src.media_type ?? src.mime_type ?? block.inlineData?.mimeType ?? 'image/png';
    if (data) return { inlineData: { mimeType: mime, data } };
    if (src.url || src.file_uri) return { fileData: { mimeType: mime, fileUri: src.url || src.file_uri } };
  }
  if (block.type === 'document' || block.type === 'file') {
    const src = block.source || block;
    if (src.data) return { inlineData: { mimeType: src.media_type || 'application/pdf', data: src.data } };
  }
  return { text: JSON.stringify(block) };
}

export function geminiPartToOpenAI(part: any): any {
  if (part?.inlineData) return { type: 'image_url', image_url: { url: `data:${part.inlineData.mimeType || 'image/png'};base64,${part.inlineData.data}` } };
  if (part?.fileData) return { type: 'image_url', image_url: { url: part.fileData.fileUri, mime_type: part.fileData.mimeType } };
  return { type: 'text', text: part?.text || '' };
}
