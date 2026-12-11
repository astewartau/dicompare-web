/**
 * Pyodide Web Worker: the Python that dicompare-web still needs.
 *
 * Reading DICOM files, grouping, validation, field lookups, gradient files
 * and test DICOMs all run in WASM (the parse workers). This worker is started
 * only when Python is needed:
 * - schema rules, the rule editor and the test-data code editor: the light
 *   runtime ('initRules', 'runRules', 'runPython'): Pyodide, numpy, pandas and
 *   dicompare's rules host (module `dicompare_rules_host`), no dicompare install;
 * - protocol files and the rare session whose grouping the WASM code declines:
 *   the full dicompare package ('initialize', 'loadProtocolFile',
 *   'analyzeRecords' with the parse workers' records).
 */

/// <reference lib="webworker" />

import type { WorkerRequest, WorkerResponse, ProgressPayload } from './workerTypes';
import { loadPyodide as loadPyodideModule, type PyodideInterface } from 'pyodide';
import { DICOMPARE_VERSION } from '../version';
import RULES_HOST_SOURCE from '../wasm/dicompare/rules_host.py?raw';

// Use the official Pyodide types
type PyodideInstance = PyodideInterface;

let pyodide: PyodideInstance | null = null;


// Detect if running in Electron production (bundled app, no network required)
function isElectronProduction(): boolean {
  // In Electron production, we load from file:// protocol
  // In Electron dev, we load from http://localhost which still has network access
  return self.location.protocol === 'file:' ||
         self.location.protocol === 'app:' ||
         self.location.hostname === '';
}

// Detect if running in Electron at all (including dev mode)
function isElectron(): boolean {
  return isElectronProduction() ||
         (typeof navigator !== 'undefined' && navigator.userAgent.includes('Electron'));
}

// Get the base URL for Pyodide files
function getPyodideBaseUrl(): string {
  if (isElectronProduction()) {
    // In Electron production, use bundled Pyodide
    // Worker is in assets/, pyodide is in pyodide/, so go up one level
    // We need absolute path for the pyodide.js import
    const workerUrl = self.location.href;
    const baseUrl = workerUrl.substring(0, workerUrl.lastIndexOf('/assets/') + 1);
    return baseUrl + 'pyodide/';
  }
  // In browser or Electron dev mode, use CDN
  return 'https://cdn.jsdelivr.net/pyodide/v0.27.0/full/';
}

// Get absolute URL for wheel files (for micropip)
function getWheelBaseUrl(): string {
  if (isElectronProduction()) {
    const workerUrl = self.location.href;
    const baseUrl = workerUrl.substring(0, workerUrl.lastIndexOf('/assets/') + 1);
    return baseUrl + 'pyodide/wheels/';
  }
  return '';
}

// Helper to send responses
function sendResponse(response: WorkerResponse): void {
  self.postMessage(response);
}

function sendSuccess(id: string, payload: any): void {
  sendResponse({ id, type: 'success', payload });
}

function sendError(id: string, error: Error): void {
  sendResponse({ id, type: 'error', error: { message: error.message, stack: error.stack } });
}

function sendProgress(id: string, progress: ProgressPayload): void {
  sendResponse({ id, type: 'progress', payload: progress });
}

// ============================================================================
// Initialization
// ============================================================================

let pyodidePromise: Promise<PyodideInstance> | null = null;

/** Start Pyodide once (shared by the rules runtime and the full install). */
function ensurePyodide(): Promise<PyodideInstance> {
  if (!pyodidePromise) {
    pyodidePromise = loadPyodideModule({ indexURL: getPyodideBaseUrl() }).then((p) => {
      pyodide = p;
      return p;
    });
    pyodidePromise.catch(() => { pyodidePromise = null; });
  }
  return pyodidePromise;
}

let rulesPromise: Promise<void> | null = null;
/** Requests waiting for the rules runtime, told its progress. */
const rulesWaiters = new Set<string>();

function rulesProgress(percentage: number, currentOperation: string): void {
  for (const id of rulesWaiters) sendProgress(id, { percentage, currentOperation });
}

/**
 * Pyodide with numpy and pandas and dicompare's rules host
 * (src/wasm/dicompare/rules_host.py, copied from dicompare by
 * scripts/build-wasm.sh), as the module `dicompare_rules_host`.
 * `requestId` gets progress messages while it loads.
 */
async function ensureRules(requestId?: string): Promise<void> {
  if (requestId) rulesWaiters.add(requestId);
  try {
    if (!rulesPromise) {
      rulesPromise = (async () => {
        const t0 = Date.now();
        rulesProgress(10, 'Loading Python runtime...');
        const py = await ensurePyodide();
        rulesProgress(50, 'Loading numpy and pandas...');
        await py.loadPackage(['numpy', 'pandas']);
        py.globals.set('_rules_host_source', RULES_HOST_SOURCE);
        py.runPython(`
import sys, types
_m = types.ModuleType('dicompare_rules_host')
exec(compile(_rules_host_source, 'rules_host.py', 'exec'), _m.__dict__)
sys.modules['dicompare_rules_host'] = _m
del _m, _rules_host_source
`);
        rulesProgress(100, 'Ready');
        console.log(`[Worker] Rules runtime ready in ${Date.now() - t0}ms`);
      })();
      rulesPromise.catch(() => { rulesPromise = null; });
    }
    await rulesPromise;
  } finally {
    if (requestId) rulesWaiters.delete(requestId);
  }
}

/** Run rule jobs from the WASM validator: outcomes as JSON text. */
async function handleRunRules(id: string, payload: { jobsJson: string }): Promise<void> {
  await ensureRules();
  pyodide!.globals.set('rule_jobs_json', payload.jobsJson);
  const result = pyodide!.runPython(`
import dicompare_rules_host
dicompare_rules_host.run_jobs_json(rule_jobs_json)
`);
  sendSuccess(id, result as string);
}

let fullInit: Promise<{ pyodideVersion: string; dicompareVersion: string; supportsRecords: boolean }> | null = null;

async function initializePyodide(requestId?: string): Promise<{ pyodideVersion: string; dicompareVersion: string; supportsRecords: boolean }> {
  console.log('[Worker] Initializing Pyodide...');
  const startTime = Date.now();
  const inElectronProd = isElectronProduction();
  const pyodideBaseUrl = getPyodideBaseUrl();

  console.log(`[Worker] Running in ${inElectronProd ? 'Electron production (offline)' : 'browser/dev (CDN)'}`);
  console.log(`[Worker] Pyodide base URL: ${pyodideBaseUrl}`);

  // Helper to send init progress
  const reportProgress = (message: string, percentage: number) => {
    if (requestId) {
      sendProgress(requestId, {
        percentage,
        currentOperation: message,
        totalFiles: 0,
        totalProcessed: 0
      });
    }
  };

  // Load Pyodide using the npm package (works with ES modules)
  reportProgress('Loading Python runtime...', 10);

  const py = await ensurePyodide();

  const loadTime = Date.now() - startTime;
  console.log(`[Worker] Pyodide loaded in ${loadTime}ms`);

  // Install core packages
  reportProgress('Installing core packages...', 30);
  await py.loadPackage(['micropip', 'sqlite3']);

  // In Electron production, pre-load all Pyodide packages from local storage
  // This prevents micropip from trying to fetch dependencies from PyPI
  if (inElectronProd) {
    reportProgress('Loading offline packages...', 40);
    console.log('[Worker] Pre-loading Pyodide packages for offline use...');
    // Load all required Pyodide built-in packages from local storage
    // These will be loaded from indexURL (our local pyodide/ folder)
    await py.loadPackage([
      'numpy', 'pandas', 'scipy', 'tqdm', 'jsonschema',
      'python-dateutil', 'pytz', 'six', 'attrs', 'packaging',
      'typing-extensions', 'setuptools', 'pillow', 'matplotlib',
      'contourpy', 'cycler', 'fonttools', 'kiwisolver', 'pyparsing',
      'referencing', 'jsonschema-specifications', 'rpds-py', 'pyrsistent'
    ]);
    console.log('[Worker] Pyodide packages loaded from local storage');
  }

  const wheelBase = getWheelBaseUrl();
  reportProgress('Loading DICOM analysis tools...', 60);

  let installCode: string;
  if (inElectronProd) {
    // Offline install. The bundled wheels — and their exact versions — are the
    // single source of truth in scripts/download-pyodide.sh, which records them
    // in wheels/manifest.json. Install exactly what was bundled (deps first,
    // dicompare last) instead of hardcoding versions here that could drift out
    // of sync with what the download script actually fetched.
    console.log('[Worker] Installing dicompare from bundled wheels...');
    console.log('[Worker] Wheel base URL:', wheelBase);
    const manifestResp = await fetch(wheelBase + 'manifest.json');
    if (!manifestResp.ok) {
      throw new Error(
        `Could not load bundled wheel manifest (HTTP ${manifestResp.status}) from ${wheelBase}manifest.json`
      );
    }
    const bundledWheels: string[] = await manifestResp.json();
    installCode = `
import micropip

# Install bundled wheels for offline use with absolute file:// URLs.
wheel_base = '${wheelBase}'
wheels_to_install = ${JSON.stringify(bundledWheels)}

for name in wheels_to_install:
    try:
        await micropip.install(wheel_base + name)
        print(f"[Worker] Installed {name}")
    except Exception as e:
        print(f"[Worker] Warning: Could not install {name}: {e}")

import dicompare
import dicompare.interface
import dicompare.validation
import dicompare.schema
import dicompare.io
import json
from typing import List, Dict, Any

print("[Worker] dicompare modules imported successfully")
`;
  } else {
    // Detect development vs production using Vite's build mode.
    // Note: Don't use hostname detection as localhost is used in production containers too.
    const isDevelopment = import.meta.env?.MODE === 'development';
    const packageSource = isDevelopment
      ? `http://localhost:3001/pyodide/wheels/dicompare-${DICOMPARE_VERSION}-py3-none-any.whl`
      : `dicompare==${DICOMPARE_VERSION}`;
    console.log(`[Worker] Installing dicompare from ${isDevelopment ? 'local dev server' : 'PyPI'}...`);
    installCode = `
import micropip
await micropip.install('${packageSource}')

import dicompare
import dicompare.interface
import dicompare.validation
import dicompare.schema
import dicompare.io
import json
from typing import List, Dict, Any

print("[Worker] dicompare modules imported successfully")
`;
  }

  await py.runPythonAsync(installCode);

  reportProgress('Finalizing...', 90);

  // Get versions
  const versionResult = await py.runPython(`
import json
import sys
import dicompare
try:
    from dicompare.io.dicom import preparsed_dicom_files as _pp
    _records = True
    del _pp
except ImportError:
    _records = False
json.dumps({
    'pyodide': '.'.join(map(str, sys.version_info[:3])),
    'dicompare': getattr(dicompare, '__version__', '${DICOMPARE_VERSION}'),
    'records': _records,
})
  `);

  const versions = JSON.parse(versionResult);
  console.log(`[Worker] Ready - Python ${versions.pyodide}, dicompare ${versions.dicompare}`);

  reportProgress('Ready', 100);
  return { pyodideVersion: versions.pyodide, dicompareVersion: versions.dicompare, supportsRecords: !!versions.records };
}

// ============================================================================
// Message Handlers
// ============================================================================

/**
 * Group a session in Python: for the rare session whose grouping the WASM
 * code declines. The rows come from the WASM parse workers (records JSON);
 * Python reads no DICOM files.
 */
async function handleAnalyzeRecords(
  id: string,
  payload: { recordsJson: string }
): Promise<void> {
  if (!pyodide || !fullInit) throw new Error('dicompare is not installed in Pyodide');

  pyodide.globals.set('progress_callback', (progress: any) => {
    const p = progress.toJs ? progress.toJs() : progress;
    sendProgress(id, {
      percentage: p.percentage || 0,
      currentOperation: p.currentOperation || 'Processing...',
      totalFiles: p.totalFiles || 0,
      totalProcessed: p.totalProcessed || 0
    });
  });
  pyodide.globals.set('dicom_records_json', payload.recordsJson);

  try {
    const result = await pyodide.runPythonAsync(`
import json
from dicompare.interface import analyze_dicom_files_for_ui
from dicompare.io.dicom import preparsed_dicom_files

files = preparsed_dicom_files(dicom_records_json)
acquisitions = await analyze_dicom_files_for_ui(files, progress_callback)
del files
json.dumps(acquisitions, default=str)
  `);
    sendSuccess(id, JSON.parse(result as string));
  } finally {
    pyodide.globals.delete('dicom_records_json');
  }
}

async function handleLoadProtocolFile(
  id: string,
  payload: { fileContent: ArrayBuffer; fileName: string; fileType: string }
): Promise<void> {
  if (!pyodide || !fullInit) throw new Error('dicompare is not installed in Pyodide');

  const { fileContent, fileName, fileType } = payload;
  console.log(`[Worker] Loading ${fileType} protocol: ${fileName}`);

  // Convert ArrayBuffer to base64
  const uint8Array = new Uint8Array(fileContent);
  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < uint8Array.length; i += chunkSize) {
    const chunk = uint8Array.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  const base64Content = btoa(binary);

  pyodide.globals.set('_protocol_base64', base64Content);
  pyodide.globals.set('_protocol_filename', fileName);
  pyodide.globals.set('_protocol_type', fileType);

  const result = await pyodide.runPython(`
import json
import base64
from dicompare.interface import load_protocol_for_ui

file_bytes = base64.b64decode(_protocol_base64)
file_name = _protocol_filename
file_type = _protocol_type

acquisitions = load_protocol_for_ui(file_bytes, file_name, file_type)
json.dumps(acquisitions, default=str)
  `);

  sendSuccess(id, JSON.parse(result as string));
}

/**
 * Run code from the rule editor or the test-data code editor in the light
 * runtime (numpy, pandas, `dicompare_rules_host`); the result of the last
 * expression is returned.
 */
async function handleRunPython(
  id: string,
  payload: { code: string }
): Promise<void> {
  await ensureRules(id);
  const { code } = payload;
  const result = await pyodide!.runPython(code);
  sendSuccess(id, result);
}

// ============================================================================
// Message Router
// ============================================================================

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  const { id, type } = request;

  try {
    switch (type) {
      case 'initRules':
        await ensureRules(id);
        sendSuccess(id, { ready: true });
        break;
      case 'runRules':
        await handleRunRules(id, request.payload);
        break;
      case 'initialize': {
        if (!fullInit) {
          fullInit = initializePyodide(id);
          fullInit.catch(() => { fullInit = null; });
        }
        const versions = await fullInit;
        sendResponse({ type: 'ready', payload: versions });
        sendSuccess(id, versions);
        break;
      }
      case 'analyzeRecords':
        await handleAnalyzeRecords(id, request.payload);
        break;
      case 'loadProtocolFile':
        await handleLoadProtocolFile(id, request.payload);
        break;
      case 'runPython':
        await handleRunPython(id, request.payload);
        break;
      default:
        sendError(id, new Error(`Unknown message type: ${(request as any).type}`));
    }
  } catch (error) {
    sendError(id, error instanceof Error ? error : new Error(String(error)));
  }
};

// Signal that the worker script has loaded
console.log('[Worker] Script loaded');
