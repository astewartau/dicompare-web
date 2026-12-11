/**
 * DICOM header parse worker.
 *
 * Reads only the start of each file (File.slice, growing until the whole
 * header is in) and parses it with dicompare's Rust reader compiled to WASM.
 * The rows it returns are exactly what dicompare's Python loader builds for
 * the file. Files it cannot read are skipped, as dicompare skips them.
 *
 * It also builds the acquisition table from all files' rows ('analyze'), with
 * the same Rust code, so acquisitions show without Python, and validates
 * acquisitions against schemas ('session', 'validate', 'finish'): the first
 * worker keeps each loaded session's images (every field) for that. Python
 * (Pyodide) only runs the schema's rules, which 'validate' returns as jobs.
 * 'core' answers field lookups and gradient files ('fieldInfo',
 * 'searchFields', 'categorizeFields', 'loadGradientFile',
 * 'attachGradientFiles') with the same Rust code dicompare's Python uses, and
 * 'generate' writes test DICOMs (a zip) from a schema's test data.
 */

/// <reference lib="webworker" />

import init, {
  analyzeRecords, Session, validateRows, finishResults,
  fieldInfo, searchFields, categorizeFields, loadGradientFile, attachGradientFiles,
} from '../wasm/dicompare/dicompare';
import * as wasm from '../wasm/dicompare/dicompare';
import { parseAll, type ParseFile } from './dicomRead';

export type { ParseFile };

/** The test-DICOM generator (zip bytes); throws on bad input. */
function generateTestDicoms(testDataJson: string, fieldsJson: string, acquisitionInfoJson: string): Uint8Array {
  const fn = (wasm as unknown as Record<string, unknown>).generateTestDicoms;
  if (typeof fn !== 'function') {
    throw new Error('This build of dicompare-web has no test-DICOM generator (rebuild src/wasm/dicompare)');
  }
  return (fn as (a: string, b: string, c: string) => Uint8Array)(testDataJson, fieldsJson, acquisitionInfoJson);
}

export type ParseRequest =
  | { type: 'parse'; id: number; files: ParseFile[] }
  | { type: 'analyze'; id: number; recordsJson: string; timestamp: string }
  | { type: 'session'; id: number; key: string; recordsJson: string }
  | { type: 'dropSession'; id: number; key: string }
  | { type: 'validate'; id: number; key: string | null; acquisitionJson: string; schemaJson: string; index: number | null }
  | { type: 'finish'; id: number; resultsJson: string; outcomesJson: string }
  | { type: 'core'; id: number; fn: CoreFunction; args: string[] }
  | { type: 'generate'; id: number; testDataJson: string; fieldsJson: string; acquisitionInfoJson: string }
  | { type: 'init' };

/** Field lookups and gradient files in the Rust core; arguments are JSON text. */
export type CoreFunction = 'fieldInfo' | 'searchFields' | 'categorizeFields' | 'loadGradientFile' | 'attachGradientFiles';

function callCore(fn: CoreFunction, args: string[]): string {
  const json = args.map((a) => JSON.parse(a));
  switch (fn) {
    case 'fieldInfo':
      return fieldInfo(String(json[0]));
    case 'searchFields':
      return searchFields(String(json[0]), Number(json[1]));
    case 'categorizeFields':
      return categorizeFields(args[0], args[1]);
    case 'loadGradientFile':
      return loadGradientFile(args[0], json[1] === null || json[1] === undefined ? undefined : Number(json[1]));
    case 'attachGradientFiles':
      return attachGradientFiles(args[0], args[1]);
  }
}

export type ParseResponse =
  | { type: 'ready' }
  | { type: 'analyzed'; id: number; status: number; text: string }
  | { type: 'done'; id: number; text: string }
  | { type: 'result'; id: number; results: string[] }
  | { type: 'bytes'; id: number; buffer: ArrayBuffer }
  | { type: 'error'; id?: number; message: string };

let ready: Promise<unknown> | null = null;

/** Loaded sessions (images with every field), by key, for validation. */
const sessions = new Map<string, Session>();

function ensureInit(): Promise<unknown> {
  if (!ready) ready = init();
  return ready;
}

self.onmessage = async (event: MessageEvent<ParseRequest>) => {
  const msg = event.data;
  try {
    await ensureInit();
    if (msg.type === 'init') {
      (self as unknown as Worker).postMessage({ type: 'ready' } satisfies ParseResponse);
      return;
    }
    if (msg.type === 'analyze') {
      const result = analyzeRecords(msg.recordsJson, msg.timestamp);
      const out = { type: 'analyzed', id: msg.id, status: result.status, text: result.text } satisfies ParseResponse;
      result.free();
      (self as unknown as Worker).postMessage(out);
      return;
    }
    if (msg.type === 'session') {
      sessions.get(msg.key)?.free();
      sessions.set(msg.key, new Session(msg.recordsJson));
      (self as unknown as Worker).postMessage({ type: 'done', id: msg.id, text: '' } satisfies ParseResponse);
      return;
    }
    if (msg.type === 'dropSession') {
      sessions.get(msg.key)?.free();
      sessions.delete(msg.key);
      (self as unknown as Worker).postMessage({ type: 'done', id: msg.id, text: '' } satisfies ParseResponse);
      return;
    }
    if (msg.type === 'validate') {
      const session = msg.key ? sessions.get(msg.key) : undefined;
      const index = msg.index ?? undefined;
      const text = session
        ? session.validate(msg.acquisitionJson, msg.schemaJson, index)
        : validateRows(msg.acquisitionJson, msg.schemaJson, index);
      (self as unknown as Worker).postMessage({ type: 'done', id: msg.id, text } satisfies ParseResponse);
      return;
    }
    if (msg.type === 'core') {
      const text = callCore(msg.fn, msg.args);
      (self as unknown as Worker).postMessage({ type: 'done', id: msg.id, text } satisfies ParseResponse);
      return;
    }
    if (msg.type === 'generate') {
      const bytes = generateTestDicoms(msg.testDataJson, msg.fieldsJson, msg.acquisitionInfoJson);
      const buffer = bytes.slice().buffer as ArrayBuffer;
      (self as unknown as Worker).postMessage({ type: 'bytes', id: msg.id, buffer } satisfies ParseResponse, [buffer]);
      return;
    }
    if (msg.type === 'finish') {
      const text = finishResults(msg.resultsJson, msg.outcomesJson);
      (self as unknown as Worker).postMessage({ type: 'done', id: msg.id, text } satisfies ParseResponse);
      return;
    }
    const results = await parseAll(msg.files);
    (self as unknown as Worker).postMessage({ type: 'result', id: msg.id, results } satisfies ParseResponse);
  } catch (err) {
    (self as unknown as Worker).postMessage({
      type: 'error',
      id: msg.type === 'init' ? undefined : msg.id,
      message: err instanceof Error ? err.message : String(err),
    } satisfies ParseResponse);
  }
};
