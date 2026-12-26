import { createServer } from 'node:http';
import { once } from 'node:events';
import { createMcpServer } from './server.mjs';
import { SUPPORTED_PROTOCOL_VERSIONS } from './protocol.mjs';

// Stateless Streamable HTTP, JSON responses only. Never expose capture over HTTP.
// https://modelcontextprotocol.io/specification/2025-06-18/basic/transports
export async function serveHttp({ root, prefix, port = 37371 }) {
  const rpc = createMcpServer({ root, prefix, allowWrite: false });
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    const end = (status, data) => {
      res.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json', Allow: 'POST' });
      res.end(data == null ? undefined : JSON.stringify(data));
    };
    const host = '127.0.0.1:' + server.address().port;
    if (req.headers.host !== host ||
        (req.headers.origin !== undefined && req.headers.origin !== 'http://' + host)) return end(403);
    if (req.url !== '/mcp') return end(404);
    if (req.method !== 'POST') return end(405);
    const version = req.headers['mcp-protocol-version'];
    if (version && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) return end(400);
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return end(415);
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) return end(413);
        chunks.push(chunk);
      }
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') return end(400);
      const reply = await rpc.handleMessage(message);
      return reply == null ? end(202) : end(200, reply);
    } catch (error) {
      return end(error instanceof SyntaxError ? 400 : 500);
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/mcp';
  console.error('Read-only MCP (accessible to local processes): ' + url);
  return { server, url };
}
