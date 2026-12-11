/**
 * DicompareController - DICOM validation with dicompare in the browser.
 *
 * dicompare's WASM core reads the DICOM headers, groups them into
 * acquisitions and validates them (in a worker, dicompare-worker.js, with its
 * WASM file next to it). Python (Pyodide) is loaded only when the schema has
 * rules.
 *
 * Provided by dicompare-web for embedding in third-party tools.
 * See: https://github.com/astewartau/dicompare-web
 *
 * Usage:
 *   import { DicompareController } from 'https://astewartau.github.io/dicompare-web/embed/DicompareController.js';
 *
 *   const controller = new DicompareController({
 *     schemaUrl: 'https://astewartau.github.io/dicompare-web/schemas/QSM_Consensus_Guidelines_v1.0.json',
 *     updateOutput: (msg) => console.log(msg)
 *   });
 *
 *   // Retain DICOM files from a file input
 *   await controller.retainDicomFiles(fileInput.files);
 *
 *   // Run validation with progress
 *   const results = await controller.runValidation((p) => {
 *     console.log(`${p.percentage}% - ${p.currentOperation}`);
 *   });
 *
 *   // Or in two steps, checking only some acquisitions
 *   const acquisitions = await controller.analyze(fileInput.files);
 *   const qsm = acquisitions.filter(a => a.protocolName.includes('QSM'));
 *   const { complianceResults, schema } = await controller.validate(qsm);
 */

// The worker sits next to this module, wherever it is hosted.
const DEFAULT_WORKER_URL = new URL('./dicompare-worker.js', import.meta.url).href;

export class DicompareController {
  /**
   * @param {Object} options
   * @param {string} [options.schemaUrl] - URL or path to the dicompare schema JSON.
   *   Required unless every validate() call passes its own schema.
   * @param {string} [options.workerUrl] - URL to dicompare-worker.js (default: next to this module)
   * @param {string} [options.wasmUrl] - URL of the worker's WASM file (default: the one
   *   built with the worker, next to it)
   * @param {function} [options.updateOutput] - Callback for status messages
   */
  constructor(options = {}) {
    this.schemaUrl = options.schemaUrl || null;
    this.workerUrl = options.workerUrl || DEFAULT_WORKER_URL;
    this.wasmUrl = options.wasmUrl || null;
    this.updateOutput = options.updateOutput || console.log;

    this.worker = null;
    this.initialized = false;
    this.initializationPromise = null;
    this.pendingRequests = new Map();
    this.requestId = 0;

    // Retained DICOM files for validation (only their headers are read)
    this.dicomFiles = []; // Array of { name: string, file: Blob }

    // Acquisition -> the worker's session holding its images (validation
    // checks every image when the session is still kept)
    this._sessionKeys = new WeakMap();

    // Retained diffusion gradient files (.dvs / .bvec / .bval), optional
    this.gradientFiles = []; // Array of { name: string, content: string }

    // Cached results
    this.acquisitions = null;
    this.complianceResults = null;

    // Bundled schema content (loaded on first use)
    this.schemaContent = null;
    // Parsed schema of the last runValidation()
    this.schema = null;

    // { python, dicompare } once the worker has initialized
    this.versions = null;
  }

  /**
   * Store original DICOM files for later validation.
   * Called from DicomController before conversion.
   * @param {File[]} files - Original File objects from file input
   */
  async retainDicomFiles(files) {
    this.dicomFiles = [];
    this.acquisitions = null;
    this.complianceResults = null;

    for (const file of files) {
      this.dicomFiles.push({
        name: file.webkitRelativePath || file._webkitRelativePath || file.name,
        file
      });
    }
    this.updateOutput(`Retained ${this.dicomFiles.length} DICOM files for validation.`);
  }

  /**
   * (Optional) Store diffusion gradient files to attach to the acquisitions
   * before validation. Accepts Siemens .dvs files and/or FSL .bvec/.bval pairs.
   * Diffusion schemas that constrain shell/direction descriptors need these,
   * since the descriptors cannot be recovered from DICOM headers alone.
   * @param {File[]} files - .dvs / .bvec / .bval File objects
   */
  async retainGradientFiles(files) {
    this.gradientFiles = [];
    for (const file of files) {
      const name = file.name || '';
      const lower = name.toLowerCase();
      if (!(lower.endsWith('.dvs') || lower.endsWith('.bvec') || lower.endsWith('.bval'))) continue;
      this.gradientFiles.push({ name, content: await file.text() });
    }
    this.updateOutput(`Retained ${this.gradientFiles.length} diffusion gradient file(s).`);
  }

  /**
   * Check if DICOM files are available for validation.
   */
  hasFiles() {
    return this.dicomFiles.length > 0;
  }

  // --- Worker management ---

  async _createWorker() {
    if (this.worker) return;

    // Fetch the worker script and create a blob URL to avoid cross-origin restrictions
    const response = await fetch(this.workerUrl);
    if (!response.ok) {
      throw new Error(`Failed to load dicompare worker from ${this.workerUrl}`);
    }
    const scriptText = await response.text();
    const blob = new Blob([scriptText], { type: 'application/javascript' });
    const blobUrl = URL.createObjectURL(blob);

    this.worker = new Worker(blobUrl);
    this._workerBlobUrl = blobUrl;
    this.worker.onmessage = this._handleMessage.bind(this);
    this.worker.onerror = (err) => {
      console.error('[DicompareController] Worker error:', err);
    };
  }

  _handleMessage(event) {
    const response = event.data;
    const { id, type } = response;
    const pending = this.pendingRequests.get(id);
    if (!pending) return;

    if (type === 'progress' && pending.onProgress) {
      pending.onProgress(response.payload);
      return;
    }
    if (type === 'success') {
      pending.resolve(response.payload);
      this.pendingRequests.delete(id);
    }
    if (type === 'error') {
      pending.reject(new Error(response.error.message));
      this.pendingRequests.delete(id);
    }
  }

  _sendRequest(request, onProgress) {
    const id = `req_${++this.requestId}_${Date.now()}`;
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject, onProgress });
      this.worker.postMessage({ ...request, id });
    });
  }

  /**
   * Start the worker and its WASM (lazy, only on first call). Python is not
   * loaded here: only when a schema with rules is used.
   */
  async ensureInitialized(onProgress) {
    if (this.initialized) return;
    await this._createWorker();
    if (!this.initializationPromise) {
      // The worker may run from a blob URL: tell it where its WASM is.
      const baseUrl = new URL('.', new URL(this.workerUrl, self.location.href)).href;
      const payload = this.wasmUrl
        ? { wasmUrl: new URL(this.wasmUrl, self.location.href).href }
        : { baseUrl };
      this.initializationPromise = this._sendRequest(
        { type: 'initialize', payload },
        onProgress
      ).catch((err) => {
        // Reset so user can retry
        this.initializationPromise = null;
        throw err;
      });
    }
    const versions = await this.initializationPromise;
    this.versions = {
      python: versions?.pyodide ?? null,
      dicompare: versions?.dicompare ?? null
    };
    this.initialized = true;
  }

  /**
   * dicompare's version and the Python version running in the worker.
   * Initializes the worker first if needed. python is null until Python has
   * been loaded (only schemas with rules load it).
   * @returns {Promise<{ python: string|null, dicompare: string }>}
   */
  async getVersions(onProgress) {
    await this.ensureInitialized(onProgress);
    const versions = await this._sendRequest({ type: 'versions' });
    this.versions = {
      python: versions?.pyodide ?? null,
      dicompare: versions?.dicompare ?? null
    };
    return { ...this.versions };
  }

  /** Whether a schema (JSON text) has rules, which need Python. */
  _schemaHasRules(schemaContent) {
    try {
      const acqs = Object.values(JSON.parse(schemaContent).acquisitions || {});
      return acqs.some((a) => Array.isArray(a?.rules) && a.rules.length > 0);
    } catch {
      return false;
    }
  }

  /** Start loading Python in the background when the schema has rules. */
  async _prefetchRules(schemaContent) {
    try {
      const content = schemaContent ?? (this.schemaUrl ? await this._loadSchema() : null);
      if (content && this._schemaHasRules(content) && !this._rulesRequested) {
        this._rulesRequested = true;
        this._sendRequest({ type: 'initRules' }).catch(() => { this._rulesRequested = false; });
      }
    } catch {
      // Validation loads Python itself if needed.
    }
  }

  /**
   * Check if validation results are already cached.
   */
  hasCachedResults() {
    return this.complianceResults !== null && this.acquisitions !== null;
  }

  /**
   * Get cached results without re-running validation.
   * @returns {{ acquisitions, complianceResults, schema } | null}
   */
  getCachedResults() {
    if (!this.hasCachedResults()) return null;
    return {
      acquisitions: this.acquisitions,
      complianceResults: this.complianceResults,
      schema: this.schema
    };
  }

  // --- Schema loading ---

  /**
   * Fetch and parse the schema at schemaUrl (cached after the first call).
   * @returns {Promise<Object>} The parsed schema
   */
  async loadSchema() {
    return JSON.parse(await this._loadSchema());
  }

  async _loadSchema() {
    if (this.schemaContent) return this.schemaContent;
    if (!this.schemaUrl) {
      throw new Error('No schema: pass schemaUrl to the constructor or a schema to validate()');
    }
    const response = await fetch(this.schemaUrl, { headers: { Accept: 'application/json' } });
    if (!response.ok) {
      throw new Error(`Failed to load schema from ${this.schemaUrl} (HTTP ${response.status})`);
    }
    const text = await response.text();
    const head = text.trimStart();
    if (!head.startsWith('{') && !head.startsWith('[')) {
      // A 200 that isn't JSON usually means the URL 404'd to an SPA/HTML fallback.
      throw new Error(
        `Schema URL "${this.schemaUrl}" did not return JSON ` +
        `(content-type ${response.headers.get('content-type') || 'unknown'}, ` +
        `starts with ${JSON.stringify(head.slice(0, 20))}). Check the schema URL.`
      );
    }
    this.schemaContent = text;
    return this.schemaContent;
  }

  // --- Main validation flow ---

  /**
   * Analyze DICOM files into acquisitions, without validating them.
   * Initializes the worker if needed, and attaches retained diffusion
   * gradient files to the acquisitions.
   * @param {File[]} [files] - DICOM files. If given, they replace the retained
   *   files (as retainDicomFiles); if omitted, the retained files are used.
   * @param {function} [onProgress] - Progress callback({ percentage, currentOperation })
   * @returns {Promise<Object[]>} Acquisitions, each with a protocolName
   */
  async analyze(files, onProgress) {
    if (files) await this.retainDicomFiles(files);
    if (this.dicomFiles.length === 0) {
      throw new Error('No DICOM files available for validation');
    }

    // Start the worker and its WASM (0-10%)
    this.updateOutput('Starting dicompare...');
    await this.ensureInitialized((p) => {
      onProgress?.({
        percentage: Math.round(p.percentage * 0.1),
        currentOperation: p.currentOperation
      });
    });
    // Schema rules need Python: load it while the files are read.
    this._prefetchRules();

    // Analyze files (10-100%): the worker reads only the headers.
    this.updateOutput(`Analyzing ${this.dicomFiles.length} DICOM files...`);
    const inputs = this.dicomFiles.map(f => ({ name: f.name, file: f.file }));

    const analysisResult = await this._sendRequest(
      { type: 'analyzeFiles', payload: { files: inputs } },
      (p) => {
        onProgress?.({
          percentage: 10 + Math.round(p.percentage * 0.9),
          currentOperation: p.currentOperation || 'Analyzing DICOM files...'
        });
      }
    );

    // Extract acquisitions from result
    const raw = analysisResult.acquisitions || analysisResult;
    let acquisitions = typeof raw === 'object' && !Array.isArray(raw)
      ? Object.entries(raw).map(([name, data]) => ({ ...data, protocolName: name }))
      : Array.isArray(raw) ? raw : [];
    const sessionKey = analysisResult.sessionKey || null;

    // Attach diffusion gradient files (if provided) so shell/direction
    // descriptors are present before validation.
    if (this.gradientFiles.length > 0 && acquisitions.length > 0) {
      this.updateOutput(`Attaching ${this.gradientFiles.length} diffusion gradient file(s)...`);
      const gradResult = await this._sendRequest({
        type: 'attachGradientFiles',
        payload: { acquisitions, files: this.gradientFiles }
      });
      if (gradResult && Array.isArray(gradResult.acquisitions)) {
        acquisitions = gradResult.acquisitions;
      }
      if (gradResult && gradResult.unmatched && gradResult.unmatched.length > 0) {
        this.updateOutput(`Note: gradient file(s) not matched to an acquisition: ${gradResult.unmatched.join(', ')}`);
      }
    }

    if (sessionKey) {
      for (const a of acquisitions) this._sessionKeys.set(a, sessionKey);
    }
    this.acquisitions = acquisitions;
    this.complianceResults = null;
    onProgress?.({ percentage: 100, currentOperation: 'Analysis complete' });
    return acquisitions;
  }

  /**
   * Validate acquisitions (from analyze()) against a schema.
   * @param {Object[]} acquisitions - Acquisitions to check, e.g. a subset of analyze()'s result
   * @param {Object} [options]
   * @param {Object|string} [options.schema] - Schema object or JSON string
   *   (default: the schema at schemaUrl)
   * @param {number} [options.schemaAcquisitionIndex=0] - Which schema
   *   acquisition to validate against
   * @param {function} [options.onProgress] - Progress callback({ percentage, currentOperation })
   * @returns {Promise<{ complianceResults, schema }>} One complianceResults
   *   entry per acquisition, in the same order
   */
  async validate(acquisitions, options = {}) {
    const { schemaAcquisitionIndex = 0, onProgress } = options;
    await this.ensureInitialized();

    let schemaContent;
    if (options.schema === undefined || options.schema === null) {
      schemaContent = await this._loadSchema();
    } else {
      schemaContent = typeof options.schema === 'string'
        ? options.schema
        : JSON.stringify(options.schema);
    }
    const schema = JSON.parse(schemaContent);
    const schemaName = schema.name || 'protocol schema';
    this._prefetchRules(schemaContent);

    this.updateOutput(`Validating against ${schemaName}...`);
    onProgress?.({ percentage: 0, currentOperation: `Validating against ${schemaName}...` });

    const complianceResults = [];
    for (let i = 0; i < acquisitions.length; i++) {
      const acq = acquisitions[i];
      const acquisitionName = acq.protocolName || `Acquisition ${i + 1}`;
      onProgress?.({
        percentage: Math.round(((i + 1) / acquisitions.length) * 100),
        currentOperation: `Validating ${acquisitionName}...`
      });

      try {
        const results = await this._sendRequest({
          type: 'validateAcquisition',
          payload: {
            acquisition: acq,
            schemaContent,
            acquisitionIndex: schemaAcquisitionIndex,
            sessionKey: this._sessionKeys.get(acq) || null
          }
        }, (p) => {
          if (p?.currentOperation) this.updateOutput(p.currentOperation);
          onProgress?.({
            percentage: Math.round((i / acquisitions.length) * 100),
            currentOperation: p?.currentOperation || `Validating ${acquisitionName}...`
          });
        });
        complianceResults.push({
          acquisitionName,
          results: Array.isArray(results) ? results : []
        });
      } catch (err) {
        console.error(`Validation error for ${acquisitionName}:`, err);
        complianceResults.push({ acquisitionName, results: [], error: err.message });
      }
    }

    return { complianceResults, schema };
  }

  /**
   * Run the full validation pipeline:
   * 1. Start the worker (if needed)
   * 2. Analyze DICOM files -> acquisitions
   * 3. Validate each acquisition (or the chosen ones) against the schema
   * @param {function} [onProgress] - Progress callback({ percentage, currentOperation })
   * @param {Object} [options]
   * @param {string[]|function} [options.acquisitions] - Check only these
   *   acquisitions: a list of protocol names, or a predicate (acquisition) => boolean
   * @param {Object|string} [options.schema] - As for validate()
   * @param {number} [options.schemaAcquisitionIndex=0] - As for validate()
   * @returns {Promise<{ acquisitions, complianceResults, schema }>} acquisitions
   *   holds only the checked acquisitions, matching complianceResults
   */
  async runValidation(onProgress, options = {}) {
    // Analyze (0-70%)
    const all = await this.analyze(undefined, (p) => {
      onProgress?.({
        percentage: Math.round(p.percentage * 0.7),
        currentOperation: p.currentOperation
      });
    });

    const filter = options.acquisitions;
    const selected = !filter ? all
      : typeof filter === 'function' ? all.filter(filter)
      : all.filter(a => filter.includes(a.protocolName));

    // Validate (70-100%)
    const { complianceResults, schema } = await this.validate(selected, {
      schema: options.schema,
      schemaAcquisitionIndex: options.schemaAcquisitionIndex,
      onProgress: (p) => {
        onProgress?.({
          percentage: 70 + Math.round(p.percentage * 0.3),
          currentOperation: p.currentOperation
        });
      }
    });

    this.acquisitions = selected;
    this.complianceResults = complianceResults;
    this.schema = schema;

    onProgress?.({ percentage: 100, currentOperation: 'Complete' });
    this.updateOutput('dicompare validation complete.');

    return { acquisitions: selected, complianceResults, schema };
  }

  /**
   * Clear retained files and cached results.
   */
  clearFiles() {
    this.dicomFiles = [];
    this.gradientFiles = [];
    this.acquisitions = null;
    this.complianceResults = null;
  }

  /**
   * Terminate the worker and clean up.
   */
  terminate() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
      this.initialized = false;
      this.initializationPromise = null;
      this.versions = null;
      this._rulesRequested = false;
      this.pendingRequests.clear();
    }
    if (this._workerBlobUrl) {
      URL.revokeObjectURL(this._workerBlobUrl);
      this._workerBlobUrl = null;
    }
  }
}
