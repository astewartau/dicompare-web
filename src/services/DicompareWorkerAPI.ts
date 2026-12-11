/**
 * DicompareWorkerAPI - Main thread wrapper for dicompare's workers.
 *
 * Everything that reads, groups or checks DICOM runs in dicompare's WASM core
 * (dicomParsePool). Python (Pyodide, in workers/pyodide.worker.ts) is started
 * only when it is needed, and reports its loading through onPythonStatus():
 * - the light runtime (Pyodide, numpy, pandas, dicompare's rules host) for
 *   schema rules, the rule editor and the test-data code editor (ensureRules);
 * - the full dicompare package for protocol files and the rare session whose
 *   grouping the WASM code declines (ensureInitialized).
 */

import type { WorkerRequest, WorkerResponse, PendingRequest, ProgressPayload } from '../workers/workerTypes';
import { SchemaTemplate } from '../types/schema';
import { Acquisition as UIAcquisition, DicomField } from '../types';
import { fieldToSchemaField, seriesFieldToSchemaField } from '../utils/schemaFieldConverters';
import { getEffectiveParams, getParameterDefinitions } from '../utils/validationParams';
import { dicomParsePool } from './dicomParsePool';
import type { CoreFunction, ParseFile } from '../workers/dicomParse.worker';

/** A DICOM file to analyze: read lazily from a File/Blob, or bytes in memory. */
export type DicomInput = ParseFile;

/** What Python is being loaded for (the loading notification says so). */
export type PythonPurpose = 'rules' | 'protocol' | 'session' | 'editor';

/** Python loading state, for the page's notification. */
export interface PythonStatus {
  /** Something is loading now. */
  loading: boolean;
  /** The last load finished (nothing loading, no error). */
  ready: boolean;
  /** What the current (or last) load is for. */
  purpose: PythonPurpose | null;
  progress: number;
  message: string;
  error: string | null;
}

type LoadPhase = 'idle' | 'loading' | 'ready' | 'error';
interface LoadState { phase: LoadPhase; purpose: PythonPurpose | null; progress: number; message: string; error: string | null }

const idleLoad = (): LoadState => ({ phase: 'idle', purpose: null, progress: 0, message: '', error: null });

/** Every browser that runs Pyodide runs WebAssembly workers, so this means a broken browser setup. */
function wasmUnavailable(cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause ?? '');
  return new Error(
    'dicompare could not start its WebAssembly workers in this browser' +
    (detail ? ` (${detail})` : '') +
    '. Use a current version of Chrome, Edge, Firefox or Safari, and check that WebAssembly and web workers are not blocked.'
  );
}

// Reject a request if the worker goes completely silent this long — no
// progress, no completion. This is an *inactivity* window, not a wall-clock
// deadline: the worker streams progress messages throughout long jobs, and
// each message resets the timer. Only a genuinely wedged or dead worker stays
// silent this long.
const DEFAULT_INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes of silence

/** A short hash of a string (cache keys). */
function hashText(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = (h2 * 31 + c) | 0;
  }
  return `${text.length.toString(36)}.${(h1 >>> 0).toString(36)}.${(h2 >>> 0).toString(36)}`;
}

class DicompareWorkerAPI {
  /** The Pyodide worker, created on first use. */
  private worker: Worker | null = null;
  private pendingRequests: Map<string, PendingRequest> = new Map();
  private requestId = 0;
  private initializationPromise: Promise<void> | null = null;
  private initialized = false;
  /** Whether the loaded dicompare accepts rows from the WASM reader. */
  private supportsRecords = false;
  /** Pyodide with pandas and the rules host (no dicompare install). */
  private rulesPromise: Promise<void> | null = null;
  /** Sessions kept in the WASM worker for validation: key -> opened. */
  private sessions = new Map<string, Promise<boolean>>();
  private sessionCounter = 0;
  /** Validation results by input (the matching panel validates every pair). */
  private validationCache = new Map<string, any[]>();
  /** Loading state of the rules runtime and of the full install. */
  private rulesLoad: LoadState = idleLoad();
  private fullLoad: LoadState = idleLoad();
  private statusListeners = new Set<(status: PythonStatus) => void>();

  // ==========================================================================
  // Python loading status
  // ==========================================================================

  /** The current Python loading status. */
  getPythonStatus(): PythonStatus {
    const loadingState = this.fullLoad.phase === 'loading' ? this.fullLoad
      : this.rulesLoad.phase === 'loading' ? this.rulesLoad : null;
    if (loadingState) {
      return { loading: true, ready: false, purpose: loadingState.purpose, progress: loadingState.progress, message: loadingState.message, error: null };
    }
    const failed = this.fullLoad.phase === 'error' ? this.fullLoad : this.rulesLoad.phase === 'error' ? this.rulesLoad : null;
    if (failed) {
      return { loading: false, ready: false, purpose: failed.purpose, progress: 0, message: '', error: failed.error };
    }
    const done = this.fullLoad.phase === 'ready' ? this.fullLoad : this.rulesLoad.phase === 'ready' ? this.rulesLoad : null;
    return { loading: false, ready: !!done, purpose: done?.purpose ?? null, progress: done ? 100 : 0, message: done ? 'Ready' : '', error: null };
  }

  /** Listen to Python loading; returns the unsubscribe function. */
  onPythonStatus(listener: (status: PythonStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => { this.statusListeners.delete(listener); };
  }

  private setLoad(which: 'rules' | 'full', update: Partial<LoadState>): void {
    if (which === 'rules') this.rulesLoad = { ...this.rulesLoad, ...update };
    else this.fullLoad = { ...this.fullLoad, ...update };
    const status = this.getPythonStatus();
    this.statusListeners.forEach((l) => l(status));
  }

  private ensureWorker(): Worker {
    if (!this.worker) this.createWorker();
    return this.worker!;
  }

  private createWorker(): void {
    this.worker = new Worker(
      new URL('../workers/pyodide.worker.ts', import.meta.url),
      { type: 'module' } // Use ES module worker with pyodide npm package
    );

    this.worker.onmessage = this.handleMessage.bind(this);
    // A fatal worker error (crash, OOM, script load failure) never surfaces as a
    // normal 'error' message, so without this every in-flight request would hang
    // forever. Reject them all; the next request starts a fresh worker.
    this.worker.onerror = (event) => {
      console.error('[DicompareWorkerAPI] Worker error:', event);
      this.handleWorkerCrash(
        new Error(`Worker crashed: ${event.message || 'unknown fatal error'}`)
      );
    };
    this.worker.onmessageerror = (event) => {
      console.error('[DicompareWorkerAPI] Worker message error:', event);
      this.handleWorkerCrash(
        new Error('Worker received an undeserializable message')
      );
    };
  }

  /**
   * (Re)start the inactivity timer for a pending request. Called when the
   * request is sent and again on every message received for it, so an actively
   * progressing job never trips it — only sustained silence does.
   */
  private armInactivityTimer(id: string): void {
    const pending = this.pendingRequests.get(id);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    const timeoutMs = pending.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;
    pending.timer = setTimeout(() => {
      this.pendingRequests.delete(id);
      pending.reject(
        new Error(
          `Worker request "${id}" timed out after ${Math.round(timeoutMs / 1000)}s ` +
            `of inactivity (no progress or response). The worker may be stuck or have crashed.`
        )
      );
    }, timeoutMs);
  }

  /**
   * Reject every in-flight request and tear down the (presumed dead) worker;
   * the next request starts a fresh one and re-initializes cleanly instead of
   * hanging on a corpse.
   */
  private handleWorkerCrash(error: Error): void {
    for (const pending of this.pendingRequests.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingRequests.clear();
    this.initialized = false;
    this.initializationPromise = null;
    this.rulesPromise = null;
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    if (this.rulesLoad.phase === 'loading') this.setLoad('rules', { phase: 'error', error: error.message });
    if (this.fullLoad.phase === 'loading') this.setLoad('full', { phase: 'error', error: error.message });
    this.rulesLoad = this.rulesLoad.phase === 'ready' ? idleLoad() : this.rulesLoad;
    this.fullLoad = this.fullLoad.phase === 'ready' ? idleLoad() : this.fullLoad;
  }

  private handleMessage(event: MessageEvent<WorkerResponse>): void {
    const response = event.data;

    // Handle ready message (no id)
    if (response.type === 'ready') {
      console.log('[DicompareWorkerAPI] Worker ready:', response.payload);
      this.initialized = true;
      return;
    }

    // Handle messages with id
    const { id, type } = response as { id: string; type: string };
    const pending = this.pendingRequests.get(id);

    if (!pending) {
      console.warn('[DicompareWorkerAPI] No pending request for id:', id);
      return;
    }

    if (type === 'progress') {
      // Activity — reset the inactivity timer, then forward progress.
      this.armInactivityTimer(id);
      if (pending.onProgress) {
        pending.onProgress((response as any).payload);
      }
      return; // Don't resolve yet, wait for success/error
    }

    // Terminal message: stop the inactivity timer before settling.
    if (pending.timer) clearTimeout(pending.timer);

    if (type === 'success') {
      pending.resolve((response as any).payload);
      this.pendingRequests.delete(id);
    }

    if (type === 'error') {
      const error = (response as any).error;
      pending.reject(new Error(error.message));
      this.pendingRequests.delete(id);
    }
  }

  private sendRequest<T>(
    request: Omit<WorkerRequest, 'id'>,
    onProgress?: (progress: ProgressPayload) => void,
    transferables?: Transferable[],
    inactivityTimeoutMs?: number
  ): Promise<T> {
    const id = `req_${++this.requestId}_${Date.now()}`;

    return new Promise<T>((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject, onProgress, inactivityTimeoutMs });
      this.armInactivityTimer(id);

      const fullRequest = { ...request, id } as WorkerRequest;
      const worker = this.ensureWorker();

      if (transferables && transferables.length > 0) {
        worker.postMessage(fullRequest, transferables);
      } else {
        worker.postMessage(fullRequest);
      }
    });
  }

  // ==========================================================================
  // Public API (mirrors DicompareAPI interface)
  // ==========================================================================

  /**
   * Load Pyodide with the full dicompare package (protocol files, and sessions
   * whose grouping the WASM code declines). `purpose` is what the loading
   * notification names.
   */
  async ensureInitialized(
    onProgress?: (progress: ProgressPayload) => void,
    purpose: PythonPurpose = 'protocol'
  ): Promise<void> {
    if (this.initialized) {
      return;
    }

    if (!this.initializationPromise) {
      this.setLoad('full', { phase: 'loading', purpose, progress: 0, message: 'Starting Python...', error: null });
      // Clear the cached promise on failure (crash/timeout) so a later call can
      // retry init instead of forever awaiting the same rejected promise.
      this.initializationPromise = this.sendRequest<{ supportsRecords?: boolean }>(
        { type: 'initialize' },
        (p) => {
          this.setLoad('full', { progress: p.percentage, message: p.currentOperation || 'Loading...' });
          onProgress?.(p);
        }
      ).then((versions) => {
        this.supportsRecords = !!versions?.supportsRecords;
        this.initialized = true;
        this.setLoad('full', { phase: 'ready', progress: 100, message: 'Ready' });
      }).catch((err) => {
        this.initializationPromise = null;
        this.setLoad('full', { phase: 'error', error: err instanceof Error ? err.message : String(err) });
        throw err;
      });
    }

    await this.initializationPromise;
  }

  /**
   * Whether the full dicompare package is loaded in Pyodide.
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Clear cached session data
   */
  async clearSessionCache(): Promise<void> {
    this.validationCache.clear();
  }

  /**
   * Start Pyodide with numpy, pandas and dicompare's rules host: schema
   * rules, the rule editor and the test-data code editor. Much smaller than
   * the full dicompare install (ensureInitialized). Safe to call often.
   */
  ensureRules(purpose: PythonPurpose = 'rules'): Promise<void> {
    if (!this.rulesPromise) {
      this.setLoad('rules', { phase: 'loading', purpose, progress: 0, message: 'Starting Python...', error: null });
      this.rulesPromise = this.sendRequest<unknown>(
        { type: 'initRules' },
        (p) => this.setLoad('rules', { progress: p.percentage, message: p.currentOperation || 'Loading...' })
      )
        .then(() => {
          this.setLoad('rules', { phase: 'ready', progress: 100, message: 'Ready' });
        })
        .catch((err) => {
          this.rulesPromise = null;
          this.setLoad('rules', { phase: 'error', error: err instanceof Error ? err.message : String(err) });
          throw err;
        });
    }
    return this.rulesPromise;
  }

  /** Whether the rules runtime is loaded (or loading). */
  rulesRequested(): boolean {
    return this.rulesPromise !== null;
  }

  /** Run rule jobs (from the WASM validator) in Pyodide: their outcomes. */
  private async runRules(jobsJson: string): Promise<any[]> {
    await this.ensureRules();
    const text = await this.sendRequest<string>({ type: 'runRules', payload: { jobsJson } });
    return JSON.parse(text);
  }

  /**
   * Keep a session's images in the WASM worker so validation sees every
   * field of every file, and tag its acquisitions with the session key.
   * Older sessions beyond the last few are dropped (their acquisitions then
   * validate against their acquisition table, as before).
   */
  private attachSession(acquisitions: UIAcquisition[], recordsJson: string): void {
    const key = `s${++this.sessionCounter}`;
    const opened = dicomParsePool.openSession(key, recordsJson).then(
      () => true,
      (err) => {
        console.warn('[DicompareWorkerAPI] Validating against acquisition tables (session not kept):', err);
        return false;
      }
    );
    this.sessions.set(key, opened);
    for (const a of acquisitions) (a as any).sessionKey = key;
    while (this.sessions.size > 4) {
      const oldest = this.sessions.keys().next().value as string;
      this.sessions.delete(oldest);
      dicomParsePool.dropSession(oldest).catch(() => {});
    }
  }

  // ==========================================================================
  // DICOM Analysis
  // ==========================================================================

  /**
   * Analyze DICOM files and return UI-ready acquisitions, reading only file
   * headers: several WASM workers parse the start of each file, then the same
   * WASM code groups the rows into the acquisition table. The rules runtime
   * (Python) starts loading in the background, as validation against a
   * schema with rules will probably follow. A session whose grouping the WASM
   * code declines (rare) is grouped by the dicompare package in Pyodide from
   * the same rows. Same result as analyze_dicom_files_for_ui.
   */
  async analyzeDicomFilesForUI(
    files: DicomInput[],
    onProgress?: (progress: { currentFile: number; totalFiles: number; currentOperation: string; percentage: number }) => void
  ): Promise<UIAcquisition[]> {
    const total = files.length;
    if (!(await dicomParsePool.available())) {
      throw wasmUnavailable(null);
    }
    // Validation will probably follow; schema rules need Python.
    this.ensureRules('rules').catch(() => {});

    const parsed = await dicomParsePool.parse(files, (done) => {
      onProgress?.({
        currentFile: done,
        totalFiles: total,
        currentOperation: `Reading DICOM headers (${done}/${total})...`,
        percentage: Math.round((done / Math.max(1, total)) * 90),
      });
    });

    onProgress?.({ currentFile: total, totalFiles: total, currentOperation: 'Organizing acquisitions...', percentage: 90 });
    const result = await dicomParsePool.analyze(parsed.recordsJson);
    if (result.status === 0) {
      onProgress?.({ currentFile: total, totalFiles: total, currentOperation: 'Done', percentage: 100 });
      const acquisitions = JSON.parse(result.text) as UIAcquisition[];
      this.attachSession(acquisitions, parsed.recordsJson);
      return acquisitions;
    }
    if (result.status === 1) {
      throw new Error(result.text);
    }
    console.info('[DicompareWorkerAPI] Grouping this session in Python:', result.text);

    onProgress?.({ currentFile: total, totalFiles: total, currentOperation: 'Loading Python to group this session...', percentage: 50 });
    await this.ensureInitialized(undefined, 'session');
    if (!this.supportsRecords) {
      throw new Error(
        `This session needs dicompare's Python grouping (${result.text}), ` +
        'and the dicompare package loaded in Pyodide cannot take rows from the WASM reader.'
      );
    }

    const progressHandler = onProgress
      ? (p: ProgressPayload) => {
          onProgress({
            currentFile: p.totalProcessed || total,
            totalFiles: p.totalFiles || total,
            currentOperation: p.currentOperation || 'Processing...',
            percentage: Math.round(50 + (p.percentage || 0) * 0.5),
          });
        }
      : undefined;

    return this.sendRequest<UIAcquisition[]>(
      { type: 'analyzeRecords', payload: { recordsJson: parsed.recordsJson } },
      progressHandler
    );
  }

  // ==========================================================================
  // Validation
  // ==========================================================================

  /**
   * Validate an acquisition against a schema.
   */
  async validateAcquisitionAgainstSchema(
    acquisition: UIAcquisition,
    schemaId: string,
    getSchemaContent?: (id: string) => Promise<string | null>,
    acquisitionIndex?: string
  ): Promise<any[]> {
    // Fetch schema content on main thread (has fetch access)
    let schemaContent: string;
    if (getSchemaContent) {
      const content = await getSchemaContent(schemaId);
      if (!content) {
        throw new Error(`Schema content not found for ${schemaId}`);
      }
      schemaContent = content;
    } else {
      const response = await fetch(`${import.meta.env.BASE_URL}schemas/${schemaId}.json`);
      if (!response.ok) {
        throw new Error(`Failed to fetch schema ${schemaId}: ${response.statusText}`);
      }
      schemaContent = await response.text();
    }
    return this.validate(acquisition, schemaContent, acquisitionIndex ? parseInt(acquisitionIndex) : undefined);
  }

  /**
   * Validate an acquisition against another acquisition (data-as-schema mode).
   */
  async validateAcquisitionAgainstAcquisition(
    dataAcquisition: UIAcquisition,
    schemaAcquisition: UIAcquisition
  ): Promise<any[]> {
    return this.validate(dataAcquisition, this.acquisitionToSchemaJson(schemaAcquisition), 0);
  }

  /**
   * Validation runs in dicompare's WASM core (the first parse worker): against
   * every image of the acquisition when its session is loaded, else against
   * the acquisition table. Only the schema's Python rules go to Pyodide.
   */
  private async validate(acquisition: UIAcquisition, schemaContent: string, index?: number): Promise<any[]> {
    const payload = this.acquisitionToPythonDict(acquisition);
    const key = (acquisition as any).sessionKey as string | undefined;
    const kept = key ? this.sessions.get(key) : undefined;
    const sessionKey = kept && (await kept) ? key! : null;
    const acquisitionJson = JSON.stringify(payload);
    const cacheKey = `${sessionKey}|${index ?? ''}|${hashText(acquisitionJson)}|${hashText(schemaContent)}`;
    const cached = this.validationCache.get(cacheKey);
    if (cached) return cached;

    const { results, jobs } = await dicomParsePool.validate(sessionKey, acquisitionJson, schemaContent, index ?? null);
    let out = results;
    if (jobs !== '[]') {
      out = await dicomParsePool.finish(results, await this.runRules(jobs));
    }
    this.validationCache.set(cacheKey, out);
    return out;
  }

  private acquisitionToPythonDict(acquisition: UIAcquisition): Record<string, any> {
    return {
      protocolName: acquisition.protocolName,
      sliceCount: acquisition.sliceCount || 0,
      acquisitionFields: acquisition.acquisitionFields?.map(f => ({
        tag: f.tag,
        keyword: f.keyword,
        name: f.name,
        value: f.value
      })) || [],
      series: acquisition.series?.map(s => ({
        name: s.name,
        fields: s.fields?.map(f => ({
          tag: f.tag,
          keyword: f.keyword,
          name: f.name,
          value: f.value
        })) || []
      })) || []
    };
  }

  private acquisitionToSchemaJson(acquisition: UIAcquisition): string {
    const schema: any = {
      name: acquisition.protocolName || 'Generated Schema',
      description: acquisition.seriesDescription || '',
      acquisitions: {}
    };

    const acqEntry: any = {
      fields: [],
      series: []
    };

    if (acquisition.acquisitionFields) {
      for (const field of acquisition.acquisitionFields) {
        acqEntry.fields.push(fieldToSchemaField(field));
      }
    }

    if (acquisition.series) {
      for (const series of acquisition.series) {
        const seriesEntry: any = {
          name: series.name,
          fields: []
        };
        if (series.notes && series.notes.trim()) {
          seriesEntry.notes = series.notes.trim();
        }
        if (series.fields) {
          for (const field of series.fields) {
            seriesEntry.fields.push(seriesFieldToSchemaField(field));
          }
        }
        acqEntry.series.push(seriesEntry);
      }
    }

    if (acquisition.validationFunctions && acquisition.validationFunctions.length > 0) {
      acqEntry.rules = acquisition.validationFunctions.map(func => ({
        id: func.name.toLowerCase().replace(/\s+/g, '_'),
        name: func.customName || func.name,
        description: func.description || '',
        implementation: func.customImplementation || func.implementation || '',
        fields: func.customFields || func.fields || [],
        optional_fields: func.optional_fields || [],
        // Effective parameter values (declaration defaults overlaid by the
        // user's configured values), injected as `params` at execution time
        parameters: getEffectiveParams(func),
        parameterDefinitions: getParameterDefinitions(func)
      }));
    }

    const acqName = acquisition.protocolName || 'Acquisition';
    schema.acquisitions[acqName] = acqEntry;

    return JSON.stringify(schema);
  }

  // ==========================================================================
  // Protocol File Loading
  // ==========================================================================

  async loadProFile(fileContent: Uint8Array, fileName: string): Promise<UIAcquisition> {
    const acquisitions = await this._loadProtocolFile(fileContent, fileName, 'pro');
    return acquisitions[0];
  }

  async loadExarFile(fileContent: Uint8Array, fileName: string): Promise<UIAcquisition[]> {
    return this._loadProtocolFile(fileContent, fileName, 'exar1');
  }

  async loadExamCardFile(fileContent: Uint8Array, fileName: string): Promise<UIAcquisition[]> {
    return this._loadProtocolFile(fileContent, fileName, 'examcard');
  }

  async loadLxProtocolFile(fileContent: Uint8Array, fileName: string): Promise<UIAcquisition[]> {
    return this._loadProtocolFile(fileContent, fileName, 'lxprotocol');
  }

  async loadPrintProtFile(fileContent: Uint8Array, fileName: string): Promise<UIAcquisition[]> {
    return this._loadProtocolFile(fileContent, fileName, 'printprot');
  }

  /**
   * Derive diffusion descriptor fields from a gradient file (.dvs) or an FSL
   * bvec/bval pair. Returns UI-ready derived fields to merge into an
   * acquisition. `bMax` (the acquisition's DiffusionBValue) is required for
   * .dvs and ignored for bvec/bval.
   */
  async loadGradientFile(
    files: Record<string, string>,
    bMax: number | null
  ): Promise<{ fields: DicomField[] }> {
    return JSON.parse(await this.core('loadGradientFile', files, bMax));
  }

  /**
   * Bind diffusion gradient files (.dvs / .bvec+.bval) to the candidate
   * acquisitions they describe, deriving and merging shell/direction
   * descriptors. Returns the updated acquisitions plus which were bound and
   * which gradient files matched nothing.
   */
  async attachGradientFiles(
    acquisitions: UIAcquisition[],
    files: Array<{ name: string; content: string }>
  ): Promise<{
    acquisitions: UIAcquisition[];
    bound: Array<{ protocolName: string; id: any; descriptors: string[] }>;
    unmatched: string[];
  }> {
    return JSON.parse(await this.core('attachGradientFiles', acquisitions, files));
  }

  /** A function of the Rust core in the first WASM worker (JSON text). */
  private async core(fn: CoreFunction, ...args: unknown[]): Promise<string> {
    if (!(await dicomParsePool.available())) throw wasmUnavailable(null);
    return dicomParsePool.core(fn, ...args);
  }

  /** Protocol files are read by the dicompare package in Pyodide. */
  private async _loadProtocolFile(
    fileContent: Uint8Array,
    fileName: string,
    fileType: string
  ): Promise<UIAcquisition[]> {
    await this.ensureInitialized(undefined, 'protocol');

    console.log(`[DicompareWorkerAPI] Loading ${fileType} protocol: ${fileName}`);

    // Create transferable copy
    const buffer = fileContent.buffer.slice(0);

    return this.sendRequest<UIAcquisition[]>(
      { type: 'loadProtocolFile', payload: { fileContent: buffer, fileName, fileType } },
      undefined,
      [buffer]
    );
  }

  // ==========================================================================
  // Field Search & Info
  // ==========================================================================

  async searchFields(query: string, limit: number = 20): Promise<any[]> {
    return JSON.parse(await this.core('searchFields', query, limit));
  }

  async getFieldInfo(fieldOrTag: string): Promise<{ tag: string | null; name: string; type: string; fieldType: string } | null> {
    return JSON.parse(await this.core('fieldInfo', fieldOrTag));
  }

  async getDicomTag(keyword: string): Promise<{ tag: string; name: string; vr: string; keyword: string } | null> {
    const info = await this.getFieldInfo(keyword);
    if (info && info.tag) {
      return {
        tag: info.tag,
        name: info.name,
        vr: 'LO',
        keyword: keyword
      };
    }
    return null;
  }

  // ==========================================================================
  // Schema Generation & Parsing
  // ==========================================================================

  /**
   * Get example schemas - runs on main thread (just fetch, no Python needed)
   */
  async getExampleSchemas(): Promise<SchemaTemplate[]> {
    try {
      const response = await fetch(`${import.meta.env.BASE_URL}schemas/index.json`);
      if (!response.ok) {
        console.warn('Could not fetch schema index');
        return [];
      }

      const paths: string[] = await response.json();

      const schemas = await Promise.all(
        paths.map(async (path) => {
          try {
            // Use base URL for correct resolution regardless of current route
            const basePath = import.meta.env.BASE_URL || '/';
            const absolutePath = path.startsWith('/') ? `${basePath}${path.slice(1)}` : path;
            const id = path.replace('/schemas/', '').replace('.json', '');

            const schemaResponse = await fetch(absolutePath);
            if (!schemaResponse.ok) {
              console.warn(`Could not fetch schema at ${path}: ${schemaResponse.status}`);
              return null;
            }

            const schemaText = await schemaResponse.text();
            const schemaData = JSON.parse(schemaText);

            const allTags: string[] = [];
            if (schemaData.acquisitions) {
              for (const acq of Object.values(schemaData.acquisitions) as any[]) {
                if (acq.tags && Array.isArray(acq.tags)) {
                  allTags.push(...acq.tags);
                }
              }
            }
            const uniqueTags = [...new Set(allTags)];

            return {
              id,
              name: schemaData.name || id,
              description: schemaData.description || '',
              category: 'Library',
              content: schemaText,
              format: 'json' as const,
              tags: uniqueTags,
              version: schemaData.version,
              authors: schemaData.authors
            };
          } catch (error) {
            console.warn(`Failed to load schema from ${path}:`, error);
            return null;
          }
        })
      );

      return schemas.filter((s): s is NonNullable<typeof s> => s !== null);
    } catch (error) {
      console.warn('Failed to fetch example schemas:', error);
      return [];
    }
  }

  /**
   * Get schema fields - runs on main thread (pure JS parsing)
   */
  async getSchemaFields(schemaId: string, schemaContent?: string): Promise<{ acquisitionName: string; fields: any[] }[]> {
    let content: string;

    if (schemaContent) {
      content = schemaContent;
    } else {
      const response = await fetch(`${import.meta.env.BASE_URL}schemas/${schemaId}.json`);
      if (!response.ok) {
        throw new Error(`Failed to fetch schema ${schemaId}`);
      }
      content = await response.text();
    }

    const schema = JSON.parse(content);
    const result: { acquisitionName: string; fields: any[] }[] = [];

    const acquisitions = schema.acquisitions || {};
    for (const [acqName, acqData] of Object.entries(acquisitions)) {
      const acq = acqData as any;
      const fields: any[] = [];

      if (acq.fields && Array.isArray(acq.fields)) {
        for (const field of acq.fields) {
          fields.push({
            name: field.field,
            tag: field.tag,
            value: field.value,
            level: 'acquisition',
            fieldType: field.fieldType || 'standard'
          });
        }
      }

      if (acq.series && Array.isArray(acq.series)) {
        for (const series of acq.series) {
          if (series.fields && Array.isArray(series.fields)) {
            for (const field of series.fields) {
              fields.push({
                name: field.field,
                tag: field.tag,
                value: field.value,
                level: 'series',
                seriesName: series.name,
                fieldType: field.fieldType || 'standard'
              });
            }
          }
        }
      }

      result.push({ acquisitionName: acqName, fields });
    }

    return result;
  }

  // ==========================================================================
  // Test DICOM Generation
  // ==========================================================================

  /** Test DICOMs (a zip) from a schema acquisition's test data, written in WASM. */
  async generateTestDicomsFromSchema(
    acquisition: UIAcquisition,
    testData: Array<Record<string, any>>,
    fields: Array<{ name: string; tag: string | null; level: string; dataType?: string; vr?: string }>
  ): Promise<Blob> {
    if (!(await dicomParsePool.available())) throw wasmUnavailable(null);
    const acquisitionInfo = {
      protocolName: acquisition.protocolName,
      seriesDescription: acquisition.seriesDescription || 'Generated Test Data',
    };
    const zipBytes = await dicomParsePool.generateTestDicoms(
      JSON.stringify(testData),
      JSON.stringify(fields),
      JSON.stringify(acquisitionInfo)
    );
    return new Blob([zipBytes as BlobPart], { type: 'application/zip' });
  }

  async categorizeFields(
    fields: Array<{ name: string; tag: string | null; level?: string; dataType?: string; vr?: string }>,
    testData: Array<Record<string, any>>
  ): Promise<{
    standardFields: number;
    handledFields: number;
    unhandledFields: number;
    unhandledFieldWarnings: string[];
  }> {
    try {
      return JSON.parse(await this.core('categorizeFields', fields, testData));
    } catch {
      // As the Python version: no categories when the fields cannot be read.
      return { standardFields: 0, handledFields: 0, unhandledFields: 0, unhandledFieldWarnings: [] };
    }
  }

  // ==========================================================================
  // Python Execution
  // ==========================================================================

  /**
   * Run Python code in the light runtime (numpy, pandas and the rules host as
   * `dicompare_rules_host`; no dicompare package) and return the value of
   * its last expression. Used by the rule editor and the test-data code
   * editors.
   */
  async runPython(code: string): Promise<any> {
    await this.ensureRules('editor');
    return this.sendRequest({ type: 'runPython', payload: { code } });
  }

  // ==========================================================================
  // Worker lifecycle
  // ==========================================================================

  /**
   * Terminate the worker (cleanup)
   */
  terminate(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
      this.initialized = false;
      this.initializationPromise = null;
      this.rulesPromise = null;
      this.rulesLoad = idleLoad();
      this.fullLoad = idleLoad();
      for (const pending of this.pendingRequests.values()) {
        if (pending.timer) clearTimeout(pending.timer);
      }
      this.pendingRequests.clear();
    }
  }
}

// Create and export singleton instance
export const dicompareWorkerAPI = new DicompareWorkerAPI();
