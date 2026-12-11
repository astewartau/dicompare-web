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
 * A session's images (every field) for validation.
 */
export class Session {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Acquisition names as the web app shows them.
     */
    acquisitionNames(): string[];
    /**
     * Whether this session holds the acquisition the web app shows under this name.
     */
    has(name: string): boolean;
    /**
     * From the parse workers' records JSON. Throws when the session needs
     * Python (a file only the Python reader reads, or grouping it alone does).
     */
    constructor(records_json: string);
    /**
     * Validates the web app's acquisition (by protocolName) against a schema
     * acquisition; falls back to the acquisition's own rows when this
     * session does not hold it.
     */
    validate(ui_acquisition_json: string, schema_json: string, index?: number | null): string;
}

/**
 * The acquisition table (what `analyze_dicom_files_for_ui` returns, as
 * JSON) from the records JSON `[[name, status, payload], ...]` that the
 * parse workers produce, files in load order.
 */
export function analyzeRecords(records_json: string, timestamp: string): Analysis;

/**
 * Binds gradient files (`[{name, content}]`) to the acquisitions they
 * describe: `{"acquisitions", "bound", "unmatched"}`.
 */
export function attachGradientFiles(acquisitions_json: string, files_json: string): string;

/**
 * The test-DICOM generator's field categories:
 * `{"standardFields", "handledFields", "unhandledFields", "unhandledFieldWarnings"}`.
 */
export function categorizeFields(fields_json: string, test_data_json: string): string;

/**
 * `get_tag_info(fieldOrTag)` as JSON: `{"tag", "name", "type", "fieldType"}`.
 */
export function fieldInfo(field_or_tag: string): string;

/**
 * Result rows with the rule outcomes (from rules_host.run_jobs) filled in.
 */
export function finishResults(results_json: string, outcomes_json: string): string;

/**
 * Bytes to read first from a file of this size.
 */
export function firstReadSize(file_size: number): number;

/**
 * Test DICOMs from schema test data (`generate_test_dicoms_from_schema`):
 * the ZIP bytes. Throws an Error saying what is wrong when the input cannot
 * be made into files.
 */
export function generateTestDicoms(test_data_json: string, fields_json: string, acquisition_info_json: string): Uint8Array;

/**
 * Diffusion descriptors from a gradient file (`{"dvs": text}` or
 * `{"bvec": text, "bval": text}`) as derived fields: `{"fields": [...]}`.
 */
export function loadGradientFile(files_json: string, b_max?: number | null): string;

export function loadOne(path: string, data: Uint8Array | number[], file_size: number): string;

/**
 * Bytes to read next after `[3, need]`, having read `have`.
 */
export function nextReadSize(have: number, need: number, file_size: number): number;

/**
 * `search_dicom_dictionary(query, limit)` as JSON.
 */
export function searchFields(query: string, limit: number): string;

/**
 * Validation for an acquisition without images (rows from its table).
 */
export function validateRows(ui_acquisition_json: string, schema_json: string, index?: number | null): string;

export function version(): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_analysis_free: (a: number, b: number) => void;
    readonly __wbg_session_free: (a: number, b: number) => void;
    readonly analysis_status: (a: number) => number;
    readonly analysis_text: (a: number) => [number, number];
    readonly analyzeRecords: (a: number, b: number, c: number, d: number) => number;
    readonly attachGradientFiles: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly categorizeFields: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly fieldInfo: (a: number, b: number) => [number, number];
    readonly finishResults: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly firstReadSize: (a: number) => number;
    readonly generateTestDicoms: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly loadGradientFile: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly loadOne: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly nextReadSize: (a: number, b: number, c: number) => number;
    readonly searchFields: (a: number, b: number, c: number) => [number, number];
    readonly session_acquisitionNames: (a: number) => [number, number];
    readonly session_has: (a: number, b: number, c: number) => number;
    readonly session_new: (a: number, b: number) => [number, number, number];
    readonly session_validate: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly validateRows: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly version: () => [number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __externref_drop_slice: (a: number, b: number) => void;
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
