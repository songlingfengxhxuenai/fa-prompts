/**
 * Studio JSON API. Pure request → response mapping over the core repository
 * API; transport concerns (Host / Origin / token / body limits) live in
 * server.mjs.
 */
import path from 'node:path';
import {
  FaError,
  openRepo,
  render,
  templateSpecs,
  variables as listVariables,
} from '../../core/src/index.mjs';
import { computeSyncStatus } from './sync-status.mjs';

const PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g;
const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const MAX_IMPORT_PROMPTS = 5000;

const FA_STATUS = {
  INVALID_INPUT: 400,
  VALIDATION_FAILED: 422,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNSAFE_PATH: 403,
  IO_ERROR: 500,
  UNSUPPORTED_TARGET: 400,
};

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function toErrorResponse(error) {
  if (error instanceof ApiError) {
    return {
      status: error.status,
      body: {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      },
    };
  }
  if (error instanceof FaError) {
    return {
      status: FA_STATUS[error.code] ?? 500,
      body: {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      },
    };
  }
  return { status: 500, body: { error: { code: 'INTERNAL', message: '服务器内部错误' } } };
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export function normalizePrefix(prefix) {
  if (prefix === undefined || prefix === null || prefix === '') return 'fa';
  if (typeof prefix !== 'string') {
    throw new FaError('INVALID_INPUT', 'prefix 必须是字符串');
  }
  const value = prefix.trim();
  if (!PREFIX_RE.test(value)) {
    throw new FaError('INVALID_INPUT', 'prefix 需以字母或数字开头，只包含字母、数字、下划线和连字符（最长 32 位）');
  }
  // Keep the caller's exact casing: it is part of every sync path and
  // command name (same rule as CLI resolveSettings / core normalizePrefix).
  return value;
}

export function countChars(text) {
  return Array.from(String(text).replace(/\s+/g, '')).length;
}

export function excerptOf(body, max = 96) {
  const flat = String(body).replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : flat;
}

export function placeholderCounts(body) {
  const counts = {};
  for (const match of String(body).matchAll(PLACEHOLDER_RE)) {
    const name = match[1].split(':', 1)[0].trim();
    if (name === '') continue;
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

export function searchTerms(text, prefix) {
  let trimmed = String(text ?? '').trim();
  const command = /^\/?([a-z0-9_-]+)[:：]/i.exec(trimmed);
  if (command && command[1].toLowerCase() === String(prefix ?? 'fa').toLowerCase()) {
    trimmed = trimmed.slice(command[0].length);
  }
  return trimmed
    .normalize('NFC')
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);
}

function specsOf(record) {
  return templateSpecs(record.body, record.frontmatter.variables);
}

function summarize(record) {
  const specs = specsOf(record);
  return {
    ref: { category: record.ref.category, slug: record.ref.slug },
    title: record.frontmatter.title,
    category: record.frontmatter.category,
    tags: [...record.frontmatter.tags],
    description: record.frontmatter.description,
    pinned: record.frontmatter.pinned,
    relativePath: record.relativePath,
    revision: record.revision,
    variables: listVariables(record.body),
    requiredCount: specs.filter((spec) => spec.required !== false).length,
    charCount: countChars(record.body),
    excerpt: excerptOf(record.body),
  };
}

function promptDetail(record) {
  const counts = placeholderCounts(record.body);
  const specs = specsOf(record);
  return {
    ref: { category: record.ref.category, slug: record.ref.slug },
    frontmatter: {
      title: record.frontmatter.title,
      slug: record.frontmatter.slug,
      category: record.frontmatter.category,
      tags: [...record.frontmatter.tags],
      description: record.frontmatter.description,
      pinned: record.frontmatter.pinned,
      variables: record.frontmatter.variables.map((variable) => ({ ...variable })),
    },
    body: record.body,
    relativePath: record.relativePath,
    revision: record.revision,
    variables: listVariables(record.body),
    specs,
    occurrences: counts,
    merged: Object.keys(counts).filter((name) => counts[name] > 1),
    charCount: countChars(record.body),
  };
}

function pickDocument(raw) {
  if (!isPlainObject(raw)) throw new ApiError(400, 'INVALID_INPUT', 'document 必须是对象');
  const ref = isPlainObject(raw.ref) ? raw.ref : {};
  const fm = isPlainObject(raw.frontmatter) ? raw.frontmatter : {};
  return {
    ref: { category: ref.category, slug: ref.slug },
    frontmatter: {
      title: fm.title,
      slug: fm.slug,
      category: fm.category,
      tags: Array.isArray(fm.tags) ? fm.tags : [],
      description: typeof fm.description === 'string' ? fm.description : '',
      pinned: fm.pinned === true,
      variables: Array.isArray(fm.variables) ? fm.variables : [],
    },
    body: typeof raw.body === 'string' ? raw.body : '',
  };
}

function exportStamp(iso) {
  const date = new Date(iso);
  const valid = Number.isNaN(date.getTime()) ? new Date() : date;
  const pad = (n) => String(n).padStart(2, '0');
  return `${valid.getUTCFullYear()}${pad(valid.getUTCMonth() + 1)}${pad(valid.getUTCDate())}-${pad(valid.getUTCHours())}${pad(valid.getUTCMinutes())}`;
}

export function createApi({ root, prefix = 'fa', home = null, projectRoot, fallbackProjectRoot = null, version = '1.0.0' }) {
  const normalizedPrefix = normalizePrefix(prefix);
  const repoRoot = path.resolve(root);
  const repo = openRepo(repoRoot);

  const handlers = {
    'GET /api/index': async () => {
      const [index, records, validation] = await Promise.all([repo.index(), repo.list(), repo.validate()]);
      return {
        status: 200,
        body: {
          app: { name: 'FA 提示词仓 Studio', version, prefix: normalizedPrefix },
          repo: { root: repoRoot, promptCount: records.length, revision: index.revision },
          categories: index.categories,
          prompts: records.map(summarize),
          ok: validation.ok,
          issues: validation.issues,
        },
      };
    },

    'GET /api/search': async ({ params }) => {
      const q = params.get('q') ?? '';
      const category = params.get('category') ?? '';
      const pinned = params.get('pinned') === '1';
      const limitRaw = params.get('limit');
      let limit;
      if (limitRaw !== null && limitRaw !== '') {
        limit = Number(limitRaw);
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
          throw new ApiError(400, 'INVALID_INPUT', 'limit 必须是 1–500 的整数');
        }
      }
      const query = { text: q, prefix: normalizedPrefix };
      if (category !== '') query.category = category;
      if (pinned) query.pinnedOnly = true;
      if (limit !== undefined) query.limit = limit;

      const started = process.hrtime.bigint();
      const result = await repo.search(query);
      const coreMs = Number(process.hrtime.bigint() - started) / 1e6;

      let items = result.items;
      if (items.length > 0) {
        const records = await repo.list();
        const byPath = new Map(records.map((record) => [record.relativePath, record]));
        items = items.map((summary) => {
          const record = byPath.get(summary.relativePath);
          if (record === undefined) return summary;
          const specs = specsOf(record);
          return {
            ...summary,
            revision: record.revision,
            charCount: countChars(record.body),
            excerpt: excerptOf(record.body),
            requiredCount: specs.filter((spec) => spec.required !== false).length,
          };
        });
      }
      return {
        status: 200,
        body: {
          q,
          category: category === '' ? null : category,
          pinnedOnly: pinned,
          terms: searchTerms(q, normalizedPrefix),
          total: result.total,
          items,
          coreMs: Math.round(coreMs * 10) / 10,
        },
      };
    },

    'GET /api/prompt': async ({ params }) => {
      const record = await repo.read({
        category: params.get('category') ?? '',
        slug: params.get('slug') ?? '',
      });
      return { status: 200, body: { prompt: promptDetail(record) } };
    },

    'POST /api/prompt': async ({ body }) => {
      const document = pickDocument(body.document);
      const result = await repo.write(document, { mode: 'create' });
      return { status: 201, body: result };
    },

    'PUT /api/prompt': async ({ body }) => {
      const expectedRevision = body.expectedRevision;
      if (typeof expectedRevision !== 'string' || expectedRevision === '') {
        throw new ApiError(400, 'INVALID_INPUT', '更新需要 expectedRevision');
      }
      const document = pickDocument(body.document);
      if (isPlainObject(body.ref)) {
        if (body.ref.category !== document.ref.category || body.ref.slug !== document.ref.slug) {
          throw new ApiError(400, 'INVALID_INPUT', 'ref 与 document.ref 不一致');
        }
      }
      const result = await repo.write(document, { mode: 'update', expectedRevision });
      return { status: 200, body: result };
    },

    'DELETE /api/prompt': async ({ body }) => {
      const expectedRevision = body.expectedRevision;
      if (typeof expectedRevision !== 'string' || expectedRevision === '') {
        throw new ApiError(400, 'INVALID_INPUT', '删除需要 expectedRevision');
      }
      if (!isPlainObject(body.ref)) throw new ApiError(400, 'INVALID_INPUT', '删除需要 ref');
      const ref = { category: body.ref.category, slug: body.ref.slug };
      await repo.remove(ref, { expectedRevision });
      return { status: 200, body: { removed: true, ref: { category: ref.category, slug: ref.slug } } };
    },

    'POST /api/specs': async ({ body }) => {
      const text = typeof body.body === 'string' ? body.body : '';
      const rawSpecs = body.variables ?? [];
      const specs = templateSpecs(text, rawSpecs);
      return {
        status: 200,
        body: {
          specs,
          occurrences: placeholderCounts(text),
          variables: listVariables(text),
          charCount: countChars(text),
        },
      };
    },

    'POST /api/render': async ({ body }) => {
      if (typeof body.body !== 'string') {
        throw new ApiError(400, 'INVALID_INPUT', 'body 必须是字符串');
      }
      const rawSpecs = body.variables ?? [];
      const values = body.values ?? {};
      if (!isPlainObject(values)) throw new ApiError(400, 'INVALID_INPUT', 'values 必须是对象');
      for (const [name, value] of Object.entries(values)) {
        if (value !== undefined && value !== null && typeof value !== 'string') {
          throw new ApiError(400, 'INVALID_INPUT', `变量「${name}」的值必须是字符串`);
        }
      }
      const specs = templateSpecs(body.body, rawSpecs);
      const rendered = render(body.body, values, rawSpecs);
      const counts = placeholderCounts(body.body);
      const resolved = specs.map((spec) => {
        const provided = hasOwn(values, spec.name) ? values[spec.name] : undefined;
        const missing = provided === undefined || provided === null;
        const value = missing ? (spec.defaultValue ?? '') : provided;
        return {
          name: spec.name,
          value,
          source: missing ? (spec.defaultValue !== undefined ? 'default' : 'none') : 'input',
          required: spec.required !== false,
          count: counts[spec.name] ?? 0,
        };
      });
      return {
        status: 200,
        body: {
          text: rendered,
          specs,
          resolved,
          replaced: resolved.filter((item) => item.count > 0).length,
          charCount: countChars(rendered),
        },
      };
    },

    'GET /api/sync': async () => ({
      status: 200,
      body: {
        sync: await computeSyncStatus({
          repoRoot,
          prefix: normalizedPrefix,
          home,
          projectRoot,
          fallbackProjectRoot,
        }),
      },
    }),

    'GET /api/export': async () => {
      const bundle = await repo.exportAll();
      return {
        status: 200,
        body: bundle,
        download: `fa-prompts-export-${exportStamp(bundle.exportedAt)}.json`,
      };
    },

    'POST /api/import/preview': async ({ body }) => {
      if (!isPlainObject(body.bundle)) throw new ApiError(400, 'INVALID_INPUT', '缺少 bundle');
      if (Array.isArray(body.bundle.prompts) && body.bundle.prompts.length > MAX_IMPORT_PROMPTS) {
        throw new ApiError(400, 'INVALID_INPUT', `交换包最多支持 ${MAX_IMPORT_PROMPTS} 条提示词`);
      }
      const preview = await repo.previewImport(body.bundle);
      return { status: 200, body: { preview } };
    },

    'POST /api/import/apply': async ({ body }) => {
      if (!isPlainObject(body.bundle)) throw new ApiError(400, 'INVALID_INPUT', '缺少 bundle');
      if (!isPlainObject(body.preview)) throw new ApiError(400, 'INVALID_INPUT', '缺少 preview，请先预览导入');
      const policy = body.conflictPolicy === undefined ? 'skip' : body.conflictPolicy;
      if (policy !== 'skip' && policy !== 'overwrite') {
        throw new ApiError(400, 'INVALID_INPUT', 'conflictPolicy 只接受 skip 或 overwrite');
      }
      const invalid = Array.isArray(body.preview.invalid) ? body.preview.invalid : [];
      if (invalid.length > 0) {
        throw new ApiError(422, 'VALIDATION_FAILED', `导入包包含 ${invalid.length} 处错误，修正后再导入`, { issues: invalid });
      }
      const result = await repo.applyImport(body.bundle, body.preview, { conflictPolicy: policy });
      return { status: 200, body: { result } };
    },
  };

  const knownPaths = new Map();
  for (const key of Object.keys(handlers)) {
    const [method, routePath] = key.split(' ');
    if (!knownPaths.has(routePath)) knownPaths.set(routePath, []);
    knownPaths.get(routePath).push(method);
  }

  async function handle({ method, pathname, params, body }) {
    try {
      const upper = String(method ?? 'GET').toUpperCase();
      const key = `${upper} ${pathname}`;
      const handler = handlers[key];
      if (handler === undefined) {
        const allowed = knownPaths.get(pathname);
        if (allowed !== undefined) {
          return {
            status: 405,
            body: { error: { code: 'METHOD_NOT_ALLOWED', message: `不支持的请求方法：${upper}` } },
            headers: { Allow: [...allowed, 'OPTIONS'].join(', ') },
          };
        }
        return { status: 404, body: { error: { code: 'NOT_FOUND', message: '接口不存在' } } };
      }
      return await handler({ params: params ?? new URLSearchParams(), body: body ?? {} });
    } catch (error) {
      if (!(error instanceof ApiError) && !(error instanceof FaError)) {
        process.stderr.write(`[fa-studio] ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      }
      return toErrorResponse(error);
    }
  }

  return { handle, prefix: normalizedPrefix, repoRoot, repo };
}
