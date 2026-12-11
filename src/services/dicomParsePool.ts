/**
 * A pool of DICOM header parse workers (see workers/dicomParse.worker.ts).
 *
 * Files are handed out in small batches to several workers, which read only
 * the start of each file and parse it with dicompare's WASM reader. The
 * result is one JSON list, in the order of the input files, that dicompare's
 * Python code (`dicompare.io.dicom.preparsed_dicom_files`) turns back into
 * exactly the rows its own loader would build, plus the bytes of the few
 * files Python must read itself.
 */

import type { CoreFunction, ParseFile, ParseRequest, ParseResponse } from '../workers/dicomParse.worker';

export interface ParsedFiles {
  /** JSON list of [name, status, payload], one per file, in input order. */
  recordsJson: string;
  fallbackNames: string[];
  fallbackContents: ArrayBuffer[];
}

const BATCH_FILES = 48;

/** The acquisition table from analyzeRecords: 0 = JSON, 1 = error, 2 = Python must do it. */
export interface Analysis {
  status: number;
  text: string;
}

/** `pd.Timestamp.now().isoformat()`: local time, microseconds unless zero. */
export function pythonTimestamp(d: Date = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const base = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const ms = d.getMilliseconds();
  return ms ? `${base}.${p(ms * 1000, 6)}` : base;
}

class DicomParsePool {
  private workers: Worker[] = [];
  private ready: Promise<void> | null = null;

  private size(): number {
    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
    return Math.max(1, Math.min(8, cores));
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const n = this.size();
    const pending: Promise<void>[] = [];
    for (let i = 0; i < n; i++) {
      const w = new Worker(new URL('../workers/dicomParse.worker.ts', import.meta.url), { type: 'module' });
      this.workers.push(w);
      pending.push(new Promise((resolve, reject) => {
        const onMsg = (e: MessageEvent<ParseResponse>) => {
          w.removeEventListener('message', onMsg);
          if (e.data.type === 'ready') resolve();
          else reject(new Error(e.data.type === 'error' ? e.data.message : 'parse worker failed to start'));
        };
        w.addEventListener('message', onMsg);
        w.addEventListener('error', (e) => reject(new Error(e.message || 'parse worker failed to start')), { once: true });
        w.postMessage({ type: 'init' } satisfies ParseRequest);
      }));
    }
    this.ready = Promise.all(pending).then(() => undefined).catch((err) => {
      this.dispose();
      throw err;
    });
    return this.ready;
  }

  /**
   * Build the acquisition table from parse results (recordsJson as parse()
   * returns it) in one of the workers.
   */
  async analyze(recordsJson: string): Promise<Analysis> {
    await this.start();
    const w = this.workers[0];
    const id = -1 - Math.floor(Math.random() * 1e9);
    return new Promise<Analysis>((resolve, reject) => {
      const onMsg = (e: MessageEvent<ParseResponse>) => {
        const msg = e.data;
        if ((msg.type === 'analyzed' || msg.type === 'error') && msg.id === id) {
          w.removeEventListener('message', onMsg);
          if (msg.type === 'error') reject(new Error(msg.message));
          else resolve({ status: msg.status, text: msg.text });
        }
      };
      w.addEventListener('message', onMsg);
      w.postMessage({ type: 'analyze', id, recordsJson, timestamp: pythonTimestamp() } satisfies ParseRequest);
    });
  }

  /** A request to the first worker (which keeps the sessions), answered with 'done'. */
  private call(msg: ParseRequest & { id: number }): Promise<string> {
    const w = this.workers[0];
    return new Promise<string>((resolve, reject) => {
      const onMsg = (e: MessageEvent<ParseResponse>) => {
        const m = e.data;
        if ((m.type === 'done' || m.type === 'error') && m.id === msg.id) {
          w.removeEventListener('message', onMsg);
          if (m.type === 'error') reject(new Error(m.message));
          else resolve(m.text);
        }
      };
      w.addEventListener('message', onMsg);
      w.postMessage(msg);
    });
  }

  private nextCallId = 0;

  private callId(): number {
    return -2e9 + (this.nextCallId++ % 1e9);
  }

  /**
   * Keep a session's images (every field of every file) in the first worker
   * for validation, under `key`. Rejects when the session needs Python.
   */
  async openSession(key: string, recordsJson: string): Promise<void> {
    await this.start();
    await this.call({ type: 'session', id: this.callId(), key, recordsJson });
  }

  async dropSession(key: string): Promise<void> {
    if (!this.ready) return;
    await this.call({ type: 'dropSession', id: this.callId(), key });
  }

  /**
   * Validate a web-app acquisition against a schema acquisition: against the
   * images of session `key` when given, else against the acquisition's own
   * rows. Returns the result rows (rule rows pending until finish()) and the
   * rule jobs as JSON text, to hand to Pyodide unparsed (JavaScript would
   * turn 2.0 into 2, which Python rules can tell apart).
   */
  async validate(key: string | null, acquisitionJson: string, schemaJson: string, index: number | null): Promise<{ results: any[]; jobs: string }> {
    await this.start();
    const text = await this.call({ type: 'validate', id: this.callId(), key, acquisitionJson, schemaJson, index });
    return JSON.parse(text);
  }

  /** Result rows with the rule outcomes filled in. */
  async finish(results: any[], outcomes: any[]): Promise<any[]> {
    await this.start();
    const text = await this.call({ type: 'finish', id: this.callId(), resultsJson: JSON.stringify(results), outcomesJson: JSON.stringify(outcomes) });
    return JSON.parse(text);
  }

  /** Whether the WASM workers start (false where WebAssembly workers cannot run). */
  async available(): Promise<boolean> {
    try {
      await this.start();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A field lookup or gradient-file function of the Rust core, in the first
   * worker. Arguments go as JSON values; the result is JSON text. Rejects
   * with the core's error message.
   */
  async core(fn: CoreFunction, ...args: unknown[]): Promise<string> {
    await this.start();
    return this.call({ type: 'core', id: this.callId(), fn, args: args.map((a) => JSON.stringify(a ?? null)) });
  }

  /** Stop the workers (they are started again on the next parse). */
  dispose(): void {
    this.workers.forEach(w => w.terminate());
    this.workers = [];
    this.ready = null;
  }

  /**
   * Parse files (File/Blob read lazily, or bytes already in memory).
   * onProgress gets the number of files done.
   */
  async parse(files: ParseFile[], onProgress?: (done: number, total: number) => void): Promise<ParsedFiles> {
    await this.start();
    const results: string[] = new Array(files.length);
    const fallback = new Map<number, ArrayBuffer>();
    let next = 0;
    let done = 0;
    let batchId = 0;

    const runWorker = (w: Worker) => new Promise<void>((resolve, reject) => {
      const pending = new Map<number, number>(); // batch id -> first file index
      const send = () => {
        if (next >= files.length) {
          w.removeEventListener('message', onMsg);
          resolve();
          return;
        }
        const start = next;
        const batch = files.slice(start, start + BATCH_FILES);
        next += batch.length;
        const id = batchId++;
        pending.set(id, start);
        w.postMessage({ type: 'parse', id, files: batch } satisfies ParseRequest);
      };
      const onMsg = (e: MessageEvent<ParseResponse>) => {
        const msg = e.data;
        if (msg.type === 'error') {
          w.removeEventListener('message', onMsg);
          reject(new Error(msg.message));
          return;
        }
        if (msg.type !== 'result') return;
        const start = pending.get(msg.id);
        if (start === undefined) return;
        pending.delete(msg.id);
        msg.results.forEach((r, i) => { results[start + i] = r; });
        msg.fallback.forEach(f => fallback.set(start + f.index, f.buffer));
        done += msg.results.length;
        onProgress?.(done, files.length);
        send();
      };
      w.addEventListener('message', onMsg);
      send();
    });

    await Promise.all(this.workers.map(runWorker));

    // [name, status, payload]: each result is "[status,payload]".
    const parts: string[] = new Array(files.length);
    for (let i = 0; i < files.length; i++) {
      parts[i] = `[${JSON.stringify(files[i].name)},${results[i].slice(1)}`;
    }
    const fallbackNames: string[] = [];
    const fallbackContents: ArrayBuffer[] = [];
    [...fallback.keys()].sort((a, b) => a - b).forEach(i => {
      fallbackNames.push(files[i].name);
      fallbackContents.push(fallback.get(i)!);
    });
    return { recordsJson: `[${parts.join(',')}]`, fallbackNames, fallbackContents };
  }
}

export const dicomParsePool = new DicomParsePool();

/**
 * Whether the WASM header reader can run here (module workers and
 * WebAssembly). If a worker still fails to start, analyzeDicomFilesForUI
 * falls back to reading whole files.
 */
export async function headerReaderAvailable(): Promise<boolean> {
  return typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined';
}
