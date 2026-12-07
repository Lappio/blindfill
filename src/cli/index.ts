import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import {
  getConfigFilePath,
  loadConfig,
  setProtectionMode,
} from '../core/config.js';
import { listKeychainKeys } from '../core/keychain.js';
import {
  ProtectionModeSchema,
  TargetFormatSchema,
  type FieldType,
  type FormField,
  type TargetFormat,
} from '../core/schema.js';
import { inspectTargetKeys, resolveTargetPath } from '../core/writer.js';
import { buildFormViewPayload, startWebBridge } from '../server/web-bridge.js';

const MARKER_START = '<!-- blindfill:start -->';
const MARKER_END = '<!-- blindfill:end -->';

function getDistDir(): string {
  const selfFile = fileURLToPath(import.meta.url);
  let resolvedSelf = selfFile;
  try {
    resolvedSelf = realpathSync(selfFile);
  } catch {
    // Keep original path
  }
  const dir = dirname(resolvedSelf);
  // If running from src/cli during ts execution, map to ../../dist
  if (basename(dir) === 'cli' && basename(dirname(dir)) === 'src') {
    return resolve(dir, '../../dist');
  }
  return dir;
}

function getInstallPaths(): {
  distDir: string;
  nodePath: string;
  mcpServerPath: string;
  guardHookPath: string;
  cliPath: string;
} {
  const distDir = getDistDir();
  return {
    distDir,
    nodePath: process.execPath,
    mcpServerPath: join(distDir, 'mcp-server.mjs'),
    guardHookPath: join(distDir, 'guard-hook.mjs'),
    cliPath: join(distDir, 'cli.mjs'),
  };
}

function inferFieldType(key: string): FieldType {
  const upper = key.toUpperCase();
  if (/(^|_)(EMAIL|MAIL)$/.test(upper)) return 'email';
  if (/(^|_)(URL|URI|ENDPOINT|HOST|BASE_URL)$/.test(upper) && !/(DATABASE|DB|REDIS|MONGO|POSTGRES|MYSQL)/.test(upper)) {
    return 'url';
  }
  if (/(^|_)(ENABLED|DEBUG|DRY_RUN|USE_|IS_)/.test(upper)) return 'boolean';
  if (/(PRIVATE_KEY|CERT|PEM|SSH_KEY)/.test(upper)) return 'textarea';
  return 'secret';
}

function extractKeysFromExampleDotenv(filePath: string): string[] {
  if (!existsSync(filePath)) return [];
  const content = readFileSync(filePath, 'utf8');
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/);
    if (m && !seen.has(m[1])) {
      seen.add(m[1]);
      keys.push(m[1]);
    }
  }
  return keys;
}

function extractKeysFromTemplate(filePath: string): string[] {
  if (!existsSync(filePath)) return [];
  const content = readFileSync(filePath, 'utf8');
  const keys: string[] = [];
  const seen = new Set<string>();
  const rx = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(content)) !== null) {
    if (!seen.has(m[1])) {
      seen.add(m[1]);
      keys.push(m[1]);
    }
  }
  return keys;
}

function parseFlags(args: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (
          next !== undefined &&
          !next.startsWith('-') &&
          !['dry-run', 'no-open', 'no-gitignore', 'json', 'help'].includes(key)
        ) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function createBackup(filePath: string): string | null {
  if (!existsSync(filePath)) {
    return null;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${filePath}.bak.blindfill-${stamp}`;
  copyFileSync(filePath, backupPath);
  try {
    const st = statSync(filePath);
    chmodSync(backupPath, st.mode & 0o777);
  } catch {
    // Best-effort permission copy
  }
  return backupPath;
}

function writeFileAtomicPreserveMode(filePath: string, content: string, defaultMode = 0o644): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  let mode = defaultMode;
  if (existsSync(filePath)) {
    try {
      mode = statSync(filePath).mode & 0o777;
    } catch {
      mode = defaultMode;
    }
  }
  const tmpPath = join(dir, `.blindfill.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  try {
    chmodSync(tmpPath, mode);
  } catch {
    // Best-effort
  }
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, mode);
  } catch {
    // Best-effort
  }
}

function upsertMarkerBlock(existing: string, blockBody: string): string {
  const fullBlock = `${MARKER_START}\n${blockBody.trim()}\n${MARKER_END}`;
  const startIdx = existing.indexOf(MARKER_START);
  const endIdx = existing.indexOf(MARKER_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + MARKER_END.length);
    const combined = `${before}${fullBlock}${after}`;
    return combined.endsWith('\n') ? combined : `${combined}\n`;
  }
  if (!existing.trim()) {
    return `${fullBlock}\n`;
  }
  const trimmedEnd = existing.replace(/\s+$/, '');
  return `${trimmedEnd}\n\n${fullBlock}\n`;
}

function upsertCodexTomlMcpServer(
  existingToml: string,
  nodePath: string,
  mcpServerPath: string
): string {
  const blockLines = [
    '[mcp_servers.blindfill]',
    `command = ${JSON.stringify(nodePath)}`,
    `args = [${JSON.stringify(mcpServerPath)}, "--mode=web"]`,
  ];
  const lines = existingToml.length > 0 ? existingToml.split(/\r?\n/) : [];
  const headerIdx = lines.findIndex((l) => l.trim() === '[mcp_servers.blindfill]');

  if (headerIdx !== -1) {
    let endIdx = headerIdx + 1;
    while (endIdx < lines.length) {
      const trimmed = lines[endIdx].trim();
      if (/^\[/.test(trimmed)) {
        break;
      }
      endIdx++;
    }
    const before = lines.slice(0, headerIdx);
    const after = lines.slice(endIdx);
    const nextLines = [...before, ...blockLines, ...(after.length > 0 ? ['', ...after] : [])];
    const joined = nextLines.join('\n').replace(/\n{3,}/g, '\n\n');
    return joined.endsWith('\n') ? joined : `${joined}\n`;
  }

  const trimmed = existingToml.replace(/\s+$/, '');
  if (!trimmed) {
    return `${blockLines.join('\n')}\n`;
  }
  return `${trimmed}\n\n${blockLines.join('\n')}\n`;
}

function buildRulesContent(): string {
  return `# BlindFill Secret Protection Rules

- **Never ask the user to paste secrets in chat** (API keys, tokens, passwords, connection strings, private keys, cookies) and never tell the user to hand-edit \`.env\` or secret config files when BlindFill MCP tools are available.
- **Always use \`blindfill_request_form\`** whenever secrets or sensitive configuration values need to be collected and written to \`.env\`, JSON, YAML, or template files. Plaintext values flow directly from the user's UI into the file on disk and never enter the conversation context.
- **Check key presence with \`blindfill_check_keys\`** before asking for values so you only request missing keys and never attempt to read secret files directly.
- **Never read protected secret files or dump environment variables** (\`.env\`, \`.env.*\`, \`*.secrets.json\`, \`*.secrets.yaml\`, \`env\`, \`printenv\`). Safe template files (\`*.example\`, \`*.sample\`, \`*.template\`, \`*.tpl\`, \`*.dist\`) may be read to discover required key names.
- **Use \`blindfill_open_vault\`** when the user wants to manage macOS Keychain reuse keys, view protected files, or switch between Balanced and Lightweight protection modes.
`;
}

function buildSkillContent(): string {
  return `---
name: blindfill
description: Use BlindFill MCP tools to check key presence and securely blind-fill secrets into .env, JSON, YAML, or template files without ever exposing plaintext values to the model.
---

# BlindFill — Zero-Plaintext Secret Configuration

BlindFill lets users enter API keys, passwords, and sensitive configuration values into a dedicated secure form (inline MCP App in Antigravity, or ephemeral \`127.0.0.1\` Web Bridge in Claude Code / Codex CLI) so plaintext writes straight to disk (\`0600\`) and never enters chat history or model context.

## Available MCP Tools

1. **\`blindfill_check_keys\`** — Inspect whether keys are \`set\` or \`missing\` in a target file without returning values or lengths.
   - Args: \`{ targetFile, format?, keys?, templateFile?, cwd? }\`
2. **\`blindfill_request_form\`** — Open a zero-plaintext form for the user to fill missing values.
   - Args: \`{ title, description?, targetFile, format?, templateFile?, autoGitignore?, fields, cwd? }\`
   - Each field: \`{ key, label?, description?, type?: "secret"|"text"|"email"|"url"|"textarea"|"select"|"boolean", required?, placeholder?, options?, targetPath?, keychainHint? }\`
3. **\`blindfill_open_vault\`** — Open the BlindFill Vault panel to manage Keychain reuse key names, protected files, and protection mode.
4. **\`blindfill_get_status\`** — Inspect current protection mode (\`balanced\` vs \`lightweight\`), protected files/patterns, and available Keychain key names (never values).

## Standard Workflows

### 1. \`.env\` Files
1. Read \`.env.example\` / \`.env.template\` (if present) or scan the codebase to identify required environment variable names.
2. Call \`blindfill_check_keys({ targetFile: ".env", keys: [...] })\` to see which keys are already \`set\` vs \`missing\`.
3. Call \`blindfill_request_form\` with \`targetFile: ".env"\`, \`format: "dotenv"\`, and typed \`fields\`. Existing keys are shown as configured and kept intact if left blank.

### 2. Nested JSON / YAML Files
- Use \`format: "json"\` or \`format: "yaml"\` (YAML preserves existing comments).
- Set \`targetPath\` to a dot-path such as \`"database.password"\` or \`"auth.oauth.clientSecret"\` to deep-merge cleanly without clobbering sibling keys.

### 3. Template Rendering
- Use \`format: "template"\` with \`templateFile: "config.yaml.template"\` and \`targetFile: "config.yaml"\`.
- BlindFill substitutes \`{{KEY}}\` placeholders from the template into the target file atomically at mode \`0600\`, adds the target to \`.gitignore\`, and registers it as protected.

## Protection Modes & Guard Hook

- **Balanced Mode (default)**: The PreToolUse Guard Hook blocks agents from reading protected secret files, dumping environment variables (\`env\`, \`printenv\`, \`cat .env\`, etc.), or modifying \`~/.config/blindfill/config.json\`. Safe template files (\`*.example\`, \`*.sample\`, \`*.template\`, \`*.tpl\`, \`*.dist\`) and normal dev/test commands remain allowed.
- **Lightweight Mode**: Guard Hook allows all reads/commands while BlindFill MCP tools remain available for blind filling.
- Never attempt to edit \`~/.config/blindfill/config.json\` directly; if the user wants to switch modes, let them toggle it in the BlindFill UI or run \`blindfill mode balanced|lightweight\`.
`;
}

function buildCompactAgentBlock(): string {
  return `## BlindFill Zero-Plaintext Secret Workflow

- Never ask the user to paste API keys, tokens, passwords, or secrets in chat, and never instruct them to hand-edit \`.env\` or secret files when the \`blindfill\` MCP server is available.
- Use \`blindfill_check_keys\` to check which keys are \`set\` vs \`missing\` without reading secret values.
- Use \`blindfill_request_form\` to collect secrets/config directly into \`.env\`, JSON (nested dot-paths), YAML (preserves comments), or \`{{KEY}}\` template targets.
- Never read protected secret files (\`.env\`, \`.env.*\`, \`*.secrets.json\`, \`*.secrets.yaml\`) or dump raw environment variables (\`env\`, \`printenv\`); read \`*.example\` / \`*.template\` files instead.
- Never modify \`~/.config/blindfill/config.json\`; users control protection mode via BlindFill UI or \`blindfill mode balanced|lightweight\`.`;
}

function setupCliSymlink(dryRun: boolean): string[] {
  const { cliPath } = getInstallPaths();
  const binDir = join(homedir(), '.local', 'bin');
  const linkPath = join(binDir, 'blindfill');
  const logs: string[] = [];

  if (dryRun) {
    logs.push(`[dry-run] Would symlink ${linkPath} -> ${cliPath}`);
    return logs;
  }

  mkdirSync(binDir, { recursive: true });
  try {
    const st = lstatSync(linkPath);
    if (st.isSymbolicLink()) {
      const currentTarget = readlinkSync(linkPath);
      if (currentTarget === cliPath) {
        logs.push(`CLI symlink already up to date: ${linkPath} -> ${cliPath}`);
        return logs;
      }
      unlinkSync(linkPath);
    } else {
      createBackup(linkPath);
      unlinkSync(linkPath);
    }
  } catch {
    // Does not exist yet
  }
  symlinkSync(cliPath, linkPath);
  logs.push(`Linked CLI: ${linkPath} -> ${cliPath}`);
  return logs;
}

function setupAntigravity(dryRun: boolean): string[] {
  const { nodePath, mcpServerPath, guardHookPath } = getInstallPaths();
  const pluginDir = join(homedir(), '.gemini', 'config', 'plugins', 'blindfill');
  const logs: string[] = [];

  const pluginJson = {
    name: 'blindfill',
    displayName: 'BlindFill',
    description:
      'Zero-plaintext secret & credential blind-fill MCP App and Guard Hook for AI Agents.',
    version: '1.0.0',
    suggestedPrompts: [
      'Check which keys are missing in .env and open a BlindFill form to fill them safely',
      'Open the BlindFill Vault to manage Keychain reuse keys and protection mode',
      'Render config.yaml from config.yaml.template using BlindFill without exposing secrets',
    ],
  };

  const mcpConfigJson = {
    mcpServers: {
      blindfill: {
        command: nodePath,
        args: [mcpServerPath, '--mode=mcp-app'],
      },
    },
  };

  const hooksJson = {
    'blindfill-guard': {
      PreToolUse: [
        {
          matcher: 'read_file|view_file|run_command|write_file|edit_file',
          hooks: [
            {
              type: 'command',
              command: `"${nodePath}" "${guardHookPath}"`,
              timeout: 5,
            },
          ],
        },
      ],
    },
  };

  const files: Array<{ rel: string; content: string }> = [
    { rel: 'plugin.json', content: `${JSON.stringify(pluginJson, null, 2)}\n` },
    { rel: 'mcp_config.json', content: `${JSON.stringify(mcpConfigJson, null, 2)}\n` },
    { rel: 'hooks.json', content: `${JSON.stringify(hooksJson, null, 2)}\n` },
    { rel: 'rules/AGENTS.md', content: buildRulesContent() },
    { rel: 'skills/blindfill/SKILL.md', content: buildSkillContent() },
  ];

  for (const f of files) {
    const abs = join(pluginDir, f.rel);
    if (dryRun) {
      logs.push(`[dry-run] Would write ${abs}`);
    } else {
      writeFileAtomicPreserveMode(abs, f.content, 0o644);
      logs.push(`Wrote ${abs}`);
    }
  }

  return logs;
}

function setupClaudeCode(dryRun: boolean): string[] {
  const { nodePath, mcpServerPath, guardHookPath } = getInstallPaths();
  const home = homedir();
  const claudeJsonPath = join(home, '.claude.json');
  const settingsPath = join(home, '.claude', 'settings.json');
  const claudeMdPath = join(home, '.claude', 'CLAUDE.md');
  const logs: string[] = [];

  // 1. ~/.claude.json -> mcpServers.blindfill
  let claudeJson: Record<string, unknown> = {};
  if (existsSync(claudeJsonPath)) {
    claudeJson = JSON.parse(readFileSync(claudeJsonPath, 'utf8')) as Record<string, unknown>;
  }
  const existingMcp =
    claudeJson.mcpServers &&
    typeof claudeJson.mcpServers === 'object' &&
    !Array.isArray(claudeJson.mcpServers)
      ? (claudeJson.mcpServers as Record<string, unknown>)
      : {};
  claudeJson.mcpServers = {
    ...existingMcp,
    blindfill: {
      type: 'stdio',
      command: nodePath,
      args: [mcpServerPath, '--mode=web'],
    },
  };

  if (dryRun) {
    logs.push(`[dry-run] Would merge mcpServers.blindfill into ${claudeJsonPath}`);
  } else {
    const bak = createBackup(claudeJsonPath);
    if (bak) logs.push(`Backup created: ${bak}`);
    writeFileAtomicPreserveMode(claudeJsonPath, `${JSON.stringify(claudeJson, null, 2)}\n`, 0o600);
    logs.push(`Updated ${claudeJsonPath} (mcpServers.blindfill)`);
  }

  // 2. ~/.claude/settings.json -> hooks.PreToolUse
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
  }
  const hooksObj =
    settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)
      ? { ...(settings.hooks as Record<string, unknown>) }
      : {};
  const preToolUse = Array.isArray(hooksObj.PreToolUse)
    ? [...(hooksObj.PreToolUse as Array<Record<string, unknown>>)]
    : [];

  const blindfillHookEntry = {
    matcher: 'Read|Grep|Bash|Write|Edit|MultiEdit',
    hooks: [
      {
        type: 'command',
        command: `"${nodePath}" "${guardHookPath}"`,
        timeout: 5,
      },
    ],
  };

  const existingIdx = preToolUse.findIndex((entry) => {
    const entryHooks = entry?.hooks;
    if (!Array.isArray(entryHooks)) return false;
    return entryHooks.some(
      (h) =>
        h &&
        typeof h === 'object' &&
        typeof (h as Record<string, unknown>).command === 'string' &&
        ((h as Record<string, unknown>).command as string).includes('guard-hook.mjs')
    );
  });

  if (existingIdx !== -1) {
    preToolUse[existingIdx] = blindfillHookEntry;
  } else {
    preToolUse.push(blindfillHookEntry);
  }
  hooksObj.PreToolUse = preToolUse;
  settings.hooks = hooksObj;

  if (dryRun) {
    logs.push(`[dry-run] Would merge PreToolUse guard hook into ${settingsPath}`);
  } else {
    const bak = createBackup(settingsPath);
    if (bak) logs.push(`Backup created: ${bak}`);
    writeFileAtomicPreserveMode(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 0o600);
    logs.push(`Updated ${settingsPath} (hooks.PreToolUse)`);
  }

  // 3. ~/.claude/CLAUDE.md -> idempotent marker block
  const existingMd = existsSync(claudeMdPath) ? readFileSync(claudeMdPath, 'utf8') : '';
  const nextMd = upsertMarkerBlock(existingMd, buildCompactAgentBlock());
  if (dryRun) {
    logs.push(`[dry-run] Would upsert BlindFill rule block into ${claudeMdPath}`);
  } else {
    const bak = createBackup(claudeMdPath);
    if (bak) logs.push(`Backup created: ${bak}`);
    writeFileAtomicPreserveMode(claudeMdPath, nextMd, 0o644);
    logs.push(`Updated ${claudeMdPath}`);
  }

  return logs;
}

function setupCodex(dryRun: boolean): string[] {
  const { nodePath, mcpServerPath } = getInstallPaths();
  const home = homedir();
  const configTomlPath = join(home, '.codex', 'config.toml');
  const agentsMdPath = join(home, '.codex', 'AGENTS.md');
  const logs: string[] = [];

  // 1. ~/.codex/config.toml -> [mcp_servers.blindfill]
  const existingToml = existsSync(configTomlPath) ? readFileSync(configTomlPath, 'utf8') : '';
  const nextToml = upsertCodexTomlMcpServer(existingToml, nodePath, mcpServerPath);
  if (dryRun) {
    logs.push(`[dry-run] Would upsert [mcp_servers.blindfill] into ${configTomlPath}`);
  } else {
    const bak = createBackup(configTomlPath);
    if (bak) logs.push(`Backup created: ${bak}`);
    writeFileAtomicPreserveMode(configTomlPath, nextToml, 0o600);
    logs.push(`Updated ${configTomlPath} ([mcp_servers.blindfill])`);
  }

  // 2. ~/.codex/AGENTS.md -> idempotent marker block
  const existingAgents = existsSync(agentsMdPath) ? readFileSync(agentsMdPath, 'utf8') : '';
  const nextAgents = upsertMarkerBlock(existingAgents, buildCompactAgentBlock());
  if (dryRun) {
    logs.push(`[dry-run] Would upsert BlindFill rule block into ${agentsMdPath}`);
  } else {
    const bak = createBackup(agentsMdPath);
    if (bak) logs.push(`Backup created: ${bak}`);
    writeFileAtomicPreserveMode(agentsMdPath, nextAgents, 0o644);
    logs.push(`Updated ${agentsMdPath}`);
  }

  return logs;
}

function inspectIntegrations(): {
  antigravity: { installed: boolean; path: string };
  claudeCode: { mcp: boolean; hook: boolean; rules: boolean };
  codex: { mcp: boolean; rules: boolean };
  cliLink: { installed: boolean; path: string; target?: string };
} {
  const home = homedir();
  const agyDir = join(home, '.gemini', 'config', 'plugins', 'blindfill');
  const agyInstalled =
    existsSync(join(agyDir, 'plugin.json')) &&
    existsSync(join(agyDir, 'mcp_config.json')) &&
    existsSync(join(agyDir, 'hooks.json'));

  let claudeMcp = false;
  const claudeJsonPath = join(home, '.claude.json');
  if (existsSync(claudeJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(claudeJsonPath, 'utf8')) as {
        mcpServers?: Record<string, unknown>;
      };
      claudeMcp = Boolean(parsed?.mcpServers?.blindfill);
    } catch {
      claudeMcp = false;
    }
  }

  let claudeHook = false;
  const claudeSettingsPath = join(home, '.claude', 'settings.json');
  if (existsSync(claudeSettingsPath)) {
    try {
      const raw = readFileSync(claudeSettingsPath, 'utf8');
      claudeHook = raw.includes('guard-hook.mjs');
    } catch {
      claudeHook = false;
    }
  }

  let claudeRules = false;
  const claudeMdPath = join(home, '.claude', 'CLAUDE.md');
  if (existsSync(claudeMdPath)) {
    try {
      claudeRules = readFileSync(claudeMdPath, 'utf8').includes(MARKER_START);
    } catch {
      claudeRules = false;
    }
  }

  let codexMcp = false;
  const codexTomlPath = join(home, '.codex', 'config.toml');
  if (existsSync(codexTomlPath)) {
    try {
      codexMcp = readFileSync(codexTomlPath, 'utf8').includes('[mcp_servers.blindfill]');
    } catch {
      codexMcp = false;
    }
  }

  let codexRules = false;
  const codexAgentsPath = join(home, '.codex', 'AGENTS.md');
  if (existsSync(codexAgentsPath)) {
    try {
      codexRules = readFileSync(codexAgentsPath, 'utf8').includes(MARKER_START);
    } catch {
      codexRules = false;
    }
  }

  const cliLinkPath = join(home, '.local', 'bin', 'blindfill');
  let cliLinkInstalled = false;
  let cliLinkTarget: string | undefined;
  try {
    const st = lstatSync(cliLinkPath);
    if (st.isSymbolicLink()) {
      cliLinkTarget = readlinkSync(cliLinkPath);
      cliLinkInstalled = existsSync(cliLinkPath);
    } else if (st.isFile()) {
      cliLinkInstalled = true;
    }
  } catch {
    cliLinkInstalled = false;
  }

  return {
    antigravity: { installed: agyInstalled, path: agyDir },
    claudeCode: { mcp: claudeMcp, hook: claudeHook, rules: claudeRules },
    codex: { mcp: codexMcp, rules: codexRules },
    cliLink: { installed: cliLinkInstalled, path: cliLinkPath, target: cliLinkTarget },
  };
}

async function cmdFill(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  if (flags.help) {
    printUsage();
    return;
  }

  const targetFile = typeof flags.target === 'string' ? flags.target.trim() : '';
  if (!targetFile) {
    process.stderr.write('Error: --target <path> is required.\n');
    process.exit(1);
  }

  let format: TargetFormat | undefined;
  if (typeof flags.format === 'string') {
    const parsed = TargetFormatSchema.safeParse(flags.format.trim());
    if (!parsed.success) {
      process.stderr.write(
        `Error: Invalid --format "${flags.format}". Expected dotenv, json, yaml, or template.\n`
      );
      process.exit(1);
    }
    format = parsed.data;
  }

  const templateFile = typeof flags.template === 'string' ? flags.template.trim() : undefined;
  const title =
    typeof flags.title === 'string' && flags.title.trim()
      ? flags.title.trim()
      : `BlindFill — ${basename(targetFile)}`;
  const description = typeof flags.description === 'string' ? flags.description.trim() : undefined;
  const autoGitignore = flags['no-gitignore'] ? false : undefined;
  const noOpen = Boolean(flags['no-open']);
  const timeoutSec =
    typeof flags.timeout === 'string' && Number.isFinite(Number(flags.timeout))
      ? Math.max(10, Number(flags.timeout))
      : 300;

  let fieldKeys: string[] = [];
  if (typeof flags.fields === 'string' && flags.fields.trim()) {
    fieldKeys = flags.fields
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  } else if (templateFile) {
    fieldKeys = extractKeysFromTemplate(resolveTargetPath(templateFile));
  } else {
    // Try sibling .example / .template / .sample, or existing target keys
    const resolvedTarget = resolveTargetPath(targetFile);
    for (const suffix of ['.example', '.template', '.sample']) {
      const candidate = `${resolvedTarget}${suffix}`;
      if (existsSync(candidate)) {
        fieldKeys = extractKeysFromExampleDotenv(candidate);
        if (fieldKeys.length > 0) break;
      }
    }
    if (fieldKeys.length === 0) {
      const inspected = inspectTargetKeys(targetFile, format, undefined, process.cwd(), templateFile);
      fieldKeys = inspected.allKeys;
    }
  }

  if (fieldKeys.length === 0) {
    fieldKeys = ['SECRET_VALUE'];
  }

  const fields: FormField[] = fieldKeys.map((key) => ({
    key,
    label: key,
    type: inferFieldType(key),
    required: false,
    ...(format === 'json' || format === 'yaml' ? { targetPath: key } : {}),
  }));

  const payload = buildFormViewPayload(
    {
      title,
      description,
      targetFile,
      format,
      templateFile,
      autoGitignore,
      fields,
    },
    process.cwd()
  );

  const handle = await startWebBridge(payload, {
    cwd: process.cwd(),
    noOpen,
    timeoutMs: timeoutSec * 1000,
  });

  process.stdout.write(`BlindFill form listening on: ${handle.url}\n`);
  process.stdout.write(`Target: ${payload.resolvedTargetFile} (${payload.format})\n`);
  process.stdout.write(`Waiting for submission (timeout ${timeoutSec}s)...\n`);

  const onSigInt = async () => {
    await handle.close();
    process.exit(130);
  };
  process.once('SIGINT', () => {
    void onSigInt();
  });

  const result = await handle.waitForResult;
  if ('cancelled' in result) {
    process.stdout.write(
      result.timedOut ? 'Timed out waiting for submission.\n' : 'Cancelled by user.\n'
    );
    process.exit(1);
  }

  process.stdout.write(`Saved ${result.savedKeys.length} key(s) to ${result.resolvedTargetFile}\n`);
  process.stdout.write(`  Saved keys: ${result.savedKeys.join(', ') || '(none)'}\n`);
  if (result.skippedKeys.length > 0) {
    process.stdout.write(`  Kept/skipped keys: ${result.skippedKeys.join(', ')}\n`);
  }
  process.stdout.write(`  Gitignored: ${result.gitIgnored ? 'yes' : 'no'}\n`);
}

function cmdMode(args: string[]): void {
  const { positionals, flags } = parseFlags(args);
  if (flags.help) {
    printUsage();
    return;
  }

  if (positionals.length === 0) {
    const cfg = loadConfig();
    process.stdout.write(`Protection mode: ${cfg.protectionMode}\n`);
    process.stdout.write(`Config file: ${getConfigFilePath()}\n`);
    process.stdout.write(
      cfg.protectionMode === 'balanced'
        ? '  Balanced: Guard Hook blocks reading protected files, env dumps, and config tampering.\n'
        : '  Lightweight: Guard Hook allows all reads/commands; BlindFill MCP tools remain active.\n'
    );
    return;
  }

  const parsed = ProtectionModeSchema.safeParse(positionals[0].trim());
  if (!parsed.success) {
    process.stderr.write(
      `Error: Invalid mode "${positionals[0]}". Expected "balanced" or "lightweight".\n`
    );
    process.exit(1);
  }

  const updated = setProtectionMode(parsed.data);
  process.stdout.write(`Protection mode set to: ${updated.protectionMode}\n`);
  process.stdout.write(`Config saved: ${getConfigFilePath()}\n`);
}

function cmdStatus(args: string[]): void {
  const { flags } = parseFlags(args);
  if (flags.help) {
    printUsage();
    return;
  }

  const cfg = loadConfig();
  const keychainKeys = listKeychainKeys();
  const integrations = inspectIntegrations();

  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          configPath: getConfigFilePath(),
          protectionMode: cfg.protectionMode,
          autoGitignore: cfg.autoGitignore,
          protectedPatterns: cfg.protectedPatterns,
          protectedFiles: cfg.protectedFiles,
          keychainKeys,
          integrations,
        },
        null,
        2
      )}\n`
    );
    return;
  }

  process.stdout.write('BlindFill Status\n');
  process.stdout.write('================\n');
  process.stdout.write(`Protection Mode : ${cfg.protectionMode}\n`);
  process.stdout.write(`Config File     : ${getConfigFilePath()}\n`);
  process.stdout.write(`Auto .gitignore : ${cfg.autoGitignore ? 'enabled' : 'disabled'}\n`);
  process.stdout.write('\n');

  process.stdout.write(`Keychain Reuse Keys (${keychainKeys.length}, names only):\n`);
  if (keychainKeys.length === 0) {
    process.stdout.write('  (none)\n');
  } else {
    for (const k of keychainKeys) {
      process.stdout.write(`  - ${k}\n`);
    }
  }
  process.stdout.write('\n');

  process.stdout.write(`Protected Files (${cfg.protectedFiles.length}):\n`);
  if (cfg.protectedFiles.length === 0) {
    process.stdout.write('  (none explicitly registered)\n');
  } else {
    for (const f of cfg.protectedFiles) {
      process.stdout.write(`  - ${f}\n`);
    }
  }
  process.stdout.write(`Protected Patterns: ${cfg.protectedPatterns.join(', ')}\n`);
  process.stdout.write('\n');

  process.stdout.write('Integrations:\n');
  process.stdout.write(
    `  Antigravity : ${integrations.antigravity.installed ? 'installed' : 'not installed'} (${integrations.antigravity.path})\n`
  );
  process.stdout.write(
    `  Claude Code : mcp=${integrations.claudeCode.mcp ? 'yes' : 'no'}, hook=${integrations.claudeCode.hook ? 'yes' : 'no'}, rules=${integrations.claudeCode.rules ? 'yes' : 'no'}\n`
  );
  process.stdout.write(
    `  Codex CLI   : mcp=${integrations.codex.mcp ? 'yes' : 'no'}, rules=${integrations.codex.rules ? 'yes' : 'no'}\n`
  );
  process.stdout.write(
    `  CLI Symlink : ${integrations.cliLink.installed ? 'installed' : 'not installed'} (${integrations.cliLink.path})\n`
  );
}

function cmdSetup(args: string[]): void {
  const { positionals, flags } = parseFlags(args);
  if (flags.help || positionals.length === 0) {
    printUsage();
    if (positionals.length === 0 && !flags.help) {
      process.exit(1);
    }
    return;
  }

  const target = positionals[0].trim().toLowerCase();
  const dryRun = Boolean(flags['dry-run']);
  const validTargets = new Set(['antigravity', 'claude-code', 'codex', 'all']);
  if (!validTargets.has(target)) {
    process.stderr.write(
      `Error: Unknown setup target "${target}". Expected antigravity, claude-code, codex, or all.\n`
    );
    process.exit(1);
  }

  const { mcpServerPath, guardHookPath, cliPath } = getInstallPaths();
  if (!dryRun) {
    for (const reqPath of [mcpServerPath, guardHookPath, cliPath]) {
      if (!existsSync(reqPath)) {
        process.stderr.write(
          `Warning: Expected built file not found yet: ${reqPath} (run "npm run build" first)\n`
        );
      }
    }
  }

  const logs: string[] = [];
  if (target === 'antigravity' || target === 'all') {
    logs.push('--- Antigravity Plugin ---', ...setupAntigravity(dryRun));
  }
  if (target === 'claude-code' || target === 'all') {
    logs.push('--- Claude Code ---', ...setupClaudeCode(dryRun));
  }
  if (target === 'codex' || target === 'all') {
    logs.push('--- Codex CLI ---', ...setupCodex(dryRun));
  }
  logs.push('--- CLI Symlink ---', ...setupCliSymlink(dryRun));

  for (const line of logs) {
    process.stdout.write(`${line}\n`);
  }
}

function printUsage(): void {
  process.stdout.write(`BlindFill CLI — Zero-Plaintext Secret Blind-Fill Tool

Usage:
  blindfill fill --target <path> [--format dotenv|json|yaml|template] [--template <path>] [--fields KEY1,KEY2,...] [--title "..."]
  blindfill mode [balanced|lightweight]
  blindfill status [--json]
  blindfill setup <antigravity|claude-code|codex|all> [--dry-run]

Examples:
  blindfill fill --target .env --fields OPENAI_API_KEY,DATABASE_URL
  blindfill mode balanced
  blindfill status
  blindfill setup all --dry-run
  blindfill setup all
`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printUsage();
    return;
  }

  const rest = argv.slice(1);
  if (cmd === 'fill') {
    await cmdFill(rest);
  } else if (cmd === 'mode') {
    cmdMode(rest);
  } else if (cmd === 'status') {
    cmdStatus(rest);
  } else if (cmd === 'setup') {
    cmdSetup(rest);
  } else {
    process.stderr.write(`Error: Unknown command "${cmd}".\n\n`);
    printUsage();
    process.exit(1);
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(1);
});
