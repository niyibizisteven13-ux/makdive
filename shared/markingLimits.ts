/** One contract for scanner, upload API and marking workers. */
/** No policy ceiling: students, pages per script and pages per exam are not capped. The server reads a few pages at a time, so memory stays flat. */
export const UNLIMITED = Number.MAX_SAFE_INTEGER;
export const DEFAULT_MARKING_LIMITS = {
  maxCandidates: UNLIMITED,
  maxPagesPerPaper: UNLIMITED,
  maxBatchPages: UNLIMITED,
  // Only the size of a single upload has a ceiling, and it is a safety net for the disk and the reader's memory, not a policy: 2 GB a file.
  // Uploads are streamed to disk. Set MAX_UPLOAD_MB and FILE_STORE_MAX_MB to change it.
  maxFileBytes: 2048 * 1024 * 1024,
  maxUploadBytes: 4096 * 1024 * 1024,
  previewMaxSide: 1800,
  originalMaxSide: 4000,
};
export type MarkingLimits = typeof DEFAULT_MARKING_LIMITS;
