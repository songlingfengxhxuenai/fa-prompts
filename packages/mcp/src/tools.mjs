import { invalidParams } from './errors.mjs';
import { encodePromptName } from './names.mjs';
import {
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  TOOL_NAMES,
} from './protocol.mjs';
import {
  findPromptRecord,
  promptArgumentTable,
  renderPromptRecord,
} from './provider.mjs';

const READ_ONLY_HINTS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const CREATE_HINTS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

const NAME_DESCRIPTION = 'prompts/list 或 fa_search 返回的规范名称，形式为 fa_<分类hex>_<短名hex>（仅字母、数字、下划线）';

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertArgumentObject(args) {
  if (args === undefined || args === null) return {};
  if (!isRecord(args)) {
    throw invalidParams('INVALID_ARGUMENTS', '工具参数 arguments 必须是对象');
  }
  return args;
}

function rejectUnknownKeys(input, allowed) {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      throw invalidParams(
        'INVALID_ARGUMENTS',
        `未知参数 "${key}"；本条工具可用参数：${allowed.length > 0 ? allowed.join(', ') : '（无）'}`,
        { argument: key, allowed: [...allowed] },
      );
    }
  }
}

function readString(input, key, { required = false, allowEmpty = false, nonBlank = false } = {}) {
  const value = input[key];
  if (value === undefined || value === null) {
    if (required) {
      throw invalidParams('INVALID_ARGUMENTS', `缺少必填参数 ${key}（字符串）`, { argument: key });
    }
    return undefined;
  }
  if (typeof value !== 'string') {
    throw invalidParams('INVALID_ARGUMENTS', `参数 ${key} 必须是字符串`, { argument: key });
  }
  if (!allowEmpty && value.length === 0) {
    throw invalidParams('INVALID_ARGUMENTS', `参数 ${key} 不能为空字符串`, { argument: key });
  }
  if (nonBlank && value.trim().length === 0) {
    throw invalidParams('INVALID_ARGUMENTS', `参数 ${key} 不能为空白`, { argument: key });
  }
  return value;
}

function readBoolean(input, key) {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw invalidParams('INVALID_ARGUMENTS', `参数 ${key} 必须是布尔值`, { argument: key });
  }
  return value;
}

function readStringArray(input, key) {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw invalidParams('INVALID_ARGUMENTS', `参数 ${key} 必须是字符串数组`, { argument: key });
  }
  return value.map((item) => item.normalize('NFC'));
}

function readLimit(input) {
  const value = input.limit;
  if (value === undefined || value === null) return SEARCH_LIMIT_DEFAULT;
  if (!Number.isInteger(value) || value < 1 || value > SEARCH_LIMIT_MAX) {
    throw invalidParams(
      'INVALID_ARGUMENTS',
      `参数 limit 必须是 1 到 ${SEARCH_LIMIT_MAX} 之间的整数`,
      { argument: 'limit' },
    );
  }
  return value;
}

function readVariables(input) {
  const value = input.variables;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw invalidParams('INVALID_ARGUMENTS', '参数 variables 必须是对象数组', { argument: 'variables' });
  }
  return value.map((item, index) => {
    if (!isRecord(item)) {
      throw invalidParams('INVALID_ARGUMENTS', `variables[${index}] 必须是对象`, { argument: 'variables' });
    }
    rejectUnknownKeysIn(item, ['name', 'label', 'description', 'required', 'defaultValue'], `variables[${index}]`);
    const spec = {};
    const name = readString(item, 'name', { required: true, nonBlank: true });
    spec.name = name.trim();
    if (item.label !== undefined && item.label !== null) {
      if (typeof item.label !== 'string') {
        throw invalidParams('INVALID_ARGUMENTS', `variables[${index}].label 必须是字符串`, { argument: 'variables' });
      }
      spec.label = item.label;
    }
    if (item.description !== undefined && item.description !== null) {
      if (typeof item.description !== 'string') {
        throw invalidParams('INVALID_ARGUMENTS', `variables[${index}].description 必须是字符串`, { argument: 'variables' });
      }
      spec.description = item.description;
    }
    if (item.required !== undefined && item.required !== null) {
      if (typeof item.required !== 'boolean') {
        throw invalidParams('INVALID_ARGUMENTS', `variables[${index}].required 必须是布尔值`, { argument: 'variables' });
      }
      spec.required = item.required;
    }
    if (item.defaultValue !== undefined && item.defaultValue !== null) {
      if (typeof item.defaultValue !== 'string') {
        throw invalidParams('INVALID_ARGUMENTS', `variables[${index}].defaultValue 必须是字符串`, { argument: 'variables' });
      }
      spec.defaultValue = item.defaultValue;
    }
    return spec;
  });
}

function rejectUnknownKeysIn(input, allowed, label) {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      throw invalidParams(
        'INVALID_ARGUMENTS',
        `${label} 含未知字段 "${key}"；可用字段：${allowed.join(', ')}`,
        { argument: label },
      );
    }
  }
}

function jsonText(payload) {
  return JSON.stringify(payload, null, 2);
}

function summaryToItem(summary) {
  const ref = summary?.ref ?? { category: '', slug: '' };
  const category = typeof summary?.category === 'string' ? summary.category : String(ref.category ?? '');
  const slug = typeof ref.slug === 'string' ? ref.slug : '';
  return {
    name: encodePromptName({ category: String(ref.category ?? category), slug }),
    title: typeof summary?.title === 'string' ? summary.title : '',
    category,
    slug,
    tags: Array.isArray(summary?.tags) ? [...summary.tags] : [],
    description: typeof summary?.description === 'string' ? summary.description : '',
    pinned: summary?.pinned === true,
    variables: Array.isArray(summary?.variables) ? [...summary.variables] : [],
    relativePath:
      typeof summary?.relativePath === 'string' ? summary.relativePath : `${category}/${slug}.md`,
  };
}

function recordToGetPayload(record) {
  const frontmatter = record?.frontmatter ?? {};
  const ref = record?.ref ?? {};
  return {
    name: encodePromptName({ category: ref.category, slug: ref.slug }),
    title: typeof frontmatter.title === 'string' ? frontmatter.title : String(ref.slug ?? ''),
    description: typeof frontmatter.description === 'string' ? frontmatter.description : '',
    category: ref.category,
    slug: ref.slug,
    tags: Array.isArray(frontmatter.tags) ? [...frontmatter.tags] : [],
    pinned: frontmatter.pinned === true,
    relativePath: typeof record?.relativePath === 'string' ? record.relativePath : `${ref.category}/${ref.slug}.md`,
    revision: typeof record?.revision === 'string' ? record.revision : '',
    arguments: promptArgumentTable(record),
    template: typeof record?.body === 'string' ? record.body : '',
  };
}

function searchDefinition(prefix) {
  return {
    name: TOOL_NAMES.SEARCH,
    title: '检索提示词',
    description:
      '在本地 FA 提示词仓内检索提示词（只读）。返回每条提示词的稳定 name（供 fa_get / fa_render 使用）、标题、分类、标签、描述与变量名。' +
      `query 支持空格分隔多个词，也接受 ${prefix}:关键词 的前缀写法；不传 query 时列出全部（置顶与常用优先）。`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索词；可省略' },
        category: { type: 'string', description: '只返回该分类下的提示词；可省略' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '只返回同时带有这些标签的提示词；可省略',
        },
        pinned_only: { type: 'boolean', description: '只返回置顶提示词；可省略' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: SEARCH_LIMIT_MAX,
          description: `最多返回条数，默认 ${SEARCH_LIMIT_DEFAULT}`,
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_HINTS,
  };
}

function getDefinition() {
  return {
    name: TOOL_NAMES.GET,
    title: '读取提示词',
    description:
      '读取一条提示词的元数据、正文模板与参数表（只读）。参数表列出每个 arg_N 对应的变量名、是否必填、默认值与说明；模板保留 {{变量}} 与 {{变量:默认值}} 原文。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: NAME_DESCRIPTION },
      },
      required: ['name'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_HINTS,
  };
}

function renderDefinition() {
  return {
    name: TOOL_NAMES.RENDER,
    title: '渲染提示词',
    description:
      '按参数渲染一条提示词并返回可直接使用的文本（只读，不写仓库）。arguments 的键为 arg_0、arg_1…，值为字符串；有默认值（行内 {{变量:默认值}}、DATE 的 UTC 当日日期或声明默认值）的参数可省略。结果文本在 content[0].text 中。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: NAME_DESCRIPTION },
        arguments: {
          type: 'object',
          description: '按 prompts/list 的 arg_0、arg_1… 传入字符串值；可省略',
          additionalProperties: { type: 'string' },
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_HINTS,
  };
}

function createDefinition() {
  return {
    name: TOOL_NAMES.CREATE,
    title: '新建提示词（仅新建）',
    description:
      '在仓库中独占新建一条提示词，写入 Markdown 文件 <分类>/<短名>.md（仅在启动时显式加了 --allow-write 才可用）。只新建、不覆盖：同名、忽略大小写重名、路径越界、链接、非法字段或校验失败都会整次拒绝，已有文件保持不变。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, description: '标题（必填）' },
        category: { type: 'string', minLength: 1, description: '单层分类目录名（必填），不能含路径分隔符或控制字符' },
        slug: { type: 'string', minLength: 1, description: '短名，即文件名去掉 .md（必填），不能含路径分隔符' },
        body: { type: 'string', minLength: 1, description: 'Markdown 正文（必填），可含 {{变量}} 与 {{变量:默认值}}' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签；可省略' },
        description: { type: 'string', description: '一句话用途说明；可省略' },
        pinned: { type: 'boolean', description: '是否置顶；默认 false' },
        variables: {
          type: 'array',
          description: '显式变量声明；可省略（行内默认值与 DATE 由模板自动识别）',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', minLength: 1 },
              label: { type: 'string' },
              description: { type: 'string' },
              required: { type: 'boolean' },
              defaultValue: { type: 'string' },
            },
            required: ['name'],
            additionalProperties: false,
          },
        },
      },
      required: ['title', 'category', 'slug', 'body'],
      additionalProperties: false,
    },
    annotations: CREATE_HINTS,
  };
}

/**
 * MCP tools backed by a core repository handle.
 *
 * Read-only by default: fa_search / fa_get / fa_render never write.
 * With `allowWrite: true`, fa_create is added and only performs
 * `repo.write(document, { mode: 'create' })` — an exclusive create that never
 * overwrites, modifies, or deletes an existing prompt.
 *
 * @param {any} repo repository returned by core openRepo(root)
 * @param {{ prefix?: string, allowWrite?: boolean }} [options]
 */
export function createRepoTools(repo, options = {}) {
  if (repo === null || typeof repo !== 'object' || typeof repo.list !== 'function') {
    throw new TypeError('createRepoTools requires a repository with list()');
  }
  const prefix = typeof options.prefix === 'string' && options.prefix.length > 0 ? options.prefix : 'fa';
  const allowWrite = options.allowWrite === true;

  const definitions = [searchDefinition(prefix), getDefinition(), renderDefinition()];
  if (allowWrite) definitions.push(createDefinition());
  const names = definitions.map((definition) => definition.name);

  async function listRecords() {
    const records = await repo.list();
    if (!Array.isArray(records)) {
      throw new Error('repo.list() did not return an array');
    }
    return records;
  }

  async function searchCall(input) {
    rejectUnknownKeys(input, ['query', 'category', 'tags', 'pinned_only', 'limit']);
    const query = readString(input, 'query', { allowEmpty: true });
    const category = readString(input, 'category', { allowEmpty: false });
    const tags = readStringArray(input, 'tags');
    const pinnedOnly = readBoolean(input, 'pinned_only');
    const limit = readLimit(input);

    const queryObject = { text: query ?? '', prefix, limit };
    if (category !== undefined) queryObject.category = category;
    if (tags !== undefined) queryObject.tags = tags;
    if (pinnedOnly !== undefined) queryObject.pinnedOnly = pinnedOnly;

    let result;
    try {
      result = await repo.search(queryObject);
    } catch (error) {
      if (error instanceof Error && typeof error.code === 'string') {
        throw invalidParams('INVALID_ARGUMENTS', `检索失败（${error.code}）：${error.message}`);
      }
      throw error;
    }
    const items = Array.isArray(result?.items) ? result.items.map(summaryToItem) : [];
    const total = typeof result?.total === 'number' ? result.total : items.length;
    const payload = { total, returned: items.length, items };
    return { content: [{ type: 'text', text: jsonText(payload) }], structuredContent: payload };
  }

  async function getCall(input) {
    rejectUnknownKeys(input, ['name']);
    const name = readString(input, 'name', { required: true });
    const records = await listRecords();
    const record = findPromptRecord(records, name);
    const payload = recordToGetPayload(record);
    return { content: [{ type: 'text', text: jsonText(payload) }], structuredContent: payload };
  }

  async function renderCall(input) {
    rejectUnknownKeys(input, ['name', 'arguments']);
    const name = readString(input, 'name', { required: true });
    let renderArgs;
    if (input.arguments !== undefined && input.arguments !== null) {
      if (!isRecord(input.arguments)) {
        throw invalidParams('INVALID_ARGUMENTS', '参数 arguments 必须是字符串键值对象', { argument: 'arguments' });
      }
      for (const [key, value] of Object.entries(input.arguments)) {
        if (typeof value !== 'string') {
          throw invalidParams('INVALID_ARGUMENT_TYPE', `arguments.${key} 必须是字符串`, { argument: key });
        }
      }
      renderArgs = input.arguments;
    }
    const records = await listRecords();
    const record = findPromptRecord(records, name);
    const rendered = renderPromptRecord(record, name, renderArgs ?? {});
    const payload = { name: encodePromptName(record.ref), title: rendered.title, text: rendered.text };
    return { content: [{ type: 'text', text: rendered.text }], structuredContent: payload };
  }

  async function createCall(input) {
    rejectUnknownKeys(input, [
      'title', 'category', 'slug', 'body', 'tags', 'description', 'pinned', 'variables',
    ]);
    const title = readString(input, 'title', { required: true, nonBlank: true });
    const rawCategory = readString(input, 'category', { required: true, nonBlank: true });
    const rawSlug = readString(input, 'slug', { required: true, nonBlank: true });
    const body = readString(input, 'body', { required: true, nonBlank: true });
    const tags = readStringArray(input, 'tags');
    const description = readString(input, 'description', { allowEmpty: true });
    const pinned = readBoolean(input, 'pinned');
    const variables = readVariables(input);

    const category = rawCategory.normalize('NFC');
    const slug = rawSlug.normalize('NFC');
    const document = {
      ref: { category, slug },
      frontmatter: {
        title,
        slug,
        category,
        tags: tags ?? [],
        description: description ?? '',
        pinned: pinned === true,
        variables,
      },
      body,
      relativePath: `${category}/${slug}.md`,
    };

    let written;
    try {
      written = await repo.write(document, { mode: 'create' });
    } catch (error) {
      if (error instanceof Error && typeof error.code === 'string') {
        const payload = { created: false, code: error.code, message: error.message };
        const issues = error.details && Array.isArray(error.details.issues) ? error.details.issues : undefined;
        if (issues !== undefined) payload.issues = issues;
        return {
          content: [{ type: 'text', text: `新建失败（${error.code}）：${error.message}` }],
          structuredContent: payload,
          isError: true,
        };
      }
      throw error;
    }

    const payload = {
      created: true,
      name: encodePromptName({ category: written.ref.category, slug: written.ref.slug }),
      ref: { category: written.ref.category, slug: written.ref.slug },
      relativePath: written.relativePath,
      revision: written.revision,
    };
    return { content: [{ type: 'text', text: jsonText(payload) }], structuredContent: payload };
  }

  return {
    allowWrite,
    list() {
      return definitions.map((definition) => definition);
    },
    /**
     * @param {unknown} name
     * @param {unknown} args
     * @returns {Promise<import('./protocol.mjs').McpToolCallResult>}
     */
    async call(name, args) {
      if (typeof name !== 'string' || name.length === 0) {
        throw invalidParams('INVALID_ARGUMENTS', 'tools/call 需要非空字符串 name');
      }
      if (name === TOOL_NAMES.CREATE && !allowWrite) {
        throw invalidParams(
          'WRITE_DISABLED',
          '工具 fa_create 未启用：服务默认只读；启动时显式加 --allow-write 才会开放新建（仍不能修改或删除已有提示词）',
          { tool: name },
        );
      }
      if (!names.includes(name)) {
        throw invalidParams('UNKNOWN_TOOL', `未知工具 "${name}"；可用工具：${names.join(', ')}`, {
          tool: name,
          allowed: names,
        });
      }
      const input = assertArgumentObject(args);
      switch (name) {
        case TOOL_NAMES.SEARCH:
          return searchCall(input);
        case TOOL_NAMES.GET:
          return getCall(input);
        case TOOL_NAMES.RENDER:
          return renderCall(input);
        case TOOL_NAMES.CREATE:
          return createCall(input);
        default:
          throw invalidParams('UNKNOWN_TOOL', `未知工具 "${name}"`, { tool: name, allowed: names });
      }
    },
  };
}
