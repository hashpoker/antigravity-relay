import { mergeChunks, usageSum } from './core.ts';
import { stableStringify } from '../util.ts';

/** Gemini native frontend: request body is forwarded verbatim. Zero field mutation. */
export function geminiRequest(body: any): { request: any; stream: boolean } {
  const request = body && typeof body === 'object' ? body : {};
  return { request, stream: false };
}

export function geminiStreamChunk(chunk: any): string {
  return `data: ${stableStringify(chunk)}\n\n`;
}

export function geminiNonStream(chunks: any[]): any {
  const merged = mergeChunks(chunks);
  if (!merged.usageMetadata && chunks.length) {
    const u = usageSum(chunks);
    merged.usageMetadata = {
      promptTokenCount: u.prompt,
      candidatesTokenCount: u.completion,
      totalTokenCount: u.total,
      ...(u.cached ? { cachedContentTokenCount: u.cached } : {}),
    };
  }
  return merged;
}

/** countTokens has no guaranteed Cloud Code counterpart; provide a deterministic local estimate. */
export function countTokens(body: any): any {
  const text = stableStringify(body?.contents ?? body?.request?.contents ?? body ?? {});
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const words = (text.replace(/[\u4e00-\u9fff]/g, ' ').match(/\S+/g) || []).length;
  const total = Math.ceil(cjk * 0.7 + words * 1.3) + 1;
  return { totalTokens: total, promptTokens: total, cachedContentTokenCount: 0 };
}
