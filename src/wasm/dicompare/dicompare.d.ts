/* tslint:disable */
/* eslint-disable */

/**
 * The result of [`analyze_records`]: `status` 0 with the acquisitions JSON
 * in `text`, 1 with the error message, 2 with why Python must do it.
 */
export class Analysis {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    readonly status: number;
    readonly text: string;
}

/**
 * The acquisition table (what `analyze_dicom_files_for_ui` returns, as
 * JSON) from the records JSON `[[name, status, payload], ...]` that the
 * parse workers produce, files in load order.
 */
export function analyzeRecords(records_json: string, timestamp: string): Analysis;

/**
 * Bytes to read first from a file of this size.
 */
export function firstReadSize(file_size: number): number;

export function loadOne(path: string, data: Uint8Array | number[], file_size: number): string;

/**
 * Bytes to read next after `[3, need]`, having read `have`.
 */
export function nextReadSize(have: number, need: number, file_size: number): number;

export function version(): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_analysis_free: (a: number, b: number) => void;
    readonly analysis_status: (a: number) => number;
    readonly analysis_text: (a: number) => [number, number];
    readonly analyzeRecords: (a: number, b: number, c: number, d: number) => number;
    readonly firstReadSize: (a: number) => number;
    readonly loadOne: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly nextReadSize: (a: number, b: number, c: number) => number;
    readonly version: () => [number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
