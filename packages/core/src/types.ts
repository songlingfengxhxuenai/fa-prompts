/**
 * Shared data contracts for the FA prompt repository.
 * Runtime implementation lives in ./index.mjs; this file documents the shapes.
 */

export type FaErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'VALIDATION_FAILED'
  | 'IO_ERROR'
  | 'UNSAFE_PATH'
  | 'UNSUPPORTED_TARGET'
  | 'NOT_IMPLEMENTED';

export interface PromptRef {
  category: string;
  slug: string;
}

export interface PromptVariableSpec {
  name: string;
  label?: string;
  description?: string;
  required?: boolean;
  defaultValue?: string;
}

/**
 * YAML frontmatter contract for one Markdown prompt file.
 * Files live under <repository>/<category>/<slug>.md.
 */
export interface PromptFrontmatter {
  title: string;
  slug: string;
  category: string;
  tags: string[];
  description: string;
  pinned: boolean;
  variables: PromptVariableSpec[];
}

export interface PromptDocument {
  ref: PromptRef;
  frontmatter: PromptFrontmatter;
  body: string;
  relativePath: string;
}

/** A document read from storage with the version token used for update/delete checks. */
export interface PromptRecord extends PromptDocument {
  revision: string;
}

export interface PromptSummary {
  ref: PromptRef;
  title: string;
  category: string;
  tags: string[];
  description: string;
  pinned: boolean;
  relativePath: string;
  variables: string[];
}

export interface CategorySummary {
  name: string;
  promptCount: number;
  pinnedCount: number;
}

export interface RepositoryIndex {
  revision: string;
  categories: CategorySummary[];
  prompts: PromptSummary[];
}

export interface PromptQuery {
  prefix?: string;
  text?: string;
  category?: string;
  tags?: string[];
  pinnedOnly?: boolean;
  limit?: number;
}

export interface PromptSearchResult {
  items: PromptSummary[];
  total: number;
}

/** New prompts must be created exclusively; edits must match the revision that was read. */
export type PromptWriteOptions =
  | { mode: 'create' }
  | { mode: 'update'; expectedRevision: string };

export interface PromptRemoveOptions {
  expectedRevision: string;
}

export interface PromptWriteResult {
  ref: PromptRef;
  relativePath: string;
  revision: string;
  created: boolean;
}

/** Low-level storage boundary: core file operations go through an adapter. */
export interface StoredTextFile {
  relativePath: string;
  content: string;
  revision: string;
}

export interface StorageWriteResult {
  relativePath: string;
  revision: string;
}

export interface ValidationIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  path?: string;
  field?: string;
}

export interface ValidationReport {
  ok: boolean;
  promptCount: number;
  issues: ValidationIssue[];
}

export const FA_EXPORT_FORMAT = 'fa-prompts-export' as const;
export const FA_EXPORT_VERSION = 1 as const;

export interface FaExportBundle {
  format: typeof FA_EXPORT_FORMAT;
  version: typeof FA_EXPORT_VERSION;
  exportedAt: string;
  prompts: PromptDocument[];
}

export type ImportConflictPolicy = 'skip' | 'overwrite' | 'error';

export interface ImportConflict {
  ref: PromptRef;
  existingPath: string;
  incomingPath: string;
  resolution: 'skip' | 'overwrite' | 'conflict';
}

export interface ImportPreview {
  bundleFormat: typeof FA_EXPORT_FORMAT;
  bundleVersion: typeof FA_EXPORT_VERSION;
  /** Snapshot the preview was computed against; applyImport must recheck it. */
  snapshotRevision: string;
  additions: PromptRef[];
  duplicates: PromptRef[];
  conflicts: ImportConflict[];
  invalid: ValidationIssue[];
}

export interface ImportApplyOptions {
  /** Default is "skip": existing prompts are kept unless the caller opts in. */
  conflictPolicy?: ImportConflictPolicy;
}

export interface ImportResult {
  imported: PromptRef[];
  skipped: PromptRef[];
  overwritten: PromptRef[];
  conflicts: PromptRef[];
}

export interface RepoStatus {
  repositoryPath: string;
  promptCount: number;
  revision: string;
}

/** Runtime exports of packages/core/src/index.mjs for template text. */
export interface PromptTemplateApi {
  /** Deduplicated placeholder names in first-appearance order. */
  variables(body: string): string[];
  templateSpecs(body: string, specs?: PromptVariableSpec[] | { variables: PromptVariableSpec[] }): PromptVariableSpec[];
  /**
   * Single-pass {{变量}} substitution. Missing or whitespace-only required
   * variables throw FaError('VALIDATION_FAILED'). Values are literal text.
   */
  render(
    body: string,
    values: Readonly<Record<string, string>>,
    specs?: PromptVariableSpec[] | { variables: PromptVariableSpec[] },
  ): string;
}

export type SyncTarget = 'claude' | 'codex' | 'cursor' | 'skill' | 'opencode' | 'gemini' | 'openwebui';

export type SyncAction = 'create' | 'update' | 'unchanged' | 'remove' | 'conflict';

export interface SyncPlanRequest {
  target: SyncTarget;
  repositoryRoot: string;
  /**
   * Explicit destination root. Callers resolve real user command directories only
   * after confirmation; tests must pass an isolated directory and never fall back
   * to the real HOME.
   */
  destinationRoot: string;
  dryRun?: boolean;
  clean?: boolean;
  allManaged?: boolean;
  prefix?: string;
  home?: string;
  projectRoot?: string;
}

export interface SyncEntry {
  ref: PromptRef;
  sourcePath: string;
  destinationPath: string;
  action: SyncAction;
  sourceDigest?: string;
  previousDigest?: string;
  reason?: string;
}

export interface SyncPlan {
  target: SyncTarget;
  repositoryRoot: string;
  destinationRoot: string;
  dryRun: boolean;
  clean: boolean;
  allManaged: boolean;
  prefix: string;
  entries: SyncEntry[];
}

export interface SyncResult {
  target: SyncTarget;
  destinationRoot: string;
  dryRun: boolean;
  applied: boolean;
  entries: SyncEntry[];
}
