import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applySubmission,
  evaluateRiskWarning,
  inspectTargetKeys,
} from '../dist/core/writer.mjs';
import { loadConfig } from '../dist/core/config.mjs';
import {
  listKeychainKeys,
  readFromKeychain,
  saveToKeychain,
} from '../dist/core/keychain.mjs';

describe('BlindFill core writer', () => {
  let tmpRoot;
  let workspaceDir;
  let configDir;
  let mockKeychainFile;
  let prevConfigDir;
  let prevKeychainMock;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'blindfill-writer-test-'));
    workspaceDir = join(tmpRoot, 'repo');
    configDir = join(tmpRoot, 'config');
    mockKeychainFile = join(tmpRoot, 'keychain-mock.json');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(join(workspaceDir, '.git'), { recursive: true });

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

  it('.env preserves comments/order, quotes/escapes safely, keeps blank/existing values, enforces 0600, and adds .gitignore idempotently', () => {
    const envPath = join(workspaceDir, '.env');
    const initialEnv = [
      '# Top header comment',
      'APP_NAME=my-app',
      '',
      '# Database credentials',
      'DB_PASS=old_super_secret_98765',
      'export API_KEY=initial_key_111',
      '# Trailing note',
      'UNCHANGED_KEY=stay_put',
      '',
    ].join('\n');
    writeFileSync(envPath, initialEnv, 'utf8');

    const complexSecret = 'p@ss "word" with spaces\nline2\\slash #notcomment';
    const result1 = applySubmission(
      {
        targetFile: '.env',
        format: 'dotenv',
        autoGitignore: true,
        entries: [
          { key: 'DB_PASS', value: '' }, // leave blank -> keep existing
          { key: 'API_KEY', value: complexSecret },
          { key: 'NEW_TOKEN', value: 'tok_live_abc123' },
        ],
      },
      workspaceDir
    );

    assert.equal(result1.ok, true);
    assert.deepEqual(result1.savedKeys, ['API_KEY', 'NEW_TOKEN']);
    assert.deepEqual(result1.skippedKeys, ['DB_PASS']);
    assert.equal(result1.gitIgnored, true);

    // Zero plaintext in return value
    const serializedResult = JSON.stringify(result1);
    assert.ok(!serializedResult.includes('old_super_secret_98765'));
    assert.ok(!serializedResult.includes('tok_live_abc123'));
    assert.ok(!serializedResult.includes('p@ss'));

    // File permissions must be 0600
    const mode = statSync(envPath).mode & 0o777;
    assert.equal(mode, 0o600);

    // Check contents preserve comments, order, export prefix, and quoting/escaping
    const written = readFileSync(envPath, 'utf8');
    const lines = written.trimEnd().split('\n');
    assert.equal(lines[0], '# Top header comment');
    assert.equal(lines[1], 'APP_NAME=my-app');
    assert.equal(lines[2], '');
    assert.equal(lines[3], '# Database credentials');
    assert.equal(lines[4], 'DB_PASS=old_super_secret_98765');
    assert.equal(
      lines[5],
      'export API_KEY="p@ss \\"word\\" with spaces\\nline2\\\\slash #notcomment"'
    );
    assert.equal(lines[6], '# Trailing note');
    assert.equal(lines[7], 'UNCHANGED_KEY=stay_put');
    assert.equal(lines[8], 'NEW_TOKEN=tok_live_abc123');

    // .gitignore created with marker
    const gitignorePath = join(workspaceDir, '.gitignore');
    assert.ok(existsSync(gitignorePath));
    const gi1 = readFileSync(gitignorePath, 'utf8');
    assert.match(gi1, /# Added by BlindFill/);
    assert.match(gi1, /^\.env$/m);

    // Idempotent second write must not duplicate .gitignore entries
    applySubmission(
      {
        targetFile: '.env',
        format: 'dotenv',
        autoGitignore: true,
        entries: [{ key: 'NEW_TOKEN', value: 'tok_live_xyz789' }],
      },
      workspaceDir
    );
    const gi2 = readFileSync(gitignorePath, 'utf8');
    assert.equal(gi2, gi1);

    // Written file should be registered in protectedFiles
    const cfg = loadConfig();
    assert.ok(cfg.protectedFiles.some((p) => p.endsWith('/.env')));
  });

  it('json merges nested dot-paths while preserving unrelated keys and setting 0600', () => {
    const jsonPath = join(workspaceDir, 'config.secrets.json');
    writeFileSync(
      jsonPath,
      JSON.stringify(
        {
          app: { name: 'demo', debug: false },
          database: { host: 'localhost', password: 'old_db_password' },
        },
        null,
        2
      ) + '\n',
      'utf8'
    );

    const res = applySubmission(
      {
        targetFile: 'config.secrets.json',
        entries: [
          { key: 'DB_PASSWORD', targetPath: 'database.password', value: 'new_json_secret_555' },
          { key: 'STRIPE_KEY', targetPath: 'providers.stripe.secretKey', value: 'sk_test_999' },
          { key: 'KEEP_ME', targetPath: 'database.host', keepExisting: true },
        ],
      },
      workspaceDir
    );

    assert.equal(res.ok, true);
    assert.deepEqual(res.savedKeys, ['DB_PASSWORD', 'STRIPE_KEY']);
    assert.deepEqual(res.skippedKeys, ['KEEP_ME']);
    assert.equal(statSync(jsonPath).mode & 0o777, 0o600);

    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'));
    assert.deepEqual(parsed, {
      app: { name: 'demo', debug: false },
      database: { host: 'localhost', password: 'new_json_secret_555' },
      providers: { stripe: { secretKey: 'sk_test_999' } },
    });
  });

  it('yaml merges nested dot-paths while preserving comments', () => {
    const yamlPath = join(workspaceDir, 'app.secrets.yaml');
    const initialYaml = [
      '# Main service configuration',
      'service:',
      '  name: blindfill-demo # keep inline comment',
      '  auth:',
      '    # API secret comment',
      '    token: old_yaml_token',
      '',
    ].join('\n');
    writeFileSync(yamlPath, initialYaml, 'utf8');

    const res = applySubmission(
      {
        targetFile: 'app.secrets.yaml',
        entries: [
          { key: 'AUTH_TOKEN', targetPath: 'service.auth.token', value: 'yaml_secret_777' },
          { key: 'REDIS_PASS', targetPath: 'cache.redis.password', value: 'redis_pw_888' },
        ],
      },
      workspaceDir
    );

    assert.equal(res.ok, true);
    assert.equal(statSync(yamlPath).mode & 0o777, 0o600);

    const updatedYaml = readFileSync(yamlPath, 'utf8');
    assert.ok(updatedYaml.includes('# Main service configuration'));
    assert.ok(updatedYaml.includes('# keep inline comment'));
    assert.ok(updatedYaml.includes('# API secret comment'));
    assert.ok(updatedYaml.includes('yaml_secret_777'));
    assert.ok(updatedYaml.includes('redis_pw_888'));
  });

  it('template substitutes {{KEY}} placeholders from templateFile to targetFile', () => {
    const tplPath = join(workspaceDir, 'config.tpl');
    const outPath = join(workspaceDir, 'rendered.conf');
    writeFileSync(
      tplPath,
      [
        '# Rendered config',
        'endpoint = "{{API_URL}}"',
        'secret = "{{API_SECRET}}"',
        'optional = "{{OPTIONAL_TOKEN}}"',
        '',
      ].join('\n'),
      'utf8'
    );

    const res = applySubmission(
      {
        targetFile: 'rendered.conf',
        format: 'template',
        templateFile: 'config.tpl',
        entries: [
          { key: 'API_URL', value: 'https://api.example.test' },
          { key: 'API_SECRET', value: 'tpl_super_secret_42' },
        ],
      },
      workspaceDir
    );

    assert.equal(res.ok, true);
    assert.equal(statSync(outPath).mode & 0o777, 0o600);
    const rendered = readFileSync(outPath, 'utf8');
    assert.ok(rendered.includes('endpoint = "https://api.example.test"'));
    assert.ok(rendered.includes('secret = "tpl_super_secret_42"'));
    assert.ok(rendered.includes('optional = "{{OPTIONAL_TOKEN}}"'));

    const inspected = inspectTargetKeys(
      'rendered.conf',
      'template',
      ['API_URL', 'API_SECRET', 'OPTIONAL_TOKEN'],
      workspaceDir,
      'config.tpl'
    );
    assert.equal(inspected.exists, true);
    assert.deepEqual(inspected.keys, {
      API_URL: 'set',
      API_SECRET: 'set',
      OPTIONAL_TOKEN: 'missing',
    });
    assert.ok(!JSON.stringify(inspected).includes('tpl_super_secret_42'));
  });

  it('inspectTargetKeys never leaks any plaintext or substring across dotenv/json/yaml', () => {
    const secretA = 'SUPER_SECRET_DOTENV_TOKEN_9f8e7d6c';
    const secretB = 'JSON_PRIVATE_KEY_abc123xyz789';
    const secretC = 'YAML_CREDENTIAL_qwerty987654';

    writeFileSync(
      join(workspaceDir, '.env'),
      `OPENAI_API_KEY=${secretA}\nEMPTY_KEY=\n`,
      'utf8'
    );
    writeFileSync(
      join(workspaceDir, 'creds.json'),
      JSON.stringify({ nested: { key: secretB, empty: '' } }),
      'utf8'
    );
    writeFileSync(
      join(workspaceDir, 'creds.yaml'),
      `auth:\n  secret: ${secretC}\n`,
      'utf8'
    );

    const envInspect = inspectTargetKeys(
      '.env',
      'dotenv',
      ['OPENAI_API_KEY', 'EMPTY_KEY', 'MISSING_KEY'],
      workspaceDir
    );
    assert.equal(envInspect.exists, true);
    assert.deepEqual(envInspect.keys, {
      OPENAI_API_KEY: 'set',
      EMPTY_KEY: 'missing',
      MISSING_KEY: 'missing',
    });
    assert.deepEqual(envInspect.allKeys, ['OPENAI_API_KEY']);

    const jsonInspect = inspectTargetKeys(
      'creds.json',
      'json',
      ['nested.key', 'nested.empty', 'nested.absent'],
      workspaceDir
    );
    assert.deepEqual(jsonInspect.keys, {
      'nested.key': 'set',
      'nested.empty': 'missing',
      'nested.absent': 'missing',
    });

    const yamlInspect = inspectTargetKeys(
      'creds.yaml',
      'yaml',
      ['auth.secret', 'auth.other'],
      workspaceDir
    );
    assert.deepEqual(yamlInspect.keys, {
      'auth.secret': 'set',
      'auth.other': 'missing',
    });

    const combined = JSON.stringify({ envInspect, jsonInspect, yamlInspect });
    for (const needle of [
      secretA,
      '9f8e7d6c',
      'SUPER_SECRET',
      secretB,
      'abc123xyz789',
      secretC,
      'qwerty987654',
    ]) {
      assert.ok(!combined.includes(needle), `Plaintext leak detected for ${needle}`);
    }
  });

  it('supports Keychain saveToKeychain and server-side useKeychainKey reuse without exposing plaintext', () => {
    const kcSecret = 'kc_live_reused_secret_424242';
    saveToKeychain('EXISTING_OPENAI_KEY', kcSecret);
    assert.deepEqual(listKeychainKeys(), ['EXISTING_OPENAI_KEY']);

    const newSecret = 'brand_new_stripe_secret_737373';
    const res = applySubmission(
      {
        targetFile: '.env.local',
        format: 'dotenv',
        entries: [
          { key: 'OPENAI_API_KEY', useKeychainKey: 'EXISTING_OPENAI_KEY' },
          {
            key: 'STRIPE_SECRET_KEY',
            value: newSecret,
            saveToKeychain: true,
            keychainName: 'MY_STRIPE_KEY',
          },
        ],
      },
      workspaceDir
    );

    assert.equal(res.ok, true);
    assert.deepEqual(res.savedKeys, ['OPENAI_API_KEY', 'STRIPE_SECRET_KEY']);
    assert.deepEqual(res.keychainSavedKeys, ['MY_STRIPE_KEY']);

    const resStr = JSON.stringify(res);
    assert.ok(!resStr.includes(kcSecret));
    assert.ok(!resStr.includes(newSecret));

    const envContent = readFileSync(join(workspaceDir, '.env.local'), 'utf8');
    assert.ok(envContent.includes(`OPENAI_API_KEY=${kcSecret}`));
    assert.ok(envContent.includes(`STRIPE_SECRET_KEY=${newSecret}`));

    assert.equal(readFromKeychain('MY_STRIPE_KEY'), newSecret);
    assert.deepEqual(listKeychainKeys(), ['EXISTING_OPENAI_KEY', 'MY_STRIPE_KEY']);
  });

  it('rejects prototype pollution segments in JSON/YAML paths and flags risky target paths', () => {
    assert.throws(
      () =>
        applySubmission(
          {
            targetFile: 'bad.json',
            format: 'json',
            entries: [{ key: 'X', targetPath: '__proto__.polluted', value: 'yes' }],
          },
          workspaceDir
        ),
      /Forbidden path segment/
    );

    const warnOutside = evaluateRiskWarning('/etc/hosts', workspaceDir);
    assert.ok(warnOutside && warnOutside.includes('sensitive directory'));

    const warnSafe = evaluateRiskWarning('.env', workspaceDir);
    assert.equal(warnSafe, undefined);
  });
});
