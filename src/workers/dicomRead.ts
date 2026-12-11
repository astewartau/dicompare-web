/**
 * Reading one DICOM file's header with dicompare's WASM reader (the WASM
 * module must be initialized first). Used by the parse workers and the embed
 * worker (public/embed, built from src/embed).
 *
 * Only the start of a file is read (Blob.slice, growing until the whole
 * header is in). The result is the record `[status, payload]` as JSON text:
 * 0 = the file's row, 1 = not readable (skipped, as dicompare skips it).
 */

import { loadOne, firstReadSize, nextReadSize } from '../wasm/dicompare/dicompare';

export interface ParseFile {
  name: string;
  file?: Blob;
  bytes?: Uint8Array;
}

/** A file that cannot be read: skipped (status 1), as dicompare skips it. */
export function unreadable(reason: string): string {
  return JSON.stringify([1, `could not read file: ${reason}`]);
}

/**
 * Status 2 (the reader handing the file to Python) no longer exists: the Rust
 * reader reads every file or gives a reason. An older WASM build could still
 * return it; such files are skipped.
 */
function noFallback(result: string): string {
  if (!result.startsWith('[2,')) return result;
  let reason = 'not readable';
  try { reason = String(JSON.parse(result)[1]); } catch { /* keep the default */ }
  return unreadable(reason);
}

export async function parseOne(f: ParseFile): Promise<string> {
  if (f.bytes) {
    return noFallback(loadOne(f.name, f.bytes, f.bytes.length));
  }
  const blob = f.file!;
  const size = blob.size;
  let have = firstReadSize(size);
  let head = new Uint8Array(await blob.slice(0, have).arrayBuffer());
  for (;;) {
    const result = loadOne(f.name, head, size);
    if (result.startsWith('[3,')) {
      const need = Number(result.slice(3, -1));
      const next = nextReadSize(head.length, need, size);
      if (next <= head.length) {
        // Cannot grow: the file is shorter than the header claims.
        return unreadable('truncated header');
      }
      have = next;
      head = new Uint8Array(await blob.slice(0, have).arrayBuffer());
      continue;
    }
    return noFallback(result);
  }
}

/** Parse files in order; a file that throws while being read is skipped. */
export async function parseAll(files: ParseFile[], onEach?: (done: number) => void): Promise<string[]> {
  const results: string[] = [];
  for (let i = 0; i < files.length; i++) {
    let result: string;
    try {
      result = await parseOne(files[i]);
    } catch (err) {
      // Unreadable file (e.g. removed while reading): dicompare skips such files too.
      result = unreadable(err instanceof Error ? err.message : String(err));
    }
    results.push(result);
    onEach?.(i + 1);
  }
  return results;
}

/** The records JSON `[[name, status, payload], ...]` from parse results. */
export function recordsJson(files: ParseFile[], results: string[]): string {
  const parts: string[] = new Array(files.length);
  for (let i = 0; i < files.length; i++) {
    parts[i] = `[${JSON.stringify(files[i].name)},${results[i].slice(1)}`;
  }
  return `[${parts.join(',')}]`;
}

/** `pd.Timestamp.now().isoformat()`: local time, microseconds unless zero. */
export function pythonTimestamp(d: Date = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const base = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const ms = d.getMilliseconds();
  return ms ? `${base}.${p(ms * 1000, 6)}` : base;
}
