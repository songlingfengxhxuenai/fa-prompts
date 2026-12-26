import { createInterface } from 'node:readline';
import { createMcpServer } from './server.mjs';

/**
 * Newline-delimited JSON-RPC over stdio (MCP stdio transport).
 * stdout carries protocol messages only; nothing is logged there.
 * The server exits cleanly when the client closes stdin.
 *
 * @param {{
 *   input?: import('node:stream').Readable,
 *   output?: import('node:stream').Writable,
 *   [key: string]: unknown,
 * }} [options] options are forwarded to createMcpServer (provider/repo/root/pageSize/...)
 */
export async function serveStdio(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const server = createMcpServer(options);
  const lines = createInterface({ input, crlfDelay: Infinity });
  let outputClosed = false;

  const onOutputError = (error) => {
    // The client may close the pipe before we finish writing; stop quietly.
    if (error && error.code === 'EPIPE') {
      outputClosed = true;
      return;
    }
    outputClosed = true;
  };
  output.on?.('error', onOutputError);

  try {
    for await (const line of lines) {
      if (outputClosed) {
        break;
      }
      const response = await server.handleLine(line);
      if (response === null || outputClosed) {
        continue;
      }
      const wrote = output.write(`${JSON.stringify(response)}\n`);
      if (wrote === false && typeof output.once === 'function') {
        await new Promise((resolve) => {
          const done = () => {
            output.off?.('drain', done);
            output.off?.('error', done);
            output.off?.('close', done);
            resolve(undefined);
          };
          output.once('drain', done);
          output.once('error', done);
          output.once('close', done);
        });
      }
    }
  } finally {
    output.off?.('error', onOutputError);
    lines.close?.();
  }
}
