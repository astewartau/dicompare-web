/**
 * dicompare embed worker (classic worker), built to public site's
 * embed/dicompare-worker.js by `vite build -c vite.embed.config.mts`.
 *
 * The same path as the dicompare-web app: dicompare's WASM core reads the
 * DICOM headers (only the start of each file), groups them into the
 * acquisition table and validates; Python (Pyodide with numpy, pandas and
 * dicompare's rules host) is loaded only when a schema has rules. The WASM
 * file sits next to this script (its name is fixed at build time); the
 * controller tells the worker where that is, as the worker runs from a blob
 * URL when the controller is loaded cross-origin.
 *
 * Messages (from DicompareController.js): initialize {baseUrl | wasmUrl},
 * versions, initRules, analyzeFiles {files: [{name, file | bytes}]} (or the
 * older {fileNames, fileContents}), validateAcquisition {acquisition,
 * schemaContent, acquisitionIndex, sessionKey}, attachGradientFiles.
 */

/// <reference lib="webworker" />

import init, { analyzeRecords, Session, validateRows, finishResults, attachGradientFiles } from '../wasm/dicompare/dicompare';
import RULES_HOST_SOURCE from '../wasm/dicompare/rules_host.py?raw';
import { parseAll, recordsJson, pythonTimestamp, type ParseFile } from '../workers/dicomRead';
import { DICOMPARE_VERSION } from '../version';

/** The WASM file's name next to this script (set by vite.embed.config.mts). */
declare const __DICOMPARE_WASM_FILE__: string;
/** The dicompare commit the WASM was built from (src/wasm/dicompare/BUILT_FROM). */
declare const __DICOMPARE_WASM_COMMIT__: string;

declare function importScripts(...urls: string[]): void;
declare function loadPyodide(options: { indexURL: string }): Promise<any>;

const PYODIDE_CDN = 'https://cdn.jsdelivr.net/pyodide/v0.27.0/full/';

/** Sessions kept for validation (every field of every image), newest last. */
const MAX_SESSIONS = 2;
const sessions = new Map<string, Session>();
let sessionCounter = 0;

let wasmReady: Promise<unknown> | null = null;
let pyodide: any = null;
let rulesPromise: Promise<void> | null = null;
let pythonVersion: string | null = null;

function post(msg: unknown): void {
  (self as unknown as Worker).postMessage(msg);
}
function sendSuccess(id: string, payload: unknown): void {
  post({ id, type: 'success', payload });
}
function sendError(id: string, error: unknown): void {
  post({ id, type: 'error', error: { message: error instanceof Error ? error.message : String(error) } });
}
function sendProgress(id: string, payload: { percentage: number; currentOperation: string; totalFiles?: number; totalProcessed?: number }): void {
  post({ id, type: 'progress', payload });
}

function versions(): { pyodide: string | null; dicompare: string; wasm: string } {
  return { pyodide: pythonVersion, dicompare: DICOMPARE_VERSION, wasm: __DICOMPARE_WASM_COMMIT__ };
}

function initWasm(payload: { baseUrl?: string; wasmUrl?: string } | undefined): Promise<unknown> {
  if (!wasmReady) {
    const url = payload?.wasmUrl
      ?? (payload?.baseUrl ? new URL(__DICOMPARE_WASM_FILE__, payload.baseUrl).href : null);
    if (!url) throw new Error('dicompare worker: no WASM location (initialize needs baseUrl or wasmUrl)');
    wasmReady = init({ module_or_path: url });
    wasmReady.catch(() => { wasmReady = null; });
  }
  return wasmReady;
}

/** Pyodide with numpy, pandas and dicompare's rules host (module dicompare_rules_host). */
function ensureRules(id?: string): Promise<void> {
  if (!rulesPromise) {
    rulesPromise = (async () => {
      if (id) sendProgress(id, { percentage: 10, currentOperation: 'Loading Python for schema rules...' });
      importScripts(PYODIDE_CDN + 'pyodide.js');
      pyodide = await loadPyodide({ indexURL: PYODIDE_CDN });
      if (id) sendProgress(id, { percentage: 50, currentOperation: 'Loading numpy and pandas...' });
      await pyodide.loadPackage(['numpy', 'pandas']);
      pyodide.globals.set('_rules_host_source', RULES_HOST_SOURCE);
      pythonVersion = pyodide.runPython(`
import sys, types
_m = types.ModuleType('dicompare_rules_host')
exec(compile(_rules_host_source, 'rules_host.py', 'exec'), _m.__dict__)
sys.modules['dicompare_rules_host'] = _m
del _m, _rules_host_source
'.'.join(map(str, sys.version_info[:3]))
`) as string;
    })();
    rulesPromise.catch(() => { rulesPromise = null; });
  }
  return rulesPromise;
}

async function runRules(jobsJson: string): Promise<any[]> {
  await ensureRules();
  pyodide.globals.set('rule_jobs_json', jobsJson);
  const text = pyodide.runPython(`
import dicompare_rules_host
dicompare_rules_host.run_jobs_json(rule_jobs_json)
`) as string;
  return JSON.parse(text);
}

/** The files of an analyzeFiles request (File/Blob read lazily, or bytes). */
function inputFiles(payload: any): ParseFile[] {
  if (Array.isArray(payload.files)) {
    return payload.files.map((f: any) => ({
      name: f.name,
      file: f.file,
      bytes: f.bytes ? new Uint8Array(f.bytes) : undefined,
    }));
  }
  const names: string[] = payload.fileNames || [];
  const contents: ArrayBuffer[] = payload.fileContents || [];
  return names.map((name, i) => ({ name, bytes: new Uint8Array(contents[i]) }));
}

async function handleAnalyzeFiles(id: string, payload: any): Promise<void> {
  const files = inputFiles(payload);
  const total = files.length;
  let lastReport = 0;
  const results = await parseAll(files, (done) => {
    const now = Date.now();
    if (done === total || now - lastReport > 100) {
      lastReport = now;
      sendProgress(id, {
        percentage: Math.round((done / Math.max(1, total)) * 90),
        currentOperation: `Reading DICOM headers (${done}/${total})...`,
        totalFiles: total,
        totalProcessed: done,
      });
    }
  });
  const records = recordsJson(files, results);
  sendProgress(id, { percentage: 90, currentOperation: 'Organizing acquisitions...', totalFiles: total, totalProcessed: total });
  const analysis = analyzeRecords(records, pythonTimestamp());
  const status = analysis.status;
  const text = analysis.text;
  analysis.free();
  if (status === 1) throw new Error(text);
  if (status !== 0) {
    // The app hands such sessions to the dicompare package in Pyodide; the
    // embed does not load the package.
    throw new Error(`dicompare cannot group this session in the browser embed (${text}). Use the dicompare web app or the dicompare command line.`);
  }
  const acquisitions = JSON.parse(text);

  let sessionKey: string | null = null;
  try {
    const session = new Session(records);
    sessionKey = `s${++sessionCounter}`;
    sessions.set(sessionKey, session);
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value as string;
      sessions.get(oldest)?.free();
      sessions.delete(oldest);
    }
  } catch (err) {
    console.warn('[dicompare Worker] Validating against acquisition tables (session not kept):', err);
  }
  sendSuccess(id, { acquisitions, sessionKey });
}

/** The fields validation reads from a UI acquisition (as the app sends them). */
function acquisitionForValidation(acquisition: any): Record<string, unknown> {
  const field = (f: any) => ({ tag: f.tag, keyword: f.keyword, name: f.name, value: f.value });
  return {
    protocolName: acquisition.protocolName,
    sliceCount: acquisition.sliceCount || 0,
    acquisitionFields: (acquisition.acquisitionFields || []).map(field),
    series: (acquisition.series || []).map((s: any) => ({ name: s.name, fields: (s.fields || []).map(field) })),
  };
}

async function handleValidate(id: string, payload: any): Promise<void> {
  const { acquisition, schemaContent, acquisitionIndex, sessionKey } = payload;
  const acquisitionJson = JSON.stringify(acquisitionForValidation(acquisition));
  const index = acquisitionIndex ?? undefined;
  const session = sessionKey ? sessions.get(sessionKey) : undefined;
  const text = session
    ? session.validate(acquisitionJson, schemaContent, index)
    : validateRows(acquisitionJson, schemaContent, index);
  const { results, jobs } = JSON.parse(text) as { results: any[]; jobs: string };
  if (jobs === '[]') {
    sendSuccess(id, results);
    return;
  }
  if (!rulesPromise || !pyodide) {
    sendProgress(id, { percentage: 0, currentOperation: 'Loading Python for schema rules...' });
  }
  const outcomes = await runRules(jobs);
  sendSuccess(id, JSON.parse(finishResults(JSON.stringify(results), JSON.stringify(outcomes))));
}

self.onmessage = async (event: MessageEvent) => {
  const { id, type, payload } = event.data || {};
  try {
    if (type === 'initialize') {
      await initWasm(payload);
      sendSuccess(id, versions());
      return;
    }
    if (type === 'versions') {
      sendSuccess(id, versions());
      return;
    }
    if (type === 'initRules') {
      await ensureRules(id);
      sendSuccess(id, versions());
      return;
    }
    if (!wasmReady) throw new Error('dicompare worker not initialized');
    await wasmReady;
    switch (type) {
      case 'analyzeFiles':
        await handleAnalyzeFiles(id, payload);
        break;
      case 'validateAcquisition':
        await handleValidate(id, payload);
        break;
      case 'attachGradientFiles':
        sendSuccess(id, JSON.parse(attachGradientFiles(JSON.stringify(payload.acquisitions), JSON.stringify(payload.files))));
        break;
      default:
        sendError(id, new Error(`Unknown message type: ${type}`));
    }
  } catch (error) {
    sendError(id, error);
  }
};

console.log('[dicompare Worker] Script loaded');
