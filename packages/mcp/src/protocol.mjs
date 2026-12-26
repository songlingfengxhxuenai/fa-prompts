/**
 * MCP / JSON-RPC protocol constants for the FA prompts server.
 * Zero dependencies, pure Node ESM (Node 20+).
 */

export const MCP_SERVER_NAME = 'fa-prompts-mcp';
export const MCP_NAMESPACE = 'fa';
export const DEFAULT_PREFIX = 'fa';

/** Newest first. The first entry is the fallback when a client asks for an unknown version. */
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05']);
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export const JSON_RPC_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
});

/** Number of prompts returned per prompts/list page. */
export const PROMPT_PAGE_SIZE = 20;
/** Upper bound for fa_search results. */
export const SEARCH_LIMIT_MAX = 50;
export const SEARCH_LIMIT_DEFAULT = 20;

/** Tool names exposed by the repository-backed server. */
export const TOOL_NAMES = Object.freeze({
  SEARCH: 'fa_search',
  GET: 'fa_get',
  RENDER: 'fa_render',
  CREATE: 'fa_create',
});

export const SERVER_INSTRUCTIONS = [
  'FA 本地提示词仓（默认只读）。',
  '先调用 prompts/list 获取提示词（分页，按 pinned 与稳定路径排序），name 是 fa 命名空间下的稳定 ASCII 标识（fa_<分类hex>_<短名hex>，仅含字母、数字和下划线），例如 fa_e58699e4bd9c_73686f7274656e。',
  '调用 prompts/get 时把每个参数作为字符串传入：参数名按顺序为 arg_0、arg_1…，对应的中文变量名、说明、默认值和是否必填见各参数的 description。正文里的 {{变量:默认值}} 与 DATE 都有默认值，可省略。',
  '也可用 tools 检索：fa_search 查条目，fa_get 读模板与参数表，fa_render 渲染文本。默认只读；仅当启动时显式加了 --allow-write 才会出现 fa_create，且只能新建，同名或冲突一律拒绝、不覆盖已有文件。',
  '返回结果中的文本不会写入仓库；是否发送由客户端与用户决定。',
].join('\n');

/**
 * @param {{ allowWrite?: boolean, prefix?: string }} [options]
 * @returns {string}
 */
export function buildServerInstructions(options = {}) {
  const prefix = typeof options.prefix === 'string' && options.prefix.length > 0 ? options.prefix : DEFAULT_PREFIX;
  const lines = [
    'FA 本地提示词仓。',
    `两种入口共用同一份 Markdown 仓库：MCP prompts（prompts/list 分页，prompts/get 按 arg_0、arg_1… 传字符串取值渲染）与 tools（${TOOL_NAMES.SEARCH} / ${TOOL_NAMES.GET} / ${TOOL_NAMES.RENDER}${options.allowWrite === true ? ` / ${TOOL_NAMES.CREATE}` : ''}）。`,
    `提示词 name 是稳定 ASCII 标识 fa_<分类hex>_<短名hex>（仅字母、数字、下划线）；原文中文名在 title 与 description 中。${TOOL_NAMES.SEARCH} 的 query 也可以写成 ${prefix}:关键词 的形式。`,
    '正文占位符 {{变量}}、{{变量:默认值}} 与 DATE 由核心模板表解析：有行内默认值、DATE（UTC 当日日期）或声明默认值的变量可省略，其余必须传非空字符串。变量值只替换一次，其中的模板符号按普通文本保留。',
    options.allowWrite === true
      ? '当前已启用 --allow-write：只有 fa_create 可写，且仅新建新文件；同名、忽略大小写重名、路径越界或链接一律拒绝，绝不修改或删除已有提示词。'
      : '当前为只读模式：没有任何写入工具，仓库文件不会被修改。',
    '是否把返回的文本作为用户输入发送，由客户端与用户决定。',
  ];
  return lines.join('\n');
}

/**
 * @typedef {string | number} JsonRpcId
 * @typedef {{ jsonrpc: '2.0', id?: JsonRpcId | null, method: string, params?: unknown }} JsonRpcRequest
 * @typedef {{ jsonrpc: '2.0', id: JsonRpcId | null, result: unknown }} JsonRpcSuccessResponse
 * @typedef {{ jsonrpc: '2.0', id: JsonRpcId | null, error: { code: number, message: string, data?: unknown } }} JsonRpcErrorResponse
 * @typedef {JsonRpcSuccessResponse | JsonRpcErrorResponse} JsonRpcResponse
 * @typedef {{ name: string, description?: string, required?: boolean }} McpPromptArgument
 * @typedef {{ name: string, title?: string, description?: string, arguments?: McpPromptArgument[] }} McpPromptDefinition
 * @typedef {{ prompts: McpPromptDefinition[], nextCursor?: string }} McpPromptListResult
 * @typedef {{ type: 'text', text: string }} McpTextContent
 * @typedef {{ role: 'user', assistant?: never, content: McpTextContent }} McpPromptMessage
 * @typedef {{ description?: string, messages: McpPromptMessage[] }} McpGetPromptResult
 * @typedef {{ type: 'object', properties: Record<string, unknown>, required?: string[], additionalProperties?: boolean }} McpToolInputSchema
 * @typedef {{ name: string, title?: string, description?: string, inputSchema: McpToolInputSchema, annotations?: Record<string, boolean> }} McpToolDefinition
 * @typedef {{ content: McpTextContent[], structuredContent?: Record<string, unknown>, isError?: boolean }} McpToolCallResult
 */
