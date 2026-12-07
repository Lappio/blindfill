import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  loadConfig,
  registerProtectedFile,
  removeProtectedFile,
  setProtectionMode,
} from '../core/config.js';
import {
  deleteFromKeychain,
  findMatchingKeychainKey,
  listKeychainKeys,
} from '../core/keychain.js';
import {
  BlindFormRequestSchema,
  SetModePayloadSchema,
  VaultOpPayloadSchema,
  type ApplySubmissionResult,
  type BlindFormRequest,
  type FormSubmitPayload,
  type FormViewField,
  type FormViewPayload,
} from '../core/schema.js';
import {
  applySubmission,
  detectFormat,
  evaluateRiskWarning,
  inspectTargetKeys,
  isGitignored,
  resolveTargetPath,
} from '../core/writer.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_TIMEOUT_MS = 300_000; // 5 minutes

export type WebBridgeResult =
  | ApplySubmissionResult
  | { cancelled: true; timedOut?: boolean };

export interface WebBridgeOptions {
  cwd?: string;
  noOpen?: boolean;
  timeoutMs?: number;
  uiHtmlPath?: string;
}

export interface WebBridgeHandle {
  url: string;
  origin: string;
  port: number;
  token: string;
  waitForResult: Promise<WebBridgeResult>;
  close: () => Promise<void>;
}

export function resolveUiHtmlPath(overridePath?: string): string {
  const candidates = [
    overridePath,
    process.env.BLINDFILL_UI_HTML,
    resolve(__dirname, 'ui/form.html'),
    resolve(__dirname, '../ui/form.html'),
    resolve(__dirname, '../../dist/ui/form.html'),
    resolve(process.cwd(), 'dist/ui/form.html'),
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    'Compiled UI bundle dist/ui/form.html not found. Run "npm run build" first or set BLINDFILL_UI_HTML.'
  );
}

export function loadUiHtml(overridePath?: string): string {
  const htmlPath = resolveUiHtmlPath(overridePath);
  return readFileSync(htmlPath, 'utf8');
}

export function escapeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function injectSessionIntoHtml(html: string, payload: FormViewPayload): string {
  const safeJson = escapeJsonForScript(payload);
  const injection = `<script>window.__BLINDFILL_SESSION__ = ${safeJson};</script>`;

  if (html.includes('</head>')) {
    return html.replace('</head>', () => `${injection}\n</head>`);
  }
  const firstScriptIdx = html.search(/<script\b/i);
  if (firstScriptIdx !== -1) {
    return `${html.slice(0, firstScriptIdx)}${injection}\n${html.slice(firstScriptIdx)}`;
  }
  return `${injection}\n${html}`;
}

export function buildFormViewPayload(
  rawRequest: BlindFormRequest,
  cwd: string = process.cwd()
): FormViewPayload {
  const request = BlindFormRequestSchema.parse(rawRequest);
  const config = loadConfig();
  const format = detectFormat(request.targetFile, request.format, request.templateFile);
  const resolvedTargetFile = resolveTargetPath(request.targetFile, cwd);
  const lookupKeys = request.fields.map((f) => f.targetPath?.trim() || f.key);
  const inspection = inspectTargetKeys(
    request.targetFile,
    format,
    lookupKeys,
    cwd,
    request.templateFile
  );
  const keychainKeys = listKeychainKeys();
  const riskWarning = evaluateRiskWarning(request.targetFile, cwd);
  const gitIgnored = isGitignored(resolvedTargetFile);

  const fields: FormViewField[] = request.fields.map((f) => {
    const lookupKey = f.targetPath?.trim() || f.key;
    return {
      ...f,
      existsInTarget: inspection.keys[lookupKey] === 'set',
      keychainMatch: findMatchingKeychainKey(f.key, keychainKeys, f.keychainHint),
    };
  });

  return {
    mode: 'form',
    sessionId: randomUUID(),
    title: request.title,
    description: request.description,
    targetFile: request.targetFile,
    resolvedTargetFile,
    format,
    templateFile: request.templateFile,
    autoGitignore: request.autoGitignore ?? config.autoGitignore,
    gitIgnored,
    riskWarning,
    protectionMode: config.protectionMode,
    fields,
    keychainKeys,
    protectedFiles: config.protectedFiles,
  };
}

export function buildVaultViewPayload(): FormViewPayload {
  const config = loadConfig();
  return {
    mode: 'vault',
    sessionId: randomUUID(),
    title: 'BlindFill Vault',
    description: 'Manage blind-fill secrets, Keychain reuse keys, and protection mode.',
    autoGitignore: config.autoGitignore,
    protectionMode: config.protectionMode,
    fields: [],
    keychainKeys: listKeychainKeys(),
    protectedFiles: config.protectedFiles,
  };
}

export function executeVaultOp(rawOp: unknown, cwd?: string): Record<string, unknown> {
  const op = VaultOpPayloadSchema.parse(rawOp);
  if (op.action === 'inspect') {
    const config = loadConfig();
    const keychainKeys = listKeychainKeys();
    if (op.targetFile && op.targetFile.trim()) {
      const inspection = inspectTargetKeys(op.targetFile, op.format, undefined, cwd);
      return {
        ok: true,
        ...inspection,
        keychainKeys,
        protectedFiles: config.protectedFiles,
        protectionMode: config.protectionMode,
      };
    }
    return {
      ok: true,
      keychainKeys,
      protectedFiles: config.protectedFiles,
      protectionMode: config.protectionMode,
    };
  }
  if (op.action === 'delete_keychain') {
    if (!op.key || !op.key.trim()) {
      throw new Error('key is required for delete_keychain');
    }
    const deleted = deleteFromKeychain(op.key);
    return {
      ok: true,
      deleted,
      keychainKeys: listKeychainKeys(),
    };
  }
  if (op.action === 'remove_protected_file') {
    if (!op.filePath || !op.filePath.trim()) {
      throw new Error('filePath is required for remove_protected_file');
    }
    const updated = removeProtectedFile(op.filePath, cwd);
    return {
      ok: true,
      protectedFiles: updated.protectedFiles,
    };
  }
  if (op.action === 'add_protected_file') {
    if (!op.filePath || !op.filePath.trim()) {
      throw new Error('filePath is required for add_protected_file');
    }
    const updated = registerProtectedFile(op.filePath, cwd);
    return {
      ok: true,
      protectedFiles: updated.protectedFiles,
    };
  }
  throw new Error(`Unsupported vault action: ${String(op.action)}`);
}

function safeTokenEquals(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejectBody(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolveBody(raw.trim() ? JSON.parse(raw) : {});
      } catch {
        rejectBody(new Error('Invalid JSON request body'));
      }
    });
    req.on('error', rejectBody);
  });
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  closeConnection = false
): void {
  const payload = JSON.stringify(body);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (closeConnection) {
    headers['Connection'] = 'close';
  }
  res.writeHead(statusCode, headers);
  res.end(payload);
}

function openBrowserUrl(url: string): void {
  if (process.platform === 'darwin') {
    const child = spawn('/usr/bin/open', [url], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  }
}

export async function startWebBridge(
  initialPayload: FormViewPayload,
  options: WebBridgeOptions = {}
): Promise<WebBridgeHandle> {
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const token = randomBytes(32).toString('hex');
  const htmlTemplate = loadUiHtml(options.uiHtmlPath);

  const sessionState: FormViewPayload = {
    ...initialPayload,
    webToken: token,
  };

  let settled = false;
  let resolveResult!: (value: WebBridgeResult) => void;
  const waitForResult = new Promise<WebBridgeResult>((res) => {
    resolveResult = res;
  });

  let timer: NodeJS.Timeout | null = null;
  let server!: Server;
  let expectedHost = '';
  let origin = '';

  const closeServer = (): Promise<void> =>
    new Promise((resolveClose) => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!server || !server.listening) {
        resolveClose();
        return;
      }
      server.close(() => resolveClose());
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });

  const finish = (result: WebBridgeResult): void => {
    if (settled) return;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    resolveResult(result);
  };

  server = createServer(async (req, res) => {
    try {
      const host = req.headers.host;
      if (!host || host !== expectedHost) {
        sendJson(res, 403, { error: 'Forbidden: invalid Host header' }, true);
        return;
      }

      const originHeader = req.headers.origin;
      if (originHeader && originHeader !== origin) {
        sendJson(res, 403, { error: 'Forbidden: cross-origin request blocked' }, true);
        return;
      }

      const method = (req.method || 'GET').toUpperCase();
      const parsedUrl = new URL(req.url || '/', origin);
      const pathname = parsedUrl.pathname;

      if (method === 'GET' && pathname.startsWith('/fill/')) {
        const providedToken = pathname.slice('/fill/'.length);
        if (!safeTokenEquals(providedToken, token)) {
          res.writeHead(403, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end('Forbidden: invalid token');
          return;
        }
        // Refresh dynamic non-secret metadata before serving
        const cfg = loadConfig();
        sessionState.protectionMode = cfg.protectionMode;
        sessionState.protectedFiles = cfg.protectedFiles;
        sessionState.keychainKeys = listKeychainKeys();

        const html = injectSessionIntoHtml(htmlTemplate, sessionState);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          Pragma: 'no-cache',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy':
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data: blob:; font-src data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        });
        res.end(html);
        return;
      }

      if (method === 'POST') {
        const headerToken = req.headers['x-blindfill-token'];
        const tokenStr = Array.isArray(headerToken) ? headerToken[0] : headerToken;
        if (!safeTokenEquals(tokenStr, token)) {
          sendJson(res, 403, { error: 'Forbidden: missing or invalid X-BlindFill-Token' }, true);
          return;
        }

        if (pathname === '/api/submit') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const submitPayload: FormSubmitPayload = {
            sessionId:
              typeof body.sessionId === 'string' ? body.sessionId : sessionState.sessionId,
            targetFile:
              typeof body.targetFile === 'string' && body.targetFile.trim()
                ? body.targetFile
                : sessionState.targetFile || '',
            format:
              (body.format as FormSubmitPayload['format']) ?? sessionState.format,
            templateFile:
              typeof body.templateFile === 'string'
                ? body.templateFile
                : sessionState.templateFile,
            autoGitignore:
              typeof body.autoGitignore === 'boolean'
                ? body.autoGitignore
                : sessionState.autoGitignore,
            entries: Array.isArray(body.entries)
              ? (body.entries as FormSubmitPayload['entries'])
              : [],
          };

          const result = applySubmission(submitPayload, cwd);

          // Stop accepting new connections immediately before finishing response
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          server.close(() => {
            finish(result);
          });
          sendJson(res, 200, result, true);
          res.on('finish', () => {
            if (typeof server.closeAllConnections === 'function') {
              server.closeAllConnections();
            }
          });
          return;
        }

        if (pathname === '/api/cancel') {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          server.close(() => {
            finish({ cancelled: true });
          });
          sendJson(res, 200, { ok: true, cancelled: true }, true);
          res.on('finish', () => {
            if (typeof server.closeAllConnections === 'function') {
              server.closeAllConnections();
            }
          });
          return;
        }

        if (pathname === '/api/mode') {
          const body = await readJsonBody(req);
          const parsed = SetModePayloadSchema.parse(body);
          const updated = setProtectionMode(parsed.mode);
          sessionState.protectionMode = updated.protectionMode;
          sendJson(res, 200, { ok: true, protectionMode: updated.protectionMode });
          return;
        }

        if (pathname === '/api/vault') {
          const body = await readJsonBody(req);
          const out = executeVaultOp(body, cwd);
          const cfg = loadConfig();
          sessionState.protectionMode = cfg.protectionMode;
          sessionState.protectedFiles = cfg.protectedFiles;
          sessionState.keychainKeys = listKeychainKeys();
          sendJson(res, 200, out);
          return;
        }

        sendJson(res, 404, { error: 'Not Found' });
        return;
      }

      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Request failed';
      if (!res.headersSent) {
        sendJson(res, 400, { ok: false, error: msg });
      }
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    await closeServer();
    throw new Error('Failed to bind ephemeral 127.0.0.1 port');
  }

  const port = addr.port;
  expectedHost = `127.0.0.1:${port}`;
  origin = `http://${expectedHost}`;
  const url = `${origin}/fill/${token}`;

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      void closeServer().then(() => finish({ cancelled: true, timedOut: true }));
    }, timeoutMs);
    timer.unref();
  }

  if (!options.noOpen) {
    openBrowserUrl(url);
  }

  return {
    url,
    origin,
    port,
    token,
    waitForResult,
    close: async () => {
      await closeServer();
      finish({ cancelled: true });
    },
  };
}

export async function runWebBridge(
  payload: FormViewPayload,
  options: WebBridgeOptions = {}
): Promise<WebBridgeResult> {
  const handle = await startWebBridge(payload, options);
  return handle.waitForResult;
}
