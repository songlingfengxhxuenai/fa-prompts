import { JSON_RPC_ERROR_CODES } from './protocol.mjs';

/**
 * Domain error raised by the MCP provider/server layer.
 * `code` is a stable ASCII machine code carried in error.data.code;
 * `rpcCode` is the JSON-RPC error code sent on the wire.
 */
export class McpError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ rpcCode?: number, data?: Record<string, unknown>, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? {} : { cause: options.cause });
    this.name = 'McpError';
    this.code = code;
    this.rpcCode = options.rpcCode ?? JSON_RPC_ERROR_CODES.INVALID_PARAMS;
    /** @type {Record<string, unknown> | undefined} */
    this.data = options.data;
  }
}

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [data]
 * @returns {McpError}
 */
export function invalidParams(code, message, data) {
  return new McpError(code, message, {
    rpcCode: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
    data,
  });
}

/**
 * Command-line usage/configuration error with an explicit process exit code.
 * Thrown by runMcp/parse helpers and rendered by bin.mjs on stderr only.
 */
export class CliError extends Error {
  /**
   * @param {string} message
   * @param {number} [exitCode]
   */
  constructor(message, exitCode = 2) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}
