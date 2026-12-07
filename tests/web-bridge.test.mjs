import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildFormViewPayload,
  startWebBridge,
} from '../dist/server/web-bridge.mjs';
import { loadConfig } from '../dist/core/config.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST_UI_HTML = resolve(__dirname, '../dist/ui/form.html');

function rawHttpRequest({ host = '127.0.0.1', port, path, method = 'GET', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: host,
        port,
        path,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

describe('BlindFill Web Bridge server', () => {
  let tmpRoot;
  let workspaceDir;
  let configDir;
  let mockKeychainFile;
  let fallbackHtmlPath;
  let prevConfigDir;
  let prevKeychainMock;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'blindfill-bridge-test-'));
    workspaceDir = join(tmpRoot, 'repo');
    configDir = join(tmpRoot, 'config');
    mockKeychainFile = join(tmpRoot, 'keychain-mock.json');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(join(workspaceDir, '.git'), { recursive: true });

    assert.ok(existsSync(DIST_UI_HTML), 'dist/ui/form.html must exist before running web-bridge tests');
    fallbackHtmlPath = DIST_UI_HTML;

    prevConfigDir = process.env.BLINDFILL_CONFIG_DIR;
    prevKeychainMock = process.env.BLINDFILL_KEYCHAIN_MOCK_FILE;
    process.env.BLINDFILL_CONFIG_DIR = configDir;
    process.env.BLINDFILL_KEYCHAIN_MOCK_FILE = mockKeychainFile;
  });

  afterEach(() => {
    if (prevConfigDir === undefined) {
      delete process.env.BLINDFILL_CONFIG_DIR;
    } else {
      process.env.BLINDFILL_CONFIG_DIR = prevConfigDir;
    }
    if (prevKeychainMock === undefined) {
      delete process.env.BLINDFILL_KEYCHAIN_MOCK_FILE;
    } else {
      process.env.BLINDFILL_KEYCHAIN_MOCK_FILE = prevKeychainMock;
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('binds only on 127.0.0.1, rejects missing/wrong token and forged Host with 403, and serves HTML without old plaintext', async () => {
    const oldSecret = 'OLD_EXISTING_SECRET_DO_NOT_LEAK_999';
    writeFileSync(
      join(workspaceDir, '.env'),
      `EXISTING_KEY=${oldSecret}\n`,
      'utf8'
    );

    const payload = buildFormViewPayload(
      {
        title: 'API Keys',
        targetFile: '.env',
        fields: [
          { key: 'EXISTING_KEY', type: 'secret' },
          { key: 'NEW_API_KEY', type: 'secret', required: true },
        ],
      },
      workspaceDir
    );

    const handle = await startWebBridge(payload, {
      cwd: workspaceDir,
      noOpen: true,
      timeoutMs: 30_000,
      uiHtmlPath: fallbackHtmlPath,
    });

    try {
      assert.ok(handle.origin.startsWith('http://127.0.0.1:'));
      assert.equal(handle.url, `http://127.0.0.1:${handle.port}/fill/${handle.token}`);
      assert.equal(handle.token.length, 64);

      // Wrong token on GET -> 403
      const wrongGet = await rawHttpRequest({
        port: handle.port,
        path: '/fill/deadbeef',
        headers: { Host: `127.0.0.1:${handle.port}` },
      });
      assert.equal(wrongGet.statusCode, 403);

      // Missing path/token -> 403
      const rootGet = await rawHttpRequest({
        port: handle.port,
        path: '/',
        headers: { Host: `127.0.0.1:${handle.port}` },
      });
      assert.equal(rootGet.statusCode, 403);

      // Forged Host header (DNS rebinding attempt) -> 403
      const forgedHost = await rawHttpRequest({
        port: handle.port,
        path: `/fill/${handle.token}`,
        headers: { Host: 'evil.example.com' },
      });
      assert.equal(forgedHost.statusCode, 403);

      // Forged Origin header -> 403
      const forgedOrigin = await rawHttpRequest({
        port: handle.port,
        path: `/fill/${handle.token}`,
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: 'https://evil.example.com',
        },
      });
      assert.equal(forgedOrigin.statusCode, 403);

      // POST without X-BlindFill-Token -> 403
      const noTokenPost = await rawHttpRequest({
        port: handle.port,
        path: '/api/mode',
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'lightweight' }),
      });
      assert.equal(noTokenPost.statusCode, 403);

      // POST with wrong X-BlindFill-Token -> 403
      const badTokenPost = await rawHttpRequest({
        port: handle.port,
        path: '/api/mode',
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          'Content-Type': 'application/json',
          'X-BlindFill-Token': '0'.repeat(64),
        },
        body: JSON.stringify({ mode: 'lightweight' }),
      });
      assert.equal(badTokenPost.statusCode, 403);

      // Valid GET /fill/<token> -> 200 with self-contained HTML, injected session, and NO old plaintext
      const validGet = await rawHttpRequest({
        port: handle.port,
        path: `/fill/${handle.token}`,
        headers: { Host: `127.0.0.1:${handle.port}` },
      });
      assert.equal(validGet.statusCode, 200);
      assert.match(validGet.headers['content-type'] || '', /text\/html/);
      assert.ok(validGet.body.includes('window.__BLINDFILL_SESSION__'));
      assert.ok(validGet.body.includes(handle.token));
      assert.ok(!validGet.body.includes(oldSecret));
      assert.ok(!validGet.body.includes('DO_NOT_LEAK'));
      assert.ok(!/<script[^>]+src=["']https?:/i.test(validGet.body));
      assert.ok(!/<link[^>]+href=["']https?:/i.test(validGet.body));
    } finally {
      await handle.close();
    }
  });

  it('POST /api/mode toggles protection mode and persists to config', async () => {
    const payload = buildFormViewPayload(
      {
        title: 'Mode Test',
        targetFile: '.env',
        fields: [{ key: 'DEMO_KEY', type: 'secret' }],
      },
      workspaceDir
    );

    const handle = await startWebBridge(payload, {
      cwd: workspaceDir,
      noOpen: true,
      timeoutMs: 30_000,
      uiHtmlPath: fallbackHtmlPath,
    });

    try {
      assert.equal(loadConfig().protectionMode, 'balanced');

      const res1 = await rawHttpRequest({
        port: handle.port,
        path: '/api/mode',
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          'Content-Type': 'application/json',
          'X-BlindFill-Token': handle.token,
        },
        body: JSON.stringify({ mode: 'lightweight' }),
      });
      assert.equal(res1.statusCode, 200);
      assert.deepEqual(JSON.parse(res1.body), { ok: true, protectionMode: 'lightweight' });
      assert.equal(loadConfig().protectionMode, 'lightweight');

      const res2 = await rawHttpRequest({
        port: handle.port,
        path: '/api/mode',
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          'Content-Type': 'application/json',
          'X-BlindFill-Token': handle.token,
        },
        body: JSON.stringify({ mode: 'balanced' }),
      });
      assert.equal(res2.statusCode, 200);
      assert.deepEqual(JSON.parse(res2.body), { ok: true, protectionMode: 'balanced' });
      assert.equal(loadConfig().protectionMode, 'balanced');
    } finally {
      await handle.close();
    }
  });

  it('valid POST /api/submit writes target file, returns sanitized JSON, and immediately closes server', async () => {
    const newSecret = 'sk_live_bridge_submitted_secret_888';
    const payload = buildFormViewPayload(
      {
        title: 'Submit Test',
        targetFile: '.env',
        fields: [{ key: 'STRIPE_KEY', type: 'secret', required: true }],
      },
      workspaceDir
    );

    const handle = await startWebBridge(payload, {
      cwd: workspaceDir,
      noOpen: true,
      timeoutMs: 30_000,
      uiHtmlPath: fallbackHtmlPath,
    });

    const submitRes = await rawHttpRequest({
      port: handle.port,
      path: '/api/submit',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${handle.port}`,
        'Content-Type': 'application/json',
        'X-BlindFill-Token': handle.token,
      },
      body: JSON.stringify({
        entries: [{ key: 'STRIPE_KEY', value: newSecret }],
      }),
    });

    assert.equal(submitRes.statusCode, 200);
    const jsonBody = JSON.parse(submitRes.body);
    assert.equal(jsonBody.ok, true);
    assert.deepEqual(jsonBody.savedKeys, ['STRIPE_KEY']);
    assert.equal(jsonBody.gitIgnored, true);
    assert.ok(!submitRes.body.includes(newSecret));

    const bridgeResult = await handle.waitForResult;
    assert.equal(bridgeResult.ok, true);
    assert.deepEqual(bridgeResult.savedKeys, ['STRIPE_KEY']);
    assert.ok(!JSON.stringify(bridgeResult).includes(newSecret));

    // File must be written on disk
    const envOnDisk = readFileSync(join(workspaceDir, '.env'), 'utf8');
    assert.ok(envOnDisk.includes(`STRIPE_KEY=${newSecret}`));

    // Subsequent request must fail with connection refused (server closed immediately)
    await assert.rejects(
      () =>
        rawHttpRequest({
          port: handle.port,
          path: `/fill/${handle.token}`,
          headers: { Host: `127.0.0.1:${handle.port}` },
        }),
      (err) => {
        return err && (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET');
      }
    );
  });
});
