/**
 * FA 提示词仓 · Studio HTTP server (zero dependencies, Node 20/22/24).
 *
 *   const { url, server } = await startStudio({ root, prefix, home, projectRoot, port });
 *
 * Security model
 *   - listens on 127.0.0.1 only; the returned URL uses the literal loopback IP
 *   - every request must carry a Host header naming this server (anti DNS
 *     rebinding); any Origin header must be this server's exact origin
 *   - state-changing API requests additionally require that Origin to be
 *     present, a JSON content type, and the per-start session token
 *     (X-FA-Token) that is only embedded into the HTML page served at "/"
 *   - static routes are an exact-path allowlist; nothing is read from a
 *     user-supplied path
 *   - prompt writes, deletes and imports are guarded by core revisions
 */
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FaError } from '../core/src/index.mjs';
import { ApiError, createApi, normalizePrefix, toErrorResponse } from './src/handlers.mjs';

const STUDIO_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(STUDIO_DIR, 'public');
const DEFAULT_PROJECT_ROOT = path.resolve(STUDIO_DIR, '..', '..');
const ICON_RELATIVE = ['design', 'icons', 'fa-icon-a-frost-night-256.png'];
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? '1.0.0';
  } catch {
    return '1.0.0';
  }
})();

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const STATIC_FILES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8', html: true }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8', html: true }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ['/lib.js', { file: 'lib.js', type: 'text/javascript; charset=utf-8' }],
  ['/studio.css', { file: 'studio.css', type: 'text/css; charset=utf-8' }],
]);

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function baseHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, status, payload, extraHeaders) {
  if (res.headersSent) return;
  const text = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(text));
  if (extraHeaders !== undefined) {
    for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value);
  }
  res.end(text);
}

function sendBytes(res, status, bytes, type, extraHeaders) {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Length', bytes.length);
  if (extraHeaders !== undefined) {
    for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value);
  }
  res.end(bytes);
}

function sendText(res, status, text) {
  sendBytes(res, status, Buffer.from(text, 'utf8'), 'text/plain; charset=utf-8');
}

function errorBody(code, message) {
  return { error: { code, message } };
}

function isAllowedHost(hostHeader, port) {
  if (typeof hostHeader !== 'string') return false;
  const value = hostHeader.trim().toLowerCase();
  return value === `127.0.0.1:${port}` || value === `localhost:${port}`;
}

function isAllowedOrigin(originHeader, port) {
  if (typeof originHeader !== 'string') return false;
  const value = originHeader.trim().toLowerCase();
  return value === `http://127.0.0.1:${port}` || value === `http://localhost:${port}`;
}

function tokenMatches(provided, expected) {
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体超过大小限制'));
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体超过大小限制'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim() === '') {
        reject(new HttpError(400, 'INVALID_JSON', '请求体不能为空'));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        reject(new HttpError(400, 'INVALID_JSON', '请求体不是合法 JSON'));
        return;
      }
      if (!isPlainObject(parsed)) {
        reject(new HttpError(400, 'INVALID_JSON', '请求体必须是 JSON 对象'));
        return;
      }
      resolve(parsed);
    });
    req.on('error', () => {
      if (!settled) {
        settled = true;
        reject(new HttpError(400, 'BAD_REQUEST', '读取请求体失败'));
      }
    });
  });
}

async function readPublicFile(name) {
  return readFile(path.join(PUBLIC_DIR, name));
}

async function readIcon(state) {
  const preferred = path.join(state.projectRoot, ...ICON_RELATIVE);
  try {
    return await readFile(preferred);
  } catch {
    return readPublicFile('icon.png');
  }
}

async function handleStatic(req, res, { method, pathname }, state) {
  if (method !== 'GET' && method !== 'HEAD') {
    sendJson(res, 405, errorBody('METHOD_NOT_ALLOWED', '静态资源只支持 GET'), { Allow: 'GET, HEAD' });
    return;
  }
  if (pathname === '/favicon.ico') {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (pathname === '/icon.png') {
    const bytes = await readIcon(state);
    sendBytes(res, 200, bytes, 'image/png');
    return;
  }
  const entry = STATIC_FILES.get(pathname);
  if (entry === undefined) {
    sendText(res, 404, 'Not Found');
    return;
  }
  let bytes = await readPublicFile(entry.file);
  if (entry.html) {
    const html = bytes.toString('utf8').replace('__FA_TOKEN__', state.token);
    bytes = Buffer.from(html, 'utf8');
  }
  if (method === 'HEAD') {
    res.statusCode = 200;
    res.setHeader('Content-Type', entry.type);
    res.setHeader('Content-Length', bytes.length);
    res.end();
    return;
  }
  sendBytes(res, 200, bytes, entry.type);
}

async function handleApi(req, res, { method, pathname, params }, state) {
  const token = req.headers['x-fa-token'];
  if (!tokenMatches(token, state.token)) {
    sendJson(res, 401, errorBody('UNAUTHORIZED', '缺少或无效的访问令牌'));
    return;
  }
  const origin = req.headers.origin;
  let body = {};
  if (MUTATING_METHODS.has(method)) {
    if (origin === undefined) {
      sendJson(res, 403, errorBody('ORIGIN_REQUIRED', '写操作需要同源 Origin'));
      return;
    }
    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      sendJson(res, 403, errorBody('FORBIDDEN_ORIGIN', '跨站请求被拒绝'));
      return;
    }
    const contentType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      sendJson(res, 415, errorBody('UNSUPPORTED_MEDIA_TYPE', '请求体必须是 application/json'));
      return;
    }
    try {
      body = await readJsonBody(req, MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof HttpError) {
        const headers = error.status === 413 ? { Connection: 'close' } : undefined;
        sendJson(res, error.status, errorBody(error.code, error.message), headers);
        if (error.status === 413) req.resume();
        return;
      }
      throw error;
    }
  }
  const result = await state.api.handle({ method, pathname, params, body });
  const extra = { ...(result.headers ?? {}) };
  if (result.download !== undefined) {
    extra['Content-Disposition'] = `attachment; filename="${result.download}"`;
  }
  sendJson(res, result.status, result.body, Object.keys(extra).length > 0 ? extra : undefined);
}

async function route(req, res, state) {
  baseHeaders(res);
  const port = state.port;
  if (!isAllowedHost(req.headers.host, port)) {
    sendJson(res, 403, errorBody('FORBIDDEN_HOST', 'Host 不在允许范围内'));
    return;
  }
  const origin = req.headers.origin;
  if (origin !== undefined && !isAllowedOrigin(origin, port)) {
    sendJson(res, 403, errorBody('FORBIDDEN_ORIGIN', 'Origin 不在允许范围内'));
    return;
  }
  let url;
  try {
    url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
  } catch {
    sendJson(res, 400, errorBody('BAD_REQUEST', '请求地址无效'));
    return;
  }
  const method = String(req.method ?? 'GET').toUpperCase();
  if (url.pathname.startsWith('/api/')) {
    await handleApi(req, res, { method, pathname: url.pathname, params: url.searchParams }, state);
    return;
  }
  await handleStatic(req, res, { method, pathname: url.pathname }, state);
}

/**
 * Start the local studio server.
 * @param {{ root: string, prefix?: string, home?: string, projectRoot?: string, port?: number }} options
 * @returns {Promise<{ url: string, server: import('node:http').Server }>}
 */
export async function startStudio(options = {}) {
  if (!isPlainObject(options)) throw new FaError('INVALID_INPUT', 'startStudio options 必须是对象');
  const { root, prefix, home, projectRoot, port } = options;
  if (typeof root !== 'string' || root.trim() === '') {
    throw new FaError('INVALID_INPUT', 'startStudio 需要 root（仓库目录）');
  }
  const normalizedPrefix = normalizePrefix(prefix);

  let resolvedPort = 0;
  if (port !== undefined && port !== null) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new FaError('INVALID_INPUT', 'port 必须是 0–65535 的整数');
    }
    resolvedPort = port;
  }

  let resolvedHome;
  if (home === undefined || home === null) resolvedHome = os.homedir();
  else if (typeof home === 'string' && home.trim() !== '') resolvedHome = path.resolve(home);
  else throw new FaError('INVALID_INPUT', 'home 必须是非空字符串');

  let resolvedProjectRoot = DEFAULT_PROJECT_ROOT;
  if (projectRoot !== undefined && projectRoot !== null) {
    if (typeof projectRoot !== 'string' || projectRoot.trim() === '') {
      throw new FaError('INVALID_INPUT', 'projectRoot 必须是非空字符串');
    }
    resolvedProjectRoot = path.resolve(projectRoot);
  }

  const api = createApi({
    root,
    prefix: normalizedPrefix,
    home: resolvedHome,
    projectRoot: resolvedProjectRoot,
    fallbackProjectRoot: DEFAULT_PROJECT_ROOT,
    version: VERSION,
  });
  const state = {
    port: 0,
    token: randomBytes(24).toString('hex'),
    api,
    projectRoot: resolvedProjectRoot,
  };

  const server = createServer((req, res) => {
    route(req, res, state).catch((error) => {
      process.stderr.write(`[fa-studio] ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      if (!res.headersSent) {
        const mapped = error instanceof ApiError ? toErrorResponse(error) : { status: 500, body: errorBody('INTERNAL', '服务器内部错误') };
        sendJson(res, mapped.status, mapped.body);
      } else {
        res.end();
      }
    });
  });
  server.headersTimeout = 15000;
  server.requestTimeout = 30000;

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(resolvedPort, '127.0.0.1');
  });

  const address = server.address();
  state.port = typeof address === 'object' && address !== null ? address.port : resolvedPort;
  return { url: `http://127.0.0.1:${state.port}/`, server };
}

export default startStudio;
