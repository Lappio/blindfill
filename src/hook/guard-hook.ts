import { existsSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import {
  expandHome,
  getConfigFilePath,
  isExcludedSafeTemplatePath,
  isProtectedPath,
  loadConfig,
} from '../core/config.js';
import type { BlindFillConfig } from '../core/schema.js';

type Protocol = 'antigravity' | 'claude-code';

interface NormalizedHookEvent {
  protocol: Protocol;
  toolName: string;
  args: Record<string, unknown>;
  cwd: string;
}

export interface GuardDecision {
  allow: boolean;
  reason?: string;
}

const READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'grep_search',
  'Read',
  'Grep',
  'NotebookRead',
]);

const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
]);

const SHELL_TOOLS = new Set(['run_command', 'Bash']);

const PATH_ARG_KEYS = [
  'Path',
  'path',
  'file_path',
  'filePath',
  'AbsolutePath',
  'absolutePath',
  'TargetFile',
  'targetFile',
  'target_file',
  'SearchPath',
  'searchPath',
  'search_path',
  'notebook_path',
  'file',
];

const FILE_READER_COMMANDS = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'bat',
  'batcat',
  'nl',
  'tac',
  'rev',
  'sed',
  'awk',
  'gawk',
  'mawk',
  'nawk',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'ack',
  'strings',
  'xxd',
  'hexdump',
  'od',
  'base64',
  'base32',
  'cut',
  'sort',
  'uniq',
  'tr',
  'tee',
  'pbcopy',
  'diff',
  'cmp',
  'jq',
  'yq',
  'cp',
  'source',
  '.',
]);

const SHELL_MUTATION_COMMANDS = new Set([
  'rm',
  'mv',
  'cp',
  'tee',
  'sed',
  'awk',
  'perl',
  'ruby',
  'python',
  'python3',
  'node',
  'jq',
  'truncate',
  'dd',
  'chmod',
  'chown',
  'ln',
  'install',
  'touch',
]);

function normalizePath(inputPath: string, cwd: string): { abs: string; real: string | null } {
  const expanded = expandHome(inputPath.trim());
  const abs = resolve(cwd, expanded);
  let real: string | null = null;
  try {
    if (existsSync(abs)) {
      real = realpathSync(abs);
    }
  } catch {
    real = null;
  }
  return { abs, real };
}

function isBlindFillConfigPath(candidate: string, cwd: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  const target = normalizePath(trimmed, cwd);
  const activeConfig = normalizePath(getConfigFilePath(), cwd);
  const defaultConfig = normalizePath('~/.config/blindfill/config.json', cwd);

  for (const cfg of [activeConfig, defaultConfig]) {
    if (target.abs === cfg.abs) return true;
    if (target.real && cfg.real && target.real === cfg.real) return true;
    if (target.real && target.real === cfg.abs) return true;
    if (cfg.real && target.abs === cfg.real) return true;
  }
  return false;
}

function extractPathsFromArgs(args: Record<string, unknown>): string[] {
  const paths: string[] = [];
  for (const key of PATH_ARG_KEYS) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      paths.push(val.trim());
    }
  }
  // Check glob / include filters for grep tools
  for (const key of ['glob', 'include', 'Includes']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      paths.push(val.trim());
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) {
          paths.push(item.trim());
        }
      }
    }
  }
  return paths;
}

function extractCommandLine(args: Record<string, unknown>): string {
  for (const key of ['CommandLine', 'command', 'cmd']) {
    const val = args[key];
    if (typeof val === 'string') {
      return val;
    }
  }
  return '';
}

function stripQuotes(token: string): string {
  if (
    (token.startsWith('"') && token.endsWith('"') && token.length >= 2) ||
    (token.startsWith("'") && token.endsWith("'") && token.length >= 2)
  ) {
    return token.slice(1, -1);
  }
  return token;
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === ';' || ch === '\n') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        continue;
      }
      if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
        if (current.trim()) segments.push(current.trim());
        current = '';
        i++;
        continue;
      }
      if (ch === '|') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) {
    segments.push(current.trim());
  }
  return segments;
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function extractCommandSubstitutions(command: string): string[] {
  const results: string[] = [];
  // Match $(...) non-recursively (single level covers $(cat .env), $(< .env), etc.)
  const dollarRx = /\$\(([^()]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = dollarRx.exec(command)) !== null) {
    if (m[1]?.trim()) results.push(m[1].trim());
  }
  const tickRx = /`([^`]+)`/g;
  while ((m = tickRx.exec(command)) !== null) {
    if (m[1]?.trim()) results.push(m[1].trim());
  }
  return results;
}

function tokenMatchesProtectedTarget(
  rawToken: string,
  config: BlindFillConfig,
  cwd: string
): boolean {
  const cleaned = stripQuotes(rawToken.trim()).replace(/^[<>]+/, '');
  if (!cleaned) return false;
  if (isExcludedSafeTemplatePath(cleaned)) {
    return false;
  }
  if (isProtectedPath(cleaned, config, cwd)) {
    return true;
  }
  // Catch wildcard globs explicitly targeting .env* or *.secret*
  const base = basename(cleaned).toLowerCase();
  if (/[*?]/.test(base)) {
    if (base.startsWith('.env') || base.includes('secret')) {
      return true;
    }
  }
  // Also match exact basename of explicitly registered protectedFiles when unambiguous
  for (const pf of config.protectedFiles) {
    if (cleaned === pf || resolve(cwd, expandHome(cleaned)) === resolve(pf)) {
      return true;
    }
  }
  return false;
}

function referencesBlindFillConfig(command: string, cwd: string): boolean {
  const activeConfig = getConfigFilePath();
  const normalizedCmd = command.replace(/\\/g, '/');
  if (
    normalizedCmd.includes('.config/blindfill/config.json') ||
    normalizedCmd.includes(activeConfig.replace(/\\/g, '/'))
  ) {
    return true;
  }
  // Check tokenized paths against isBlindFillConfigPath
  for (const seg of splitShellSegments(command)) {
    for (const tok of tokenizeSegment(seg)) {
      const candidate = tok.replace(/^[0-9]*[<>]+/, '').replace(/^[^=]+=/, '');
      if (candidate.includes('config.json') && isBlindFillConfigPath(candidate, cwd)) {
        return true;
      }
    }
  }
  return false;
}

function commandModifiesBlindFillConfig(command: string, cwd: string): boolean {
  if (!referencesBlindFillConfig(command, cwd)) {
    return false;
  }
  // Any redirection (> or >>) or mutating command targeting the config file
  if (/[<>]?>/.test(command)) {
    return true;
  }
  for (const seg of splitShellSegments(command)) {
    const tokens = tokenizeSegment(seg);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      idx++;
    }
    const cmd = tokens[idx] ? basename(tokens[idx]) : '';
    if (SHELL_MUTATION_COMMANDS.has(cmd)) {
      return true;
    }
  }
  return false;
}

function checkSegmentForSecretLeak(
  segment: string,
  config: BlindFillConfig,
  cwd: string
): GuardDecision {
  const trimmed = segment.trim();
  if (!trimmed) return { allow: true };

  // Handle bash/zsh input shorthand: `< .env`
  const inputOnly = trimmed.match(/^<\s*(\S+)$/);
  if (inputOnly && tokenMatchesProtectedTarget(inputOnly[1], config, cwd)) {
    return {
      allow: false,
      reason: `Blocked by BlindFill Guard (balanced mode): Reading protected file "${inputOnly[1]}" via shell is not allowed. Use blindfill_check_keys or blindfill_request_form instead.`,
    };
  }

  const tokens = tokenizeSegment(trimmed);
  if (tokens.length === 0) return { allow: true };

  // Check any input redirection `< protectedFile` anywhere in the segment
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '<' && tokens[i + 1]) {
      if (tokenMatchesProtectedTarget(tokens[i + 1], config, cwd)) {
        return {
          allow: false,
          reason: `Blocked by BlindFill Guard (balanced mode): Redirecting protected file "${tokens[i + 1]}" into a shell command is not allowed.`,
        };
      }
    } else if (tok.startsWith('<') && tok.length > 1 && !tok.startsWith('<<')) {
      const target = tok.slice(1);
      if (tokenMatchesProtectedTarget(target, config, cwd)) {
        return {
          allow: false,
          reason: `Blocked by BlindFill Guard (balanced mode): Redirecting protected file "${target}" into a shell command is not allowed.`,
        };
      }
    }
  }

  // Skip leading VAR=VALUE assignments and wrappers like sudo/command/builtin/time
  let cmdIdx = 0;
  while (cmdIdx < tokens.length) {
    const t = tokens[cmdIdx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      cmdIdx++;
      continue;
    }
    const base = basename(t);
    if (base === 'command' || base === 'builtin' || base === 'nohup' || base === 'time') {
      cmdIdx++;
      continue;
    }
    break;
  }

  if (cmdIdx >= tokens.length) {
    return { allow: true };
  }

  const cmdRaw = tokens[cmdIdx];
  const cmd = basename(cmdRaw);
  const rest = tokens.slice(cmdIdx + 1);

  // 1. Bare env / printenv / export -p / bare set / compgen -e
  if (cmd === 'printenv') {
    return {
      allow: false,
      reason:
        'Blocked by BlindFill Guard (balanced mode): Dumping environment variables via "printenv" is not allowed.',
    };
  }

  if (cmd === 'env') {
    // Allow `env VAR=val command ...`, block bare `env` (or `env -0` / `env -i` with no subcommand)
    let j = 0;
    while (j < rest.length) {
      const arg = rest[j];
      if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') {
        j += 2;
        continue;
      }
      if (arg.startsWith('-')) {
        j++;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
        j++;
        continue;
      }
      break;
    }
    if (j >= rest.length) {
      return {
        allow: false,
        reason:
          'Blocked by BlindFill Guard (balanced mode): Dumping environment variables via bare "env" is not allowed.',
      };
    }
    // Check the subcommand executed by `env`
    const subSegment = rest.slice(j).join(' ');
    return checkSegmentForSecretLeak(subSegment, config, cwd);
  }

  if (cmd === 'export') {
    const hasAssignment = rest.some((a) => !a.startsWith('-') && a.includes('='));
    const hasPrintFlag = rest.some((a) => a === '-p' || /^-[a-zA-Z]*p/.test(a));
    if (rest.length === 0 || (hasPrintFlag && !hasAssignment)) {
      return {
        allow: false,
        reason:
          'Blocked by BlindFill Guard (balanced mode): Dumping exported environment variables via "export" is not allowed.',
      };
    }
  }

  if (cmd === 'declare' || cmd === 'typeset') {
    const hasAssignment = rest.some((a) => !a.startsWith('-') && a.includes('='));
    const hasExportOrPrint = rest.some((a) => /^-[a-zA-Z]*[xp]/.test(a));
    if (hasExportOrPrint && !hasAssignment) {
      return {
        allow: false,
        reason: `Blocked by BlindFill Guard (balanced mode): Dumping environment variables via "${cmd}" is not allowed.`,
      };
    }
  }

  if (cmd === 'set' && rest.length === 0) {
    return {
      allow: false,
      reason:
        'Blocked by BlindFill Guard (balanced mode): Dumping shell variables via bare "set" is not allowed.',
    };
  }

  if (cmd === 'compgen' && rest.some((a) => a === '-e' || a === '-v')) {
    return {
      allow: false,
      reason:
        'Blocked by BlindFill Guard (balanced mode): Listing environment variables via "compgen" is not allowed.',
    };
  }

  // 2. Inline script env / secret file dumps (`python -c`, `node -e`, `ruby -e`, `perl -e`)
  if (cmd === 'python' || cmd === 'python3') {
    const cIdx = rest.findIndex((a) => a === '-c');
    if (cIdx !== -1 && rest[cIdx + 1]) {
      const code = rest[cIdx + 1];
      if (/\bos\.(?:environ|getenv)\b/.test(code)) {
        return {
          allow: false,
          reason:
            'Blocked by BlindFill Guard (balanced mode): Reading os.environ via inline Python is not allowed.',
        };
      }
      if (inlineCodeReferencesProtectedFile(code, config, cwd)) {
        return {
          allow: false,
          reason:
            'Blocked by BlindFill Guard (balanced mode): Reading a protected secret file via inline Python is not allowed.',
        };
      }
    }
  }

  if (cmd === 'node' || cmd === 'nodejs' || cmd === 'deno' || cmd === 'bun') {
    const evalIdx = rest.findIndex(
      (a) => a === '-e' || a === '--eval' || a === '-p' || a === '--print'
    );
    if (evalIdx !== -1 && rest[evalIdx + 1]) {
      const code = rest[evalIdx + 1];
      if (/\bprocess\.env\b|\bDeno\.env\b|\bBun\.env\b/.test(code)) {
        return {
          allow: false,
          reason:
            'Blocked by BlindFill Guard (balanced mode): Reading process.env via inline JS/TS is not allowed.',
        };
      }
      if (inlineCodeReferencesProtectedFile(code, config, cwd)) {
        return {
          allow: false,
          reason:
            'Blocked by BlindFill Guard (balanced mode): Reading a protected secret file via inline JS/TS is not allowed.',
        };
      }
    }
  }

  if (cmd === 'perl' || cmd === 'ruby') {
    const eIdx = rest.findIndex((a) => a === '-e');
    if (eIdx !== -1 && rest[eIdx + 1]) {
      const code = rest[eIdx + 1];
      if (/\bENV\b|%ENV/.test(code) || inlineCodeReferencesProtectedFile(code, config, cwd)) {
        return {
          allow: false,
          reason: `Blocked by BlindFill Guard (balanced mode): Dumping environment or protected files via inline ${cmd} is not allowed.`,
        };
      }
    }
  }

  // 3. File reader commands referencing protected files
  if (FILE_READER_COMMANDS.has(cmd)) {
    for (const arg of rest) {
      if (arg === '--' || arg === '-') continue;
      // Handle --file=.env or -f.env forms
      if (arg.startsWith('-')) {
        const eqIdx = arg.indexOf('=');
        if (eqIdx !== -1) {
          const val = arg.slice(eqIdx + 1);
          if (tokenMatchesProtectedTarget(val, config, cwd)) {
            return {
              allow: false,
              reason: `Blocked by BlindFill Guard (balanced mode): Command "${cmd}" cannot read protected file "${val}". Use blindfill_check_keys or blindfill_request_form instead.`,
            };
          }
        }
        continue;
      }
      if (tokenMatchesProtectedTarget(arg, config, cwd)) {
        return {
          allow: false,
          reason: `Blocked by BlindFill Guard (balanced mode): Command "${cmd}" cannot read protected file "${arg}". Use blindfill_check_keys or blindfill_request_form instead.`,
        };
      }
    }
  }

  return { allow: true };
}

function inlineCodeReferencesProtectedFile(
  code: string,
  config: BlindFillConfig,
  cwd: string
): boolean {
  // Look for quoted string literals inside inline code that match a protected path
  const literalRx = /['"]([^'"\n]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = literalRx.exec(code)) !== null) {
    const lit = m[1];
    if (tokenMatchesProtectedTarget(lit, config, cwd)) {
      return true;
    }
  }
  return false;
}

function checkShellCommand(command: string, config: BlindFillConfig, cwd: string): GuardDecision {
  if (!command.trim()) {
    return { allow: true };
  }

  // Always protect BlindFill's own config file from shell modification in balanced mode
  if (commandModifiesBlindFillConfig(command, cwd)) {
    return {
      allow: false,
      reason:
        "Blocked by BlindFill Guard (balanced mode): Modifying BlindFill's configuration file via shell is not allowed. Ask the user to switch protection mode via BlindFill UI or `blindfill mode lightweight`.",
    };
  }

  // Also prevent agents from downgrading protection mode via CLI in balanced mode
  for (const seg of splitShellSegments(command)) {
    const toks = tokenizeSegment(seg);
    let idx = 0;
    while (idx < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[idx])) idx++;
    const bin = toks[idx] ? basename(toks[idx]) : '';
    if (
      (bin === 'blindfill' || bin === 'cli.mjs') &&
      toks[idx + 1] === 'mode' &&
      toks[idx + 2] === 'lightweight'
    ) {
      return {
        allow: false,
        reason:
          'Blocked by BlindFill Guard (balanced mode): Agents cannot downgrade protection mode to lightweight. Ask the user to switch modes in the BlindFill UI or directly in their terminal.',
      };
    }
  }

  // Check top-level segments and nested command substitutions
  const allSegments: string[] = [
    ...splitShellSegments(command),
    ...extractCommandSubstitutions(command).flatMap((sub) => splitShellSegments(sub)),
  ];

  for (const seg of allSegments) {
    const res = checkSegmentForSecretLeak(seg, config, cwd);
    if (!res.allow) {
      return res;
    }
  }

  return { allow: true };
}

function normalizeHookEvent(raw: unknown): NormalizedHookEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;

  // Antigravity payload: { hookEventName: "PreToolUse", toolCall: { name, args }, cwd, workspacePaths }
  if (
    (obj.toolCall && typeof obj.toolCall === 'object') ||
    typeof obj.hookEventName === 'string'
  ) {
    const tc = (obj.toolCall as Record<string, unknown> | undefined) ?? {};
    const toolName = typeof tc.name === 'string' ? tc.name : '';
    const args =
      tc.args && typeof tc.args === 'object' && !Array.isArray(tc.args)
        ? (tc.args as Record<string, unknown>)
        : {};
    const workspacePaths = Array.isArray(obj.workspacePaths) ? obj.workspacePaths : [];
    const cwd =
      typeof obj.cwd === 'string' && obj.cwd.trim()
        ? obj.cwd.trim()
        : typeof workspacePaths[0] === 'string' && workspacePaths[0].trim()
          ? workspacePaths[0].trim()
          : process.cwd();
    return { protocol: 'antigravity', toolName, args, cwd };
  }

  // Claude Code payload: { hook_event_name: "PreToolUse", tool_name, tool_input, cwd }
  if (typeof obj.tool_name === 'string' || typeof obj.hook_event_name === 'string') {
    const toolName = typeof obj.tool_name === 'string' ? obj.tool_name : '';
    const args =
      obj.tool_input && typeof obj.tool_input === 'object' && !Array.isArray(obj.tool_input)
        ? (obj.tool_input as Record<string, unknown>)
        : {};
    const cwd =
      typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : process.cwd();
    return { protocol: 'claude-code', toolName, args, cwd };
  }

  return null;
}

export function evaluateEvent(
  event: NormalizedHookEvent,
  config: BlindFillConfig = loadConfig()
): GuardDecision {
  // Lightweight mode: allow all tool calls immediately
  if (config.protectionMode === 'lightweight') {
    return { allow: true };
  }

  // Balanced mode protections:
  // 1. Block any write/edit targeting BlindFill's config.json
  if (WRITE_TOOLS.has(event.toolName)) {
    const paths = extractPathsFromArgs(event.args);
    for (const p of paths) {
      if (isBlindFillConfigPath(p, event.cwd)) {
        return {
          allow: false,
          reason:
            "Blocked by BlindFill Guard (balanced mode): Agents cannot modify BlindFill's configuration file directly. Ask the user to change protection mode in the BlindFill UI or run `blindfill mode lightweight`.",
        };
      }
    }
    return { allow: true };
  }

  // 2. Block reading/grepping protected files
  if (READ_TOOLS.has(event.toolName)) {
    const paths = extractPathsFromArgs(event.args);
    for (const p of paths) {
      if (isProtectedPath(p, config, event.cwd)) {
        return {
          allow: false,
          reason: `Blocked by BlindFill Guard (balanced mode): Reading protected file "${basename(p)}" is blocked to keep secrets out of agent context. Use blindfill_check_keys to check key presence or blindfill_request_form to ask the user to fill missing secrets.`,
        };
      }
    }
    return { allow: true };
  }

  // 3. Block shell commands attempting to modify config.json or dump secrets
  if (SHELL_TOOLS.has(event.toolName)) {
    const command = extractCommandLine(event.args);
    return checkShellCommand(command, config, event.cwd);
  }

  return { allow: true };
}

function formatResponse(protocol: Protocol, decision: GuardDecision): Record<string, unknown> {
  if (protocol === 'antigravity') {
    if (decision.allow) {
      return { decision: 'allow' };
    }
    return {
      decision: 'deny',
      reason: decision.reason ?? 'Blocked by BlindFill Guard.',
    };
  }

  // Claude Code protocol
  if (decision.allow) {
    return {};
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: decision.reason ?? 'Blocked by BlindFill Guard.',
    },
  };
}

async function readStdin(): Promise<string> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    });
    process.stdin.on('end', () => {
      resolvePromise(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', () => {
      resolvePromise('');
    });
  });
}

async function main(): Promise<void> {
  const rawInput = (await readStdin()).trim();
  if (!rawInput) {
    process.stdout.write('{}\n');
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  const event = normalizeHookEvent(parsed);
  if (!event) {
    process.stdout.write('{}\n');
    return;
  }

  const decision = evaluateEvent(event);
  const output = formatResponse(event.protocol, decision);
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

main().catch(() => {
  process.stdout.write('{}\n');
});
