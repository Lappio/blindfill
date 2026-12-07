import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_BIN = resolve(__dirname, '../dist/mcp-server.mjs');

class StdioMcpClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let nlIdx;
      while ((nlIdx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, nlIdx).trim();
        this.buffer = this.buffer.slice(nlIdx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej, timer } = this.pending.get(msg.id);
          clearTimeout(timer);
          this.pending.delete(msg.id);
          if (msg.error) {
            rej(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
          } else {
            res(msg.result);
          }
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });

    child.on('exit', (code, signal) => {
      for (const [, { reject: rej, timer }] of this.pending) {
        clearTimeout(timer);
        rej(new Error(`MCP server exited early (code=${code}, signal=${signal}): ${this.stderr}`));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}, timeoutMs = 10_000) {
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params,
    });
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`Timed out waiting for RPC "${method}". stderr=${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: res, reject: rej, timer });
      this.child.stdin.write(`${payload}\n`);
    });
  }

  notify(method, params = {}) {
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method,
      params,
    });
    this.child.stdin.write(`${payload}\n`);
  }

  async close() {
    if (this.child.exitCode !== null || this.child.killed) {
      return;
    }
    this.child.stdin.end();
    await new Promise((res) => {
      const killTimer = setTimeout(() => {
        try {
          this.child.kill('SIGKILL');
        } catch {
          // ignore
        }
        res();
      }, 2_000);
      this.child.once('exit', () => {
        clearTimeout(killTimer);
        res();
      });
    });
  }
}

describe('BlindFill MCP server (--mode=mcp-app)', () => {
  let tmpRoot;
  let workspaceDir;
  let configDir;
  let mockKeychainFile;
  let client;

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'blindfill-mcp-test-'));
    workspaceDir = join(tmpRoot, 'repo');
    configDir = join(tmpRoot, 'config');
    mockKeychainFile = join(tmpRoot, 'keychain-mock.json');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(join(workspaceDir, '.git'), { recursive: true });

    const child = spawn(process.execPath, [MCP_SERVER_BIN, '--mode=mcp-app'], {
      cwd: workspaceDir,
      env: {
        ...process.env,
        BLINDFILL_CONFIG_DIR: configDir,
        BLINDFILL_KEYCHAIN_MOCK_FILE: mockKeychainFile,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    client = new StdioMcpClient(child);

    const initRes = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'blindfill-test-harness', version: '1.0.0' },
    });
    assert.equal(initRes.serverInfo?.name, 'blindfill');
    client.notify('notifications/initialized', {});
  });

  afterEach(async () => {
    if (client) {
      await client.close();
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('tools/list exposes model tools and marks app-only tools with visibility: ["app"]', async () => {
    const res = await client.request('tools/list');
    assert.ok(Array.isArray(res.tools));
    const byName = new Map(res.tools.map((t) => [t.name, t]));

    // Model + App UI tools
    const reqForm = byName.get('blindfill_request_form');
    assert.ok(reqForm, 'blindfill_request_form should be registered');
    assert.equal(reqForm._meta?.ui?.resourceUri, 'ui://blindfill/form.html');

    const openVault = byName.get('blindfill_open_vault');
    assert.ok(openVault, 'blindfill_open_vault should be registered');
    assert.equal(openVault._meta?.ui?.resourceUri, 'ui://blindfill/form.html');
    const entrypoints = openVault._meta?.['com.google.antigravity/ui']?.entrypoints;
    assert.ok(Array.isArray(entrypoints));
    assert.ok(entrypoints.some((e) => e.type === 'aux_pane'));
    assert.ok(entrypoints.some((e) => e.type === 'global'));

    // Model-only read tools
    assert.ok(byName.get('blindfill_check_keys'));
    assert.ok(byName.get('blindfill_get_status'));

    // App-only tools must declare visibility: ["app"]
    for (const appToolName of ['app_submit_form', 'app_set_mode', 'app_vault_ops']) {
      const tool = byName.get(appToolName);
      assert.ok(tool, `${appToolName} should be registered`);
      assert.deepEqual(
        tool._meta?.ui?.visibility,
        ['app'],
        `${appToolName} must have _meta.ui.visibility = ["app"]`
      );
    }
  });

  it('resources/read of ui://blindfill/form.html returns text/html;profile=mcp-app with self-contained HTML', async () => {
    const listRes = await client.request('resources/list');
    assert.ok(
      listRes.resources.some((r) => r.uri === 'ui://blindfill/form.html'),
      'ui://blindfill/form.html should appear in resources/list'
    );

    const readRes = await client.request('resources/read', {
      uri: 'ui://blindfill/form.html',
    });
    assert.ok(Array.isArray(readRes.contents) && readRes.contents.length === 1);
    const [content] = readRes.contents;
    assert.equal(content.uri, 'ui://blindfill/form.html');
    assert.equal(content.mimeType, 'text/html;profile=mcp-app');
    assert.equal(typeof content.text, 'string');
    assert.ok(content.text.length > 500, 'Expected non-empty bundled HTML');
    assert.match(content.text, /<!doctype html>/i);
    assert.match(content.text, /<style[\s>]/i);
    assert.match(content.text, /<script[\s>]/i);

    // Must not reference any external scripts or stylesheets (strict CSP)
    assert.ok(!/<script[^>]+src=["']https?:/i.test(content.text));
    assert.ok(!/<link[^>]+href=["']https?:/i.test(content.text));
    assert.ok(!/@import\s+(?:url\()?["']?https?:/i.test(content.text));
  });

  it('app_submit_form -> blindfill_check_keys -> blindfill_get_status preserves zero plaintext in all outputs', async () => {
    const oldSecret = 'OLD_MCP_SECRET_VAL_11111';
    const newSecret = 'NEW_MCP_SECRET_VAL_99999';
    writeFileSync(join(workspaceDir, '.env'), `EXISTING_KEY=${oldSecret}\n`, 'utf8');

    // 1. Request form (mcp-app mode returns ViewPayload without plaintext)
    const formRes = await client.request('tools/call', {
      name: 'blindfill_request_form',
      arguments: {
        title: 'Configure Secrets',
        targetFile: '.env',
        cwd: workspaceDir,
        fields: [
          { key: 'EXISTING_KEY', type: 'secret' },
          { key: 'OPENAI_API_KEY', type: 'secret', required: true },
        ],
      },
    });
    assert.equal(formRes.isError, undefined);
    const formPayload = formRes.structuredContent;
    assert.equal(formPayload.mode, 'form');
    assert.equal(formPayload.fields[0].existsInTarget, true);
    assert.equal(formPayload.fields[1].existsInTarget, false);
    assert.ok(!JSON.stringify(formRes).includes(oldSecret));

    // 2. Submit via app_submit_form
    const submitRes = await client.request('tools/call', {
      name: 'app_submit_form',
      arguments: {
        sessionId: formPayload.sessionId,
        targetFile: '.env',
        cwd: workspaceDir,
        entries: [
          { key: 'EXISTING_KEY', value: '' },
          {
            key: 'OPENAI_API_KEY',
            value: newSecret,
            saveToKeychain: true,
            keychainName: 'OPENAI_API_KEY',
          },
        ],
      },
    });
    assert.equal(submitRes.isError, undefined);
    assert.equal(submitRes.structuredContent?.ok, true);
    assert.deepEqual(submitRes.structuredContent?.savedKeys, ['OPENAI_API_KEY']);
    assert.deepEqual(submitRes.structuredContent?.skippedKeys, ['EXISTING_KEY']);
    assert.ok(!JSON.stringify(submitRes).includes(newSecret));
    assert.ok(!JSON.stringify(submitRes).includes(oldSecret));

    // Verify file on disk
    const envPath = join(workspaceDir, '.env');
    assert.equal(statSync(envPath).mode & 0o777, 0o600);
    const envText = readFileSync(envPath, 'utf8');
    assert.ok(envText.includes(`EXISTING_KEY=${oldSecret}`));
    assert.ok(envText.includes(`OPENAI_API_KEY=${newSecret}`));

    // 3. Check keys via model tool
    const checkRes = await client.request('tools/call', {
      name: 'blindfill_check_keys',
      arguments: {
        targetFile: '.env',
        keys: ['EXISTING_KEY', 'OPENAI_API_KEY', 'ABSENT_KEY'],
        cwd: workspaceDir,
      },
    });
    assert.equal(checkRes.isError, undefined);
    assert.deepEqual(checkRes.structuredContent?.keys, {
      EXISTING_KEY: 'set',
      OPENAI_API_KEY: 'set',
      ABSENT_KEY: 'missing',
    });
    assert.ok(!JSON.stringify(checkRes).includes(newSecret));
    assert.ok(!JSON.stringify(checkRes).includes(oldSecret));

    // 4. Open vault with empty args {} and switch mode via app_set_mode
    const vaultRes = await client.request('tools/call', {
      name: 'blindfill_open_vault',
      arguments: {},
    });
    assert.equal(vaultRes.structuredContent?.mode, 'vault');
    assert.deepEqual(vaultRes.structuredContent?.keychainKeys, ['OPENAI_API_KEY']);
    assert.ok(!JSON.stringify(vaultRes).includes(newSecret));

    const modeRes = await client.request('tools/call', {
      name: 'app_set_mode',
      arguments: { mode: 'lightweight' },
    });
    assert.equal(modeRes.structuredContent?.protectionMode, 'lightweight');

    const statusRes = await client.request('tools/call', {
      name: 'blindfill_get_status',
      arguments: {},
    });
    assert.equal(statusRes.structuredContent?.protectionMode, 'lightweight');
    assert.deepEqual(statusRes.structuredContent?.keychainKeys, ['OPENAI_API_KEY']);
    assert.ok(!JSON.stringify(statusRes).includes(newSecret));

    // 5. Vault op delete_keychain
    const delRes = await client.request('tools/call', {
      name: 'app_vault_ops',
      arguments: { action: 'delete_keychain', key: 'OPENAI_API_KEY' },
    });
    assert.equal(delRes.structuredContent?.deleted, true);
    assert.deepEqual(delRes.structuredContent?.keychainKeys, []);

    // Verify stderr never leaked any secret
    assert.ok(!client.stderr.includes(newSecret));
    assert.ok(!client.stderr.includes(oldSecret));
  });
});
