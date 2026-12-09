/**
 * Minimal protobuf wire-format decoder. No .proto files, no codegen, no deps.
 * Used to unpack Antigravity's local conversation blobs (SQLite steps + .pb files).
 * Wire types: 0 varint, 1 fixed64, 2 length-delimited, 3/4 groups, 5 fixed32.
 */

export type ProtoValue =
  | { kind: 'varint'; field: number; value: bigint }
  | { kind: 'fixed64'; field: number; bytes: Uint8Array }
  | { kind: 'fixed32'; field: number; bytes: Uint8Array }
  | { kind: 'bytes'; field: number; bytes: Uint8Array; text?: string; nested?: ProtoValue[] }
  | { kind: 'groupStart' | 'groupEnd'; field: number };

export class ProtoError extends Error {}

function readVarint(buf: Uint8Array, pos: number): [bigint, number] {
  let value = 0n;
  let shift = 0n;
  let i = pos;
  while (i < buf.length) {
    const b = buf[i++];
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [value, i];
    shift += 7n;
    if (shift > 70n) throw new ProtoError('varint overflow');
  }
  throw new ProtoError('truncated varint');
}

function looksLikeText(bytes: Uint8Array): string | undefined {
  if (!bytes.length) return '';
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return undefined; }
  let printable = 0;
  for (const ch of text) {
    if (ch === '\n' || ch === '\r' || ch === '\t' || !/[\u0000-\u001f\u007f]/.test(ch)) printable++;
  }
  if (printable / text.length < 0.9) return undefined;
  return text;
}

/** Decode one message. length-delimited values are probed as UTF-8 text then as nested messages. */
export function decodeProto(buf: Uint8Array, depth = 0, maxDepth = 8): ProtoValue[] {
  const out: ProtoValue[] = [];
  let i = 0;
  while (i < buf.length) {
    let key: bigint;
    try { [key, i] = readVarint(buf, i); } catch { break; }
    const wire = Number(key & 7n);
    const field = Number(key >> 3n);
    if (field === 0) break;
    try {
      if (wire === 0) {
        const [v, next] = readVarint(buf, i);
        i = next;
        out.push({ kind: 'varint', field, value: v });
      } else if (wire === 1) {
        out.push({ kind: 'fixed64', field, bytes: buf.slice(i, i + 8) });
        i += 8;
      } else if (wire === 5) {
        out.push({ kind: 'fixed32', field, bytes: buf.slice(i, i + 4) });
        i += 4;
      } else if (wire === 2) {
        const [lenBig, at] = readVarint(buf, i);
        const len = Number(lenBig);
        i = at;
        if (len < 0 || i + len > buf.length) break;
        const bytes = buf.slice(i, i + len);
        i += len;
        const item: ProtoValue = { kind: 'bytes', field, bytes };
        const text = looksLikeText(bytes);
        if (text !== undefined && text.length >= 1) item.text = text;
        else if (depth < maxDepth && len >= 2) {
          const nested = decodeProto(bytes, depth + 1, maxDepth);
          if (nested.length && nested.every((n) => n.field > 0 && n.field < 100000)) item.nested = nested;
        }
        out.push(item);
      } else if (wire === 3) {
        out.push({ kind: 'groupStart', field });
      } else if (wire === 4) {
        out.push({ kind: 'groupEnd', field });
      } else {
        break;
      }
    } catch {
      break;
    }
    if (i > buf.length) break;
  }
  return out;
}

export type TextHit = { path: string; field: number; text: string };

/** Collect every decodable string with its dotted field path. */
export function collectText(fields: ProtoValue[], prefix = ''): TextHit[] {
  const hits: TextHit[] = [];
  for (const f of fields) {
    const path = prefix + f.field;
    if (f.kind === 'bytes') {
      if (f.text !== undefined) hits.push({ path, field: f.field, text: f.text });
      if (f.nested) hits.push(...collectText(f.nested, path + '.'));
    }
  }
  return hits;
}

/** Human-readable tree, capped to avoid dumping megabytes of conversation blobs. */
export function describe(fields: ProtoValue[], maxLines = 200): string[] {
  const lines: string[] = [];
  const walk = (items: ProtoValue[], indent: string) => {
    for (const f of items) {
      if (lines.length >= maxLines) return;
      if (f.kind === 'varint') lines.push(`${indent}f${f.field} = ${f.value}`);
      else if (f.kind === 'bytes') {
        if (f.text !== undefined) lines.push(`${indent}f${f.field} s(${f.bytes.length}) = ${JSON.stringify(f.text.slice(0, 200))}`);
        else if (f.nested) { lines.push(`${indent}f${f.field} {`); walk(f.nested, indent + '  '); lines.push(`${indent}}`); }
        else lines.push(`${indent}f${f.field} b(${f.bytes.length}) = ${Buffer.from(f.bytes.slice(0, 16)).toString('hex')}`);
      } else lines.push(`${indent}f${f.field} ${f.kind}`);
    }
  };
  walk(fields, '');
  return lines;
}
