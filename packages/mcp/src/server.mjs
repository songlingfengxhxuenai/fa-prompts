import { readFileSync } from 'node:fs';
import { openRepo } from '../../core/src/index.mjs';
import { normalizePrefix } from './configs.mjs';
import { McpError, invalidParams } from './errors.mjs';
import { createRepoPromptsProvider } from './provider.mjs';
import {
  JSON_RPC_ERROR_CODES,
  LATEST_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  SUPPORTED_PROTOCOL_VERSIONS,
  buildServerInstructions,
} from './protocol.mjs';
import { createRepoTools } from './tools.mjs';

function readPackageVersion() {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === 'string' && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // fall through
  }
  return '1.0.0';
}

const MCP_VERSION = readPackageVersion();

function success(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function failure(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonRpcId(value) {
  return typeof value === 'string' || typeof value === 'number';
}

/**
 * MCP protocol version negotiation: echo a version we support, otherwise
 * answer with the newest supported version (the client decides whether to
 * continue).
 *
 * @param {unknown} requested
 * @returns {string}
 */
export function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return LATEST_PROTOCOL_VERSION;
}

function mapError(id, error) {
  if (error instanceof McpError) {
    const data = error.data === undefined ? { code: error.code } : { ...error.data, code: error.code };
    return failure(id, error.rpcCode, error.message, data);
  }
  if (isRecord(error) && typeof error.code === 'string' && error.code.length > 0) {
    const message =
      typeof error.message === 'string' && error.message.length > 0 ? error.message : error.code;
    if (error.code === 'INVALID_INPUT' || error.code === 'NOT_FOUND' || error.code === 'VALIDATION_FAILED') {
      return failure(id, JSON_RPC_ERROR_CODES.INVALID_PARAMS, message, { code: error.code });
    }
    return failure(id, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, message, { code: error.code });
  }
  const message = error instanceof Error ? error.message : String(error);
  return failure(id, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, message);
}

/**
 * @param {{
 *   provider?: { listPrompts(cursor?: string): Promise<any>, getPrompt(name: string, args: Record<string, string>): Promise<any> },
 *   repo?: any,
 *   root?: string,
 *   prefix?: string,
 *   allowWrite?: boolean,
 *   tools?: { list(): any[] | Promise<any[]>, call(name: string, args: Record<string, unknown>): Promise<any> },
 *   pageSize?: number,
 *   serverInfo?: { name: string, version: string },
 *   capabilities?: Record<string, unknown>,
 *   instructions?: string,
 * }} [options]
 */
export function createMcpServer(options = {}) {
  const prefix = normalizePrefix(options.prefix);
  const allowWrite = options.allowWrite === true;

  let repoHandle = null;
  let provider = options.provider;
  if (provider === undefined) {
    if (options.repo !== undefined) {
      repoHandle = options.repo;
      provider = createRepoPromptsProvider(
        repoHandle,
        options.pageSize === undefined ? {} : { pageSize: options.pageSize },
      );
    } else if (typeof options.root === 'string' && options.root.length > 0) {
      repoHandle = openRepo(options.root);
      provider = createRepoPromptsProvider(
        repoHandle,
        options.pageSize === undefined ? {} : { pageSize: options.pageSize },
      );
    } else {
      throw new TypeError('createMcpServer requires options.provider, options.repo or options.root');
    }
  }
  if (typeof provider.listPrompts !== 'function' || typeof provider.getPrompt !== 'function') {
    throw new TypeError('provider must implement listPrompts() and getPrompt()');
  }

  /** @type {{ list(): any[] | Promise<any[]>, call(name: string, args: Record<string, unknown>): Promise<any> } | undefined} */
  let tools = options.tools;
  if (tools === undefined && repoHandle !== null) {
    tools = createRepoTools(repoHandle, { prefix, allowWrite });
  }
  if (tools !== undefined) {
    if (tools === null || typeof tools !== 'object' || typeof tools.list !== 'function' || typeof tools.call !== 'function') {
      throw new TypeError('tools must implement list() and call(name, args)');
    }
  }

  const serverInfo = options.serverInfo ?? { name: MCP_SERVER_NAME, version: MCP_VERSION };
  let capabilities = options.capabilities;
  if (capabilities === undefined) {
    capabilities = { prompts: { listChanged: false } };
    if (tools !== undefined) {
      capabilities.tools = { listChanged: false };
    }
  }
  const instructions = options.instructions ?? buildServerInstructions({ allowWrite: allowWrite && tools !== undefined, prefix });

  function initializeResult(params) {
    if (params !== undefined && !isRecord(params)) {
      throw invalidParams('INVALID_PARAMS', 'initialize 的 params 必须是对象');
    }
    const requested = params === undefined ? undefined : params.protocolVersion;
    if (requested !== undefined && typeof requested !== 'string') {
      throw invalidParams('INVALID_PARAMS', 'initialize.params.protocolVersion 必须是字符串');
    }
    return {
      protocolVersion: negotiateProtocolVersion(requested),
      capabilities,
      serverInfo,
      instructions,
    };
  }

  async function listPrompts(params) {
    let cursor;
    if (params !== undefined) {
      if (!isRecord(params)) {
        throw invalidParams('INVALID_PARAMS', 'prompts/list 的 params 必须是对象');
      }
      if (params.cursor !== undefined) {
        if (typeof params.cursor !== 'string') {
          throw invalidParams('INVALID_PARAMS', 'prompts/list 的 cursor 必须是字符串');
        }
        cursor = params.cursor;
      }
    }
    return provider.listPrompts(cursor);
  }

  async function getPrompt(params) {
    if (!isRecord(params)) {
      throw invalidParams('INVALID_PARAMS', 'prompts/get 的 params 必须是对象');
    }
    if (typeof params.name !== 'string' || params.name.length === 0) {
      throw invalidParams('INVALID_PARAMS', 'prompts/get 需要非空字符串 name');
    }
    /** @type {Record<string, string>} */
    const args = {};
    if (params.arguments !== undefined) {
      if (!isRecord(params.arguments)) {
        throw invalidParams('INVALID_PARAMS', 'prompts/get 的 arguments 必须是字符串键值对象');
      }
      for (const [key, value] of Object.entries(params.arguments)) {
        if (typeof value !== 'string') {
          throw invalidParams(
            'INVALID_ARGUMENT_TYPE',
            `prompts/get 的参数 "${key}" 必须是字符串`,
            { argument: key },
          );
        }
        args[key] = value;
      }
    }
    return provider.getPrompt(params.name, args);
  }

  async function listTools(params) {
    if (tools === undefined) {
      throw new McpError('METHOD_NOT_FOUND', 'Method not found: tools/list', {
        rpcCode: JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
      });
    }
    if (params !== undefined && !isRecord(params)) {
      throw invalidParams('INVALID_PARAMS', 'tools/list 的 params 必须是对象');
    }
    const list = await tools.list();
    return { tools: Array.isArray(list) ? list : [] };
  }

  async function callTool(params) {
    if (tools === undefined) {
      throw new McpError('METHOD_NOT_FOUND', 'Method not found: tools/call', {
        rpcCode: JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
      });
    }
    if (!isRecord(params)) {
      throw invalidParams('INVALID_PARAMS', 'tools/call 的 params 必须是对象');
    }
    if (typeof params.name !== 'string' || params.name.length === 0) {
      throw invalidParams('INVALID_PARAMS', 'tools/call 需要非空字符串 name');
    }
    let args = {};
    if (params.arguments !== undefined) {
      if (!isRecord(params.arguments)) {
        throw invalidParams('INVALID_PARAMS', 'tools/call 的 arguments 必须是对象');
      }
      args = params.arguments;
    }
    const result = await tools.call(params.name, args);
    if (!isRecord(result) || !Array.isArray(result.content)) {
      throw new McpError('INTERNAL', 'tool handler returned an invalid result', {
        rpcCode: JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
      });
    }
    return result;
  }

  async function handleRequest(id, method, params) {
    try {
      switch (method) {
        case 'initialize':
          return success(id, initializeResult(params));
        case 'ping':
          return success(id, {});
        case 'prompts/list':
          return success(id, await listPrompts(params));
        case 'prompts/get':
          return success(id, await getPrompt(params));
        case 'tools/list':
          return success(id, await listTools(params));
        case 'tools/call':
          return success(id, await callTool(params));
        default:
          return failure(id, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${method}`);
      }
    } catch (error) {
      return mapError(id, error);
    }
  }

  /**
   * @param {unknown} message
   * @returns {Promise<import('./protocol.mjs').JsonRpcResponse | null>}
   */
  async function handleMessage(message) {
    if (!isRecord(message)) {
      return failure(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'Invalid Request');
    }
    const hasValidId = isJsonRpcId(message.id) || message.id === null;
    const rawId = hasValidId ? message.id : null;
    if (
      message.jsonrpc !== '2.0' ||
      typeof message.method !== 'string' ||
      message.method.length === 0
    ) {
      return failure(rawId, JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'Invalid Request');
    }
    if (message.id !== undefined && message.id !== null && !isJsonRpcId(message.id)) {
      return failure(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'Invalid Request: id must be a string or number');
    }
    if (message.id === undefined) {
      // Notifications (notifications/initialized, notifications/cancelled, ...) never get a response.
      return null;
    }
    const id = message.id === undefined ? null : message.id;
    return handleRequest(id, message.method, message.params);
  }

  /**
   * @param {string} line one newline-delimited JSON-RPC message
   * @returns {Promise<import('./protocol.mjs').JsonRpcResponse | null>}
   */
  async function handleLine(line) {
    const trimmed = String(line).replace(/^\uFEFF/, '').trim();
    if (trimmed.length === 0) {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return failure(null, JSON_RPC_ERROR_CODES.PARSE_ERROR, 'Parse error');
    }
    return handleMessage(parsed);
  }

  return { handleMessage, handleLine, provider, tools, prefix, allowWrite: allowWrite && tools !== undefined };
}
