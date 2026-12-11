import { useState, useCallback } from 'react';
import { Acquisition, DicomField } from '../types';
import { ProcessingProgress } from '../contexts/WorkspaceContext';
import { dicompareWorkerAPI as dicompareAPI } from '../services/DicompareWorkerAPI';
import { collectDicomInputs } from '../utils/fileUploadUtils';
import { filesToFileList } from '../utils/workspaceHelpers';
import { FileHandleManager, ManagedFileHandle } from '../utils/fileHandleManager';
import { dicomFileCache } from '../utils/dicomFileCache';

export type ProcessingTarget = 'schema' | 'data' | 'addNew' | null;

export interface ProcessingResult {
  acquisitions: Acquisition[];
  dicomFileBatchId?: string;
}

export interface UseFileProcessingReturn {
  isProcessing: boolean;
  processingTarget: ProcessingTarget;
  processingProgress: ProcessingProgress | null;
  processingError: string | null;
  processFiles: (files: FileList, target: ProcessingTarget) => Promise<ProcessingResult>;
  processFileHandles: (manager: FileHandleManager, target: ProcessingTarget) => Promise<ProcessingResult>;
  clearError: () => void;
}

export type ProtocolFileType = 'pro' | 'exar1' | 'examcard' | 'lxprotocol' | 'printprot';

/**
 * Detect protocol file type from filename.
 *
 * Note: `.xml` and `.txt` are treated as Siemens "MR print protocol" candidates
 * here (they are never DICOM). The actual format is confirmed by sniffing the
 * file content in `refineProtocolFileType`, which also re-routes an ExamCard
 * that happens to carry an `.xml` extension.
 */
export function getProtocolFileType(fileName: string): ProtocolFileType | null {
  const lowerName = fileName.toLowerCase();
  if (lowerName.endsWith('.pro')) return 'pro';
  if (lowerName.endsWith('.exar1')) return 'exar1';
  if (lowerName.endsWith('.examcard')) return 'examcard';
  if (lowerName === 'lxprotocol') return 'lxprotocol';
  if (lowerName.endsWith('.xml') || lowerName.endsWith('.txt')) return 'printprot';
  return null;
}

/**
 * Refine a name-based protocol type using the file's content. Disambiguates the
 * XML formats: a Philips ExamCard is SOAP-enveloped, a Siemens print protocol
 * has a <PrintProtocol>/<PrintOut> root. Returns null if the content does not
 * look like a recognised protocol (so a stray .xml/.txt is ignored).
 */
function refineProtocolFileType(
  fileType: ProtocolFileType,
  content: Uint8Array
): ProtocolFileType | null {
  if (fileType !== 'printprot') return fileType;

  const head = new TextDecoder('utf-8', { fatal: false })
    .decode(content.subarray(0, 2048));

  if (head.includes('SOAP-ENV:Envelope') || head.includes('ExamCards.ECModel')) {
    return 'examcard';
  }
  if (head.includes('<PrintProtocol') || head.includes('<PrintOut')) {
    return 'printprot'; // Siemens print-protocol XML
  }
  // TXT print protocol: scanner header + Siemens protocol path line.
  if (head.includes('MAGNETOM') || /\\\\USER\\/.test(head)) {
    return 'printprot';
  }
  return null;
}

export type GradientFileType = 'dvs' | 'bvec' | 'bval';

/** Detect a diffusion gradient file by extension. Never a DICOM. */
export function getGradientFileType(fileName: string): GradientFileType | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.dvs')) return 'dvs';
  if (lower.endsWith('.bvec')) return 'bvec';
  if (lower.endsWith('.bval')) return 'bval';
  return null;
}

/** Read gradient files into {name, content} for the pip binder. */
async function gradientFilesToPayload(files: File[]): Promise<Array<{ name: string; content: string }>> {
  return Promise.all(files.map(async (f) => ({ name: f.name, content: await f.text() })));
}

/**
 * Bind diffusion gradient files (.dvs / .bvec+.bval) to the acquisitions they
 * describe, deriving and merging shell/direction descriptors. All matching and
 * derivation happens in the dicompare pip package (attach_gradient_files_to_
 * acquisitions), so the web app, embed, and CLI share one implementation.
 *
 * Returns one entry per successfully bound acquisition with its updated field
 * list (the caller applies it). Does not mutate the inputs.
 */
export async function computeGradientBindings(
  acquisitions: Acquisition[],
  gradientFiles: File[]
): Promise<Array<{ acquisition: Acquisition; fields: DicomField[] }>> {
  if (gradientFiles.length === 0 || acquisitions.length === 0) return [];

  const files = await gradientFilesToPayload(gradientFiles);
  const { acquisitions: updated, bound, unmatched } = await dicompareAPI.attachGradientFiles(acquisitions, files);

  if (unmatched.length > 0) {
    console.warn(`[useFileProcessing] Gradient file(s) matched no acquisition: ${unmatched.join(', ')}`);
  }

  const fieldsById = new Map(updated.map((a) => [a.id, a.acquisitionFields as DicomField[]]));
  const seen = new Set<any>();
  const results: Array<{ acquisition: Acquisition; fields: DicomField[] }> = [];
  for (const b of bound) {
    if (seen.has(b.id)) continue;
    seen.add(b.id);
    const original = acquisitions.find((a) => a.id === b.id);
    const fields = fieldsById.get(b.id);
    if (original && fields) results.push({ acquisition: original, fields });
  }
  return results;
}

/**
 * Bind gradient files to freshly-parsed acquisitions in place (used during the
 * drop-together upload flow, before the acquisitions enter React state).
 */
async function bindGradientFiles(
  acquisitions: Acquisition[],
  gradientFiles: File[]
): Promise<void> {
  const bindings = await computeGradientBindings(acquisitions, gradientFiles);
  for (const { acquisition, fields } of bindings) {
    acquisition.acquisitionFields = fields;
  }
}

/**
 * Derive descriptors for a SINGLE, known acquisition from picked gradient files
 * (a .dvs, or a .bvec + .bval pair). Returns the acquisition's updated field
 * list (descriptors merged in). Used by the per-acquisition drop zone; throws a
 * user-facing message when nothing could be bound.
 */
export async function deriveGradientDescriptorFields(
  acquisition: Acquisition,
  gradientFiles: File[]
): Promise<DicomField[]> {
  const files = await gradientFilesToPayload(gradientFiles);
  const { acquisitions: updated, bound } = await dicompareAPI.attachGradientFiles([acquisition], files);
  if (bound.length > 0 && updated[0]?.acquisitionFields) {
    return updated[0].acquisitionFields as DicomField[];
  }
  const hasDvs = gradientFiles.some((f) => getGradientFileType(f.name) === 'dvs');
  const hasBvec = gradientFiles.some((f) => getGradientFileType(f.name) === 'bvec');
  const hasBval = gradientFiles.some((f) => getGradientFileType(f.name) === 'bval');
  if (hasDvs) {
    throw new Error('Could not interpret the .dvs file. This acquisition needs a DiffusionBValue; attach a .bvec/.bval pair instead.');
  }
  if (hasBvec !== hasBval) {
    throw new Error('Provide a matching .bvec and .bval pair.');
  }
  throw new Error('Provide a .dvs file, or a matching .bvec and .bval pair.');
}

/**
 * Hook for processing DICOM and protocol files with progress tracking.
 * Consolidates duplicate file processing logic from WorkspaceContext.
 */
export function useFileProcessing(): UseFileProcessingReturn {
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingTarget, setProcessingTarget] = useState<ProcessingTarget>(null);
  const [processingProgress, setProcessingProgress] = useState<ProcessingProgress | null>(null);
  const [processingError, setProcessingError] = useState<string | null>(null);

  const clearError = useCallback(() => {
    setProcessingError(null);
  }, []);

  /**
   * Process a batch of files (DICOM or protocol) and return acquisitions.
   */
  const processFiles = useCallback(async (
    files: FileList,
    target: ProcessingTarget
  ): Promise<ProcessingResult> => {
    setIsProcessing(true);
    setProcessingTarget(target);
    setProcessingError(null);
    setProcessingProgress({
      currentFile: 0,
      totalFiles: files.length,
      currentOperation: 'Initializing...',
      percentage: 0
    });

    try {
      const fileArray = Array.from(files);
      const gradientFiles = fileArray.filter(f => getGradientFileType(f.name) !== null);
      const protocolFiles = fileArray.filter(f => getGradientFileType(f.name) === null && getProtocolFileType(f.name) !== null);
      const dicomFiles = fileArray.filter(f => getGradientFileType(f.name) === null && getProtocolFileType(f.name) === null);

      const acquisitions: Acquisition[] = [];
      let dicomFileBatchId: string | undefined;

      // Cache DICOM File objects for later visualization
      if (dicomFiles.length > 0) {
        dicomFileBatchId = `batch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        dicomFileCache.set(dicomFileBatchId, [...dicomFiles]);
      }

      // Process protocol files
      if (protocolFiles.length > 0) {
        setProcessingProgress(prev => ({
          ...prev!,
          currentOperation: 'Processing protocol files...',
          percentage: 10
        }));

        for (const file of protocolFiles) {
          const nameType = getProtocolFileType(file.name)!;
          const fileContent = await file.arrayBuffer();
          const uint8Content = new Uint8Array(fileContent);

          // Confirm/disambiguate the format from content (e.g. .xml could be an
          // ExamCard or a Siemens print protocol). Skip unrecognised .xml/.txt.
          const fileType = refineProtocolFileType(nameType, uint8Content);
          if (fileType === null) {
            console.warn(`[useFileProcessing] Skipping unrecognised protocol file: ${file.name}`);
            continue;
          }

          let result: Acquisition[] = [];
          if (fileType === 'pro') {
            const proResult = await dicompareAPI.loadProFile(uint8Content, file.name);
            result = [proResult];
          } else if (fileType === 'exar1') {
            result = await dicompareAPI.loadExarFile(uint8Content, file.name);
          } else if (fileType === 'examcard') {
            result = await dicompareAPI.loadExamCardFile(uint8Content, file.name);
          } else if (fileType === 'lxprotocol') {
            result = await dicompareAPI.loadLxProtocolFile(uint8Content, file.name);
          } else if (fileType === 'printprot') {
            result = await dicompareAPI.loadPrintProtFile(uint8Content, file.name);
          }

          acquisitions.push(...result);
        }
      }

      // Process DICOM files
      if (dicomFiles.length > 0) {
        // Only file headers are read (in WASM workers); see analyzeDicomFilesForUI.
        const dicomInputs = await collectDicomInputs(filesToFileList(dicomFiles));

        const result = await dicompareAPI.analyzeDicomFilesForUI(dicomInputs, (progress) => {
          setProcessingProgress({
            currentFile: progress.currentFile,
            totalFiles: progress.totalFiles,
            currentOperation: progress.currentOperation,
            percentage: progress.percentage
          });
        });

        acquisitions.push(...(result || []));
      }

      // Bind any diffusion gradient files to the acquisitions they describe,
      // deriving descriptor fields. Done last, once all acquisitions exist.
      if (gradientFiles.length > 0 && acquisitions.length > 0) {
        setProcessingProgress(prev => ({
          ...prev!,
          currentOperation: 'Deriving diffusion gradient descriptors...',
          percentage: 95
        }));
        await bindGradientFiles(acquisitions, gradientFiles);
      } else if (gradientFiles.length > 0) {
        console.warn('[useFileProcessing] Gradient file(s) dropped without a protocol/DICOM acquisition to attach to; ignored');
      }

      return { acquisitions, dicomFileBatchId };
    } catch (error) {
      console.error('Failed to process files:', error);
      setProcessingError(error instanceof Error ? error.message : 'Unknown error occurred');
      return { acquisitions: [] };
    } finally {
      setIsProcessing(false);
      setProcessingTarget(null);
      setProcessingProgress(null);
    }
  }, []);

  /**
   * Process files using File System Access API handles (for large datasets).
   * Only file headers are read (WASM workers), so no batching is needed
   * whatever the total size.
   */
  const processFileHandles = useCallback(async (
    manager: FileHandleManager,
    target: ProcessingTarget
  ): Promise<ProcessingResult> => {
    setIsProcessing(true);
    setProcessingTarget(target);
    setProcessingError(null);

    const handles = manager.getDicomHandles();
    const totalFiles = handles.length;

    // Cache File objects from handles for later visualization
    let dicomFileBatchId: string | undefined;
    if (handles.length > 0) {
      dicomFileBatchId = `batch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      try {
        const fileObjects = await Promise.all(
          handles.map(h => h.handle.getFile())
        );
        dicomFileCache.set(dicomFileBatchId, fileObjects);
      } catch (error) {
        console.warn('Failed to cache File objects from handles:', error);
        dicomFileBatchId = undefined;
      }
    }

    const acquisitions = await processAllHeaders(handles, totalFiles);
    return { acquisitions, dicomFileBatchId };
  }, []);

  // Helper: analyze from file handles reading only headers (any dataset size)
  const processAllHeaders = async (
    handles: ManagedFileHandle[],
    totalFiles: number
  ): Promise<Acquisition[]> => {
    setProcessingProgress({
      currentFile: 0,
      totalFiles,
      currentOperation: 'Reading DICOM headers...',
      percentage: 0
    });
    try {
      const inputs = await Promise.all(
        handles.map(async (h) => ({ name: h.path, file: await h.handle.getFile() }))
      );
      const result = await dicompareAPI.analyzeDicomFilesForUI(inputs, (progress) => {
        setProcessingProgress({
          currentFile: progress.currentFile,
          totalFiles: progress.totalFiles,
          currentOperation: progress.currentOperation,
          percentage: progress.percentage
        });
      });
      return result || [];
    } catch (error) {
      console.error('Failed to process files:', error);
      setProcessingError(error instanceof Error ? error.message : 'Unknown error occurred');
      return [];
    } finally {
      setIsProcessing(false);
      setProcessingTarget(null);
      setProcessingProgress(null);
    }
  };

  return {
    isProcessing,
    processingTarget,
    processingProgress,
    processingError,
    processFiles,
    processFileHandles,
    clearError,
  };
}
