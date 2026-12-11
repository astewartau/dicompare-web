/**
 * Type definitions for Web Worker communication
 * Main thread ↔ Pyodide Worker message passing
 */

export type RequestId = string;

// Progress information sent from worker
export interface ProgressPayload {
  percentage: number;
  currentOperation: string;
  totalFiles?: number;
  totalProcessed?: number;
}

// Request types (main → worker)
export type WorkerRequest =
  | { id: RequestId; type: 'initialize'; payload?: undefined }
  | { id: RequestId; type: 'analyzeRecords'; payload: { recordsJson: string } }
  | { id: RequestId; type: 'initRules'; payload?: undefined }
  | { id: RequestId; type: 'runRules'; payload: { jobsJson: string } }
  | { id: RequestId; type: 'loadProtocolFile'; payload: { fileContent: ArrayBuffer; fileName: string; fileType: string } }
  | { id: RequestId; type: 'runPython'; payload: { code: string } };

// Response types (worker → main)
export type WorkerResponse =
  | { id: RequestId; type: 'success'; payload: any }
  | { id: RequestId; type: 'error'; error: { message: string; stack?: string } }
  | { id: RequestId; type: 'progress'; payload: ProgressPayload }
  | { type: 'ready'; payload: { pyodideVersion: string; dicompareVersion: string; supportsRecords?: boolean } };

// Pending request tracking
export interface PendingRequest<T = any> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  onProgress?: (progress: ProgressPayload) => void;
  /** Inactivity-timeout handle; reset on every message for this request. */
  timer?: ReturnType<typeof setTimeout>;
  /** Reject if no message arrives for this many ms (silence, not total time). */
  inactivityTimeoutMs?: number;
}
