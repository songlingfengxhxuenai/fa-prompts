import { createHash } from 'node:crypto';
import { openRepo, render, templateSpecs } from '../../core/src/index.mjs';
import { McpError, invalidParams } from './errors.mjs';
import { decodePromptName, encodePromptName } from './names.mjs';
import { JSON_RPC_ERROR_CODES, PROMPT_PAGE_SIZE } from './protocol.mjs';

const CURSOR_VERSION = 1;
const MAX_CURSOR_LENGTH = 1024;

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rawVariableSpecs(record) {
  return Array.isArray(record?.frontmatter?.variables) ? record.frontmatter.variables : [];
}

/**
 * Resolved template variable table for one prompt, in first-occurrence body
 * order, via core templateSpecs(): merges inline defaults ({{变量:默认值}}),
 * DATE (UTC current date), and explicit frontmatter declarations. Inline
 * defaults win over YAML; anything with a default is optional.
 *
 * Each entry: { name, required, defaultValue?, label?, description? }.
 *
 * @param {any} record
 * @returns {{ name: string, required: boolean, defaultValue?: string, label?: string, description?: string }[]}
 */
export function promptSpecs(record) {
  const body = typeof record?.body === 'string' ? record.body : '';
  let specs;
  try {
    specs = templateSpecs(body, rawVariableSpecs(record));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new McpError('INTERNAL', `无法解析模板变量：${message}`, {
      rpcCode: JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
      cause: error,
    });
  }
  if (!Array.isArray(specs)) {
    throw new McpError('INTERNAL', 'core templateSpecs() did not return an array', {
      rpcCode: JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
    });
  }
  return specs.filter((spec) => isRecord(spec) && typeof spec.name === 'string' && spec.name.length > 0);
}

function describeArgument(spec, index) {
  const required = spec.required !== false;
  let description = spec.name;
  if (typeof spec.label === 'string' && spec.label.length > 0 && spec.label !== spec.name) {
    description = `${spec.label}（${spec.name}）`;
  }
  if (typeof spec.description === 'string' && spec.description.length > 0) {
    description += `：${spec.description}`;
  }
  if (typeof spec.defaultValue === 'string') {
    description += spec.defaultValue.length > 0 ? `（默认值：${spec.defaultValue}）` : '（默认值：空字符串）';
  }
  if (!required) {
    description += '（可选）';
  }
  return {
    name: `arg_${index}`,
    description,
    required,
  };
}

/**
 * Build the MCP argument list for one prompt.
 * Argument names are positional ASCII identifiers (arg_0, arg_1, ...); the
 * Chinese variable name, its description, default and optionality go into the
 * argument description.
 *
 * @param {any} record
 * @returns {{ name: string, description: string, required: boolean }[]}
 */
export function buildPromptArguments(record) {
  return promptSpecs(record).map(describeArgument);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Public (structured) argument table for tools: one row per positional arg.
 *
 * @param {any} record
 */
export function promptArgumentTable(record) {
  return promptSpecs(record).map((spec, index) => {
    const row = { name: `arg_${index}`, variable: spec.name, required: spec.required !== false };
    if (typeof spec.label === 'string') row.label = spec.label;
    if (typeof spec.description === 'string') row.description = spec.description;
    if (typeof spec.defaultValue === 'string') row.defaultValue = spec.defaultValue;
    return row;
  });
}

/**
 * Convert one PromptRecord into an MCP Prompt definition.
 *
 * @param {any} record
 * @returns {{ name: string, title: string, description: string, arguments: { name: string, description: string, required: boolean }[] }}
 */
export function describePrompt(record) {
  const frontmatter = record?.frontmatter ?? {};
  const title = typeof frontmatter.title === 'string' && frontmatter.title.length > 0
    ? frontmatter.title
    : String(record?.ref?.slug ?? '');
  const description = typeof frontmatter.description === 'string' ? frontmatter.description : '';
  return {
    name: encodePromptName(record.ref),
    title,
    description,
    arguments: buildPromptArguments(record),
  };
}

/**
 * Validate and resolve incoming `prompts/get` (or fa_render) arguments against
 * the prompt's variable table. Returns a value map keyed by real variable
 * names, ready for core render().
 *
 * Rules:
 * - only positional ASCII keys arg_0..arg_n are accepted; values are strings
 * - variables with a default (inline {{变量:默认值}}, DATE, or declared defaultValue) are optional
 * - required variables reject missing or whitespace-only values
 * - omitted optional variables use their default, else ''
 * - explicitly provided values are used literally (even blank for optional ones)
 *
 * @param {any} record
 * @param {Record<string, string>} args
 * @returns {Record<string, string>}
 */
export function resolvePromptValues(record, args) {
  const input = isRecord(args) ? args : {};
  const specs = promptSpecs(record);
  const allowed = new Map(specs.map((spec, index) => [`arg_${index}`, spec]));

  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      const list = [...allowed.keys()].join(', ');
      throw invalidParams(
        'UNKNOWN_ARGUMENT',
        `未知参数 "${key}"；本条提示词可用参数：${list.length > 0 ? list : '（无）'}`,
        { argument: key, allowed: [...allowed.keys()] },
      );
    }
  }

  /** @type {Record<string, string>} */
  const values = {};
  for (const [argName, spec] of allowed) {
    const variable = spec.name;
    const required = spec.required !== false;
    const provided = Object.prototype.hasOwnProperty.call(input, argName) ? input[argName] : undefined;
    if (provided !== undefined && typeof provided !== 'string') {
      throw invalidParams('INVALID_ARGUMENT_TYPE', `参数 ${argName}（变量「${variable}」）必须是字符串`, {
        argument: argName,
        variable,
      });
    }

    let value;
    if (provided === undefined) {
      if (typeof spec.defaultValue === 'string') {
        value = spec.defaultValue;
      } else if (required) {
        throw invalidParams(
          'MISSING_ARGUMENT',
          `缺少必填参数 ${argName}（变量「${variable}」）`,
          { argument: argName, variable },
        );
      } else {
        value = '';
      }
    } else {
      value = provided;
    }

    if (required && value.trim().length === 0) {
      throw invalidParams(
        'BLANK_ARGUMENT',
        `必填参数 ${argName}（变量「${variable}」）不能为空或纯空白`,
        { argument: argName, variable },
      );
    }
    values[variable] = value;
  }
  return values;
}

/**
 * Locate one prompt record by its canonical MCP name.
 *
 * @param {any[]} records
 * @param {unknown} name
 * @returns {any}
 */
export function findPromptRecord(records, name) {
  const ref = decodePromptName(name);
  if (ref === null) {
    throw invalidParams(
      'INVALID_NAME',
      `无效的提示词名称 "${String(name)}"：name 必须是 prompts/list 返回的 fa_<分类hex>_<短名hex> 形式标识（仅含字母、数字和下划线）`,
      { name: String(name) },
    );
  }
  const record = records.find(
    (item) => item?.ref?.category === ref.category && item?.ref?.slug === ref.slug,
  );
  if (record === undefined) {
    throw invalidParams('NOT_FOUND', `未找到提示词 "${String(name)}"`, { name: String(name), ref });
  }
  return record;
}

/**
 * Resolve arguments and render one prompt record to text via core render().
 *
 * @param {any} record
 * @param {unknown} name canonical MCP name (for error data)
 * @param {Record<string, string>} args
 * @returns {{ text: string, values: Record<string, string>, title: string, description: string }}
 */
export function renderPromptRecord(record, name, args) {
  const values = resolvePromptValues(record, args);
  let text;
  try {
    // Pass declared specs so core applies the same optional/default rules
    // (e.g. an explicitly blank value for a declared optional variable).
    text = render(record.body, values, rawVariableSpecs(record));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new McpError('RENDER_FAILED', `渲染提示词失败：${message}`, {
      rpcCode: JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
      cause: error,
      data: { name },
    });
  }
  if (typeof text !== 'string') {
    text = String(text);
  }
  const frontmatter = record?.frontmatter ?? {};
  const description =
    typeof frontmatter.description === 'string' && frontmatter.description.length > 0
      ? frontmatter.description
      : typeof frontmatter.title === 'string'
        ? frontmatter.title
        : '';
  return {
    text,
    values,
    title: typeof frontmatter.title === 'string' ? frontmatter.title : String(record?.ref?.slug ?? ''),
    description,
  };
}

function fingerprintRecords(records) {
  const rows = records.map((record) => [
    encodePromptName(record.ref),
    String(record?.revision ?? ''),
    String(record?.relativePath ?? ''),
  ]);
  return createHash('sha256').update(JSON.stringify(rows)).digest('base64url').slice(0, 22);
}

function encodeCursor(offset, fingerprint) {
  const payload = JSON.stringify({ v: CURSOR_VERSION, o: offset, f: fingerprint });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

function invalidCursor(message, reason) {
  return invalidParams('INVALID_CURSOR', message, { reason });
}

function decodeCursor(cursor, fingerprint, total) {
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH) {
    throw invalidCursor('无效的分页游标 cursor；请从第一页重新调用 prompts/list', 'malformed');
  }
  let payload;
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    payload = JSON.parse(raw);
    // Reject non-canonical base64url spellings so cursors are opaque & stable.
    if (Buffer.from(raw, 'utf8').toString('base64url') !== cursor) {
      throw new Error('non-canonical cursor encoding');
    }
  } catch {
    throw invalidCursor('无效的分页游标 cursor；请从第一页重新调用 prompts/list', 'malformed');
  }
  if (
    !isRecord(payload) ||
    payload.v !== CURSOR_VERSION ||
    !Number.isInteger(payload.o) ||
    typeof payload.f !== 'string'
  ) {
    throw invalidCursor('无效的分页游标 cursor；请从第一页重新调用 prompts/list', 'malformed');
  }
  if (payload.f !== fingerprint) {
    throw invalidCursor('分页游标已失效：提示词仓内容在分页期间发生变化，请重新调用 prompts/list', 'stale');
  }
  if (payload.o < 1 || payload.o >= total) {
    throw invalidCursor('分页游标超出当前列表范围；请重新调用 prompts/list', 'out_of_range');
  }
  return payload.o;
}

/**
 * Markdown-backed MCP prompts provider over a core repository handle.
 *
 * @param {any} repo repository returned by core openRepo(root)
 * @param {{ pageSize?: number }} [options]
 */
export function createRepoPromptsProvider(repo, options = {}) {
  if (repo === null || typeof repo !== 'object' || typeof repo.list !== 'function') {
    throw new TypeError('createRepoPromptsProvider requires a repository with list()');
  }
  const pageSize = options.pageSize ?? PROMPT_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new RangeError('pageSize must be an integer between 1 and 100');
  }

  return {
    pageSize,

    /**
     * @param {string | undefined} cursor
     * @returns {Promise<{ prompts: any[], nextCursor?: string }>}
     */
    async listPrompts(cursor) {
      const records = await repo.list();
      if (!Array.isArray(records)) {
        throw new McpError('INTERNAL', 'repo.list() did not return an array', {
          rpcCode: JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
        });
      }
      const fingerprint = fingerprintRecords(records);
      const offset = cursor === undefined ? 0 : decodeCursor(cursor, fingerprint, records.length);
      const page = records.slice(offset, offset + pageSize);
      /** @type {{ prompts: any[], nextCursor?: string }} */
      const result = { prompts: page.map(describePrompt) };
      if (offset + pageSize < records.length) {
        result.nextCursor = encodeCursor(offset + pageSize, fingerprint);
      }
      return result;
    },

    /**
     * @param {string} name canonical fa namespace name
     * @param {Record<string, string>} args
     * @returns {Promise<{ description: string, messages: { role: 'user', content: { type: 'text', text: string } }[] }>}
     */
    async getPrompt(name, args) {
      const records = await repo.list();
      if (!Array.isArray(records)) {
        throw new McpError('INTERNAL', 'repo.list() did not return an array', {
          rpcCode: JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
        });
      }
      const record = findPromptRecord(records, name);
      const rendered = renderPromptRecord(record, name, args);
      return {
        description: rendered.description,
        messages: [{ role: 'user', content: { type: 'text', text: rendered.text } }],
      };
    },
  };
}

/**
 * Convenience: open a repository at `root` with core and wrap it as a provider.
 *
 * @param {string} root
 * @param {{ pageSize?: number }} [options]
 */
export function openRepoPromptsProvider(root, options = {}) {
  return createRepoPromptsProvider(openRepo(root), options);
}
