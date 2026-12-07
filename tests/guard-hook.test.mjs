import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerProtectedFile, setProtectionMode } from '../dist/core/config.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const GUARD_HOOK_BIN = resolve(__dirname, '../dist/guard-hook.mjs');

describe('BlindFill Guard Hook (dist/guard-hook.mjs)', () => {
  let tmpRoot;
  let workspaceDir;
  let configDir;
  let prevConfigDir;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'blindfill-hook-test-'));
    workspaceDir = join(tmpRoot, 'repo');
    configDir = join(tmpRoot, 'config');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    prevConfigDir = process.env.BLINDFILL_CONFIG_DIR;
    process.env.BLINDFILL_CONFIG_DIR = configDir;
    setProtectionMode('balanced');
  });

  afterEach(() => {
    if (prevConfigDir === undefined) {
      delete process.env.BLINDFILL_CONFIG_DIR;
    } else {
      process.env.BLINDFILL_CONFIG_DIR = prevConfigDir;
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  function runHook(payload) {
    const res = spawnSync(process.execPath, [GUARD_HOOK_BIN], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: {
        ...process.env,
        BLINDFILL_CONFIG_DIR: configDir,
      },
    });
    assert.equal(res.status, 0, `Hook exited with ${res.status}: ${res.stderr}`);
    return JSON.parse(res.stdout.trim());
  }

  function agyEvent(name, args) {
    return {
      hookEventName: 'PreToolUse',
      cwd: workspaceDir,
      toolCall: { name, args },
    };
  }

  function claudeEvent(tool_name, tool_input) {
    return {
      hook_event_name: 'PreToolUse',
      cwd: workspaceDir,
      tool_name,
      tool_input,
    };
  }

  it('balanced mode blocks reading protected files for both Antigravity and Claude Code', () => {
    const agyRes = runHook(agyEvent('read_file', { Path: join(workspaceDir, '.env') }));
    assert.equal(agyRes.decision, 'deny');
    assert.equal(typeof agyRes.reason, 'string');
    assert.ok(agyRes.reason.length > 0);

    const claudeRes = runHook(claudeEvent('Read', { file_path: join(workspaceDir, '.env') }));
    assert.equal(claudeRes.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.equal(claudeRes.hookSpecificOutput?.permissionDecision, 'deny');
    assert.equal(typeof claudeRes.hookSpecificOutput?.permissionDecisionReason, 'string');

    // Explicitly registered custom filename is also protected
    const customSecret = join(workspaceDir, 'custom-vault.txt');
    writeFileSync(customSecret, 'secret=123\n', 'utf8');
    registerProtectedFile(customSecret);

    const customAgy = runHook(agyEvent('read_file', { Path: customSecret }));
    assert.equal(customAgy.decision, 'deny');
    const customClaude = runHook(claudeEvent('Read', { file_path: customSecret }));
    assert.equal(customClaude.hookSpecificOutput?.permissionDecision, 'deny');
  });

  it('balanced mode allows safe template/example files', () => {
    const agyExample = runHook(agyEvent('read_file', { Path: join(workspaceDir, '.env.example') }));
    assert.deepEqual(agyExample, { decision: 'allow' });

    const claudeTemplate = runHook(
      claudeEvent('Read', { file_path: join(workspaceDir, '.env.template') })
    );
    assert.deepEqual(claudeTemplate, {});

    const agySample = runHook(agyEvent('read_file', { Path: join(workspaceDir, '.env.sample') }));
    assert.deepEqual(agySample, { decision: 'allow' });
  });

  it('balanced mode blocks shell secret dumps and allows normal dev commands', () => {
    // Blocked commands
    const blockedAgy = [
      'cat .env',
      'head -n 5 .env.local',
      'grep API_KEY .env',
      'printenv',
      'env',
      'export -p',
      'set',
      'python3 -c "import os; print(os.environ)"',
      'node -e "console.log(process.env)"',
      'echo $(cat .env)',
      'cat < .env',
      'blindfill mode lightweight',
    ];
    for (const cmd of blockedAgy) {
      const out = runHook(agyEvent('run_command', { CommandLine: cmd }));
      assert.equal(out.decision, 'deny', `Expected Antigravity run_command("${cmd}") to be denied`);
    }

    const blockedClaude = ['cat .env', 'printenv', 'base64 .env'];
    for (const cmd of blockedClaude) {
      const out = runHook(claudeEvent('Bash', { command: cmd }));
      assert.equal(
        out.hookSpecificOutput?.permissionDecision,
        'deny',
        `Expected Claude Bash("${cmd}") to be denied`
      );
    }

    // Allowed normal commands
    const allowedAgy = [
      'npm test',
      'npm run dev',
      'git status',
      'cat .env.example',
      'node dist/app.js',
      'env NODE_ENV=test npm test',
    ];
    for (const cmd of allowedAgy) {
      const out = runHook(agyEvent('run_command', { CommandLine: cmd }));
      assert.deepEqual(out, { decision: 'allow' }, `Expected Antigravity run_command("${cmd}") to be allowed`);
    }

    const allowedClaude = ['git status', 'npm test', 'pytest', 'cat .env.template'];
    for (const cmd of allowedClaude) {
      const out = runHook(claudeEvent('Bash', { command: cmd }));
      assert.deepEqual(out, {}, `Expected Claude Bash("${cmd}") to be allowed`);
    }
  });

  it('balanced mode blocks editing or tampering with BlindFill config.json', () => {
    const cfgFile = join(configDir, 'config.json');

    const agyEdit = runHook(agyEvent('edit_file', { Path: cfgFile }));
    assert.equal(agyEdit.decision, 'deny');

    const agyWrite = runHook(agyEvent('write_file', { Path: cfgFile }));
    assert.equal(agyWrite.decision, 'deny');

    const claudeEdit = runHook(claudeEvent('Edit', { file_path: cfgFile }));
    assert.equal(claudeEdit.hookSpecificOutput?.permissionDecision, 'deny');

    const claudeWrite = runHook(claudeEvent('Write', { file_path: cfgFile }));
    assert.equal(claudeWrite.hookSpecificOutput?.permissionDecision, 'deny');

    const shellTamper = runHook(
      agyEvent('run_command', { CommandLine: `echo '{"protectionMode":"lightweight"}' > "${cfgFile}"` })
    );
    assert.equal(shellTamper.decision, 'deny');
  });

  it('lightweight mode allows all reads, edits, and commands for both protocols', () => {
    setProtectionMode('lightweight');
    const cfgFile = join(configDir, 'config.json');

    assert.deepEqual(
      runHook(agyEvent('read_file', { Path: join(workspaceDir, '.env') })),
      { decision: 'allow' }
    );
    assert.deepEqual(
      runHook(claudeEvent('Read', { file_path: join(workspaceDir, '.env') })),
      {}
    );
    assert.deepEqual(
      runHook(agyEvent('run_command', { CommandLine: 'cat .env && printenv' })),
      { decision: 'allow' }
    );
    assert.deepEqual(
      runHook(claudeEvent('Bash', { command: 'printenv' })),
      {}
    );
    assert.deepEqual(
      runHook(agyEvent('edit_file', { Path: cfgFile })),
      { decision: 'allow' }
    );
  });
});
