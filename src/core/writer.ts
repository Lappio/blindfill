import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Document, parseDocument } from 'yaml';
import {
  expandHome,
  getConfigFilePath,
  loadConfig,
  registerProtectedFile,
} from './config.js';
import { readFromKeychain, saveToKeychain } from './keychain.js';
import {
  FormSubmitPayloadSchema,
  type ApplySubmissionResult,
  type FormSubmitPayload,
  type InspectTargetResult,
  type TargetFormat,
} from './schema.js';

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

const SHELL_RC_BASENAMES = new Set([
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.profile',
  'config.fish',
]);

export function resolveTargetPath(targetFile: string, cwd?: string): string {
  const expanded = expandHome(targetFile.trim());
  return cwd ? resolve(cwd, expanded) : resolve(expanded);
}

export function detectFormat(
  targetFile: string,
  explicitFormat?: TargetFormat,
  templateFile?: string
): TargetFormat {
  if (explicitFormat) {
    return explicitFormat;
  }
  if (templateFile && templateFile.trim()) {
    return 'template';
  }
  const lowerBase = basename(targetFile.trim()).toLowerCase();
  const ext = extname(lowerBase);
  if (ext === '.json') {
    return 'json';
  }
  if (ext === '.yaml' || ext === '.yml') {
    return 'yaml';
  }
  return 'dotenv';
}

export function evaluateRiskWarning(
  targetFile: string,
  cwd: string = process.cwd()
): string | undefined {
  const resolved = resolveTargetPath(targetFile, cwd);
  const home = homedir();
  const base = basename(resolved);
  const warnings: string[] = [];

  if (resolved === getConfigFilePath()) {
    warnings.push('Target points to BlindFill own configuration file.');
  }

  const sensitiveDirs = [
    join(home, '.ssh'),
    join(home, '.gnupg'),
    join(home, '.aws'),
    join(home, '.kube'),
    '/etc',
    '/private/etc',
    '/System',
    '/usr',
    '/bin',
    '/sbin',
  ];

  for (const dir of sensitiveDirs) {
    const rel = relative(dir, resolved);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      warnings.push(`Target is inside sensitive directory (${dir}).`);
      break;
    }
  }

  if (SHELL_RC_BASENAMES.has(base)) {
    warnings.push(`Target is a shell startup/profile file (${base}).`);
  }

  const resolvedCwd = resolve(cwd);
  const relFromCwd = relative(resolvedCwd, resolved);
  if (relFromCwd.startsWith('..') || isAbsolute(relFromCwd)) {
    warnings.push(`Target is outside current workspace (${resolvedCwd}).`);
  }

  return warnings.length > 0 ? warnings.join(' ') : undefined;
}

export function findNearestGitRoot(startDir: string): string | null {
  let current = resolve(startDir);
  while (true) {
    const dotGit = join(current, '.git');
    if (existsSync(dotGit)) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

function gitignorePatternMatches(patternLine: string, relPosix: string): boolean {
  let pattern = patternLine.trim();
  if (!pattern || pattern.startsWith('#') || pattern.startsWith('!')) {
    return false;
  }
  if (pattern.startsWith('./')) {
    pattern = pattern.slice(2);
  }
  const anchored = pattern.startsWith('/');
  if (anchored) {
    pattern = pattern.slice(1);
  }
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const rxBody = escaped.replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  if (anchored || pattern.includes('/')) {
    return new RegExp(`^${rxBody}$`).test(relPosix);
  }
  return new RegExp(`^${rxBody}$`).test(basename(relPosix));
}

export function isGitignored(resolvedTargetFile: string): boolean {
  const gitRoot = findNearestGitRoot(dirname(resolvedTargetFile));
  if (!gitRoot) {
    return false;
  }
  const relPosix = toPosixPath(relative(gitRoot, resolvedTargetFile));
  if (!relPosix || relPosix.startsWith('..') || isAbsolute(relPosix)) {
    return false;
  }
  const gitignorePath = join(gitRoot, '.gitignore');
  if (!existsSync(gitignorePath)) {
    return false;
  }
  const lines = readFileSync(gitignorePath, 'utf8').split(/\r?\n/);
  let ignored = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('!')) {
      if (gitignorePatternMatches(trimmed.slice(1), relPosix)) {
        ignored = false;
      }
    } else if (gitignorePatternMatches(trimmed, relPosix)) {
      ignored = true;
    }
  }
  return ignored;
}

export function ensureGitignored(resolvedTargetFile: string): boolean {
  const gitRoot = findNearestGitRoot(dirname(resolvedTargetFile));
  if (!gitRoot) {
    return false;
  }
  const relPosix = toPosixPath(relative(gitRoot, resolvedTargetFile));
  if (!relPosix || relPosix.startsWith('..') || isAbsolute(relPosix)) {
    return false;
  }
  if (isGitignored(resolvedTargetFile)) {
    return true;
  }

  const gitignorePath = join(gitRoot, '.gitignore');
  const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
  const needsLeadingNewline = existing.length > 0 && !existing.endsWith('\n');
  const marker = '# Added by BlindFill';
  const entry = `${needsLeadingNewline ? '\n' : ''}${existing.length > 0 ? '\n' : ''}${marker}\n${relPosix}\n`;
  writeFileSync(gitignorePath, existing + entry, 'utf8');
  return true;
}

function writeFileAtomic0600(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.blindfill.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Ignore on non-POSIX
  }
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore
  }
}

// --- Dotenv helpers ---

interface DotenvKeyLocation {
  key: string;
  startLine: number;
  endLine: number;
  exportPrefix: string;
  hasValue: boolean;
}

function scanDotenvLines(lines: string[]): DotenvKeyLocation[] {
  const locations: DotenvKeyLocation[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const match = line.match(/^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.-]*)\s*=(.*)$/);
    if (!match) {
      i++;
      continue;
    }
    const exportPrefix = match[1];
    const key = match[2];
    const rest = match[3];
    const trimmedRest = rest.trim();

    let endLine = i;
    let rawVal = trimmedRest;

    // Handle multi-line double or single quoted values
    if (
      (trimmedRest.startsWith('"') && !isClosedDoubleQuote(trimmedRest)) ||
      (trimmedRest.startsWith("'") && !isClosedSingleQuote(trimmedRest))
    ) {
      const quoteChar = trimmedRest[0];
      let j = i + 1;
      while (j < lines.length) {
        const candidate = lines[j];
        rawVal += `\n${candidate}`;
        const closed =
          quoteChar === '"'
            ? hasUnescapedQuote(candidate, '"')
            : candidate.includes("'");
        if (closed) {
          endLine = j;
          break;
        }
        endLine = j;
        j++;
      }
    }

    let hasValue = false;
    if (trimmedRest.startsWith('"') || trimmedRest.startsWith("'")) {
      const stripped = rawVal.slice(1).replace(/["']\s*(?:#.*)?$/, '');
      hasValue = stripped.length > 0;
    } else {
      const withoutComment = trimmedRest.replace(/\s+#.*$/, '').trim();
      hasValue = withoutComment.length > 0;
    }

    locations.push({ key, startLine: i, endLine, exportPrefix, hasValue });
    i = endLine + 1;
  }
  return locations;
}

function hasUnescapedQuote(segment: string, quote: string): boolean {
  let escaped = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === quote) {
      return true;
    }
  }
  return false;
}

function isClosedDoubleQuote(val: string): boolean {
  // Starts with '"'
  let escaped = false;
  for (let i = 1; i < val.length; i++) {
    const ch = val[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      return true;
    }
  }
  return false;
}

function isClosedSingleQuote(val: string): boolean {
  return val.indexOf("'", 1) !== -1;
}

export function formatDotenvValue(value: string): string {
  if (value === '') {
    return '""';
  }
  const safeBare = /^[A-Za-z0-9._/:@+-]+$/.test(value);
  if (safeBare) {
    return value;
  }
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

function updateDotenvContent(
  existingContent: string,
  updates: Map<string, string>
): string {
  if (updates.size === 0) {
    return existingContent;
  }
  const hasTrailingNewline = existingContent.endsWith('\n');
  const rawLines = existingContent.length > 0
    ? (hasTrailingNewline ? existingContent.slice(0, -1) : existingContent).split('\n')
    : [];
  const locations = scanDotenvLines(rawLines);
  const replacedKeys = new Set<string>();

  // Build map from startLine -> location (if duplicate keys exist, update last occurrence or all? update all occurrences of key)
  const locByStart = new Map<number, DotenvKeyLocation>();
  for (const loc of locations) {
    locByStart.set(loc.startLine, loc);
  }

  const outLines: string[] = [];
  let i = 0;
  while (i < rawLines.length) {
    const loc = locByStart.get(i);
    if (loc && updates.has(loc.key)) {
      const val = updates.get(loc.key)!;
      outLines.push(`${loc.exportPrefix}${loc.key}=${formatDotenvValue(val)}`);
      replacedKeys.add(loc.key);
      i = loc.endLine + 1;
    } else {
      outLines.push(rawLines[i]);
      i++;
    }
  }

  for (const [key, val] of updates.entries()) {
    if (!replacedKeys.has(key)) {
      outLines.push(`${key}=${formatDotenvValue(val)}`);
    }
  }

  return `${outLines.join('\n')}\n`;
}

// --- Nested path helpers (JSON / YAML) ---

function splitTargetPath(pathStr: string): string[] {
  const segments = pathStr
    .split('.')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new Error(`Invalid empty target path: "${pathStr}"`);
  }
  for (const seg of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      throw new Error(`Forbidden path segment: "${seg}"`);
    }
  }
  return segments;
}

function hasNestedValue(obj: unknown, pathStr: string): boolean {
  if (!obj || typeof obj !== 'object') return false;
  const segments = pathStr.split('.').filter(Boolean);
  let cur: unknown = obj;
  for (const seg of segments) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
      return false;
    }
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) {
      return false;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  if (cur === undefined || cur === null) return false;
  if (typeof cur === 'string') return cur.length > 0;
  return true;
}

function collectLeafPaths(obj: unknown, prefix = '', out: string[] = []): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return out;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      collectLeafPaths(v, full, out);
    } else if (v !== undefined && v !== null && v !== '') {
      out.push(full);
    }
  }
  return out;
}

function setNestedJsonValue(
  root: Record<string, unknown>,
  pathStr: string,
  value: string | boolean | number
): void {
  const segments = splitTargetPath(pathStr);
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    const next = cur[seg];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      cur[seg] = {};
    }
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[segments[segments.length - 1]] = value;
}

function updateJsonContent(
  existingContent: string,
  updates: Map<string, string | boolean | number>
): string {
  let root: Record<string, unknown> = {};
  if (existingContent.trim()) {
    const parsed = JSON.parse(existingContent) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      root = parsed as Record<string, unknown>;
    } else {
      throw new Error('Target JSON file must contain a top-level JSON object');
    }
  }
  for (const [pathStr, val] of updates.entries()) {
    setNestedJsonValue(root, pathStr, val);
  }
  return `${JSON.stringify(root, null, 2)}\n`;
}

function updateYamlContent(
  existingContent: string,
  updates: Map<string, string | boolean | number>
): string {
  const doc = existingContent.trim()
    ? parseDocument(existingContent)
    : new Document({});
  if (!doc.contents || typeof doc.contents !== 'object') {
    const fresh = new Document({});
    for (const [pathStr, val] of updates.entries()) {
      const segments = splitTargetPath(pathStr);
      fresh.setIn(segments, val);
    }
    const rendered = fresh.toString();
    return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
  }
  for (const [pathStr, val] of updates.entries()) {
    const segments = splitTargetPath(pathStr);
    doc.setIn(segments, val);
  }
  const rendered = doc.toString();
  return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
}

// --- Template helpers ---

const TEMPLATE_PLACEHOLDER_RX = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

function extractTemplateKeys(templateContent: string): string[] {
  const found = new Set<string>();
  let match: RegExpExecArray | null;
  const rx = new RegExp(TEMPLATE_PLACEHOLDER_RX.source, 'g');
  while ((match = rx.exec(templateContent)) !== null) {
    found.add(match[1]);
  }
  return Array.from(found);
}

function renderTemplateContent(
  templateContent: string,
  updates: Map<string, string | boolean | number>
): string {
  return templateContent.replace(TEMPLATE_PLACEHOLDER_RX, (fullMatch, key: string) => {
    if (updates.has(key)) {
      return String(updates.get(key));
    }
    return fullMatch;
  });
}

// --- Public API ---

export function inspectTargetKeys(
  targetFile: string,
  format?: TargetFormat,
  keys?: string[],
  cwd?: string,
  templateFile?: string
): InspectTargetResult {
  const resolvedTargetFile = resolveTargetPath(targetFile, cwd);
  const resolvedFormat = detectFormat(targetFile, format, templateFile);
  const exists = existsSync(resolvedTargetFile);
  const keyStatus: Record<string, 'set' | 'missing'> = {};
  let allKeys: string[] = [];

  if (exists) {
    const content = readFileSync(resolvedTargetFile, 'utf8');
    if (resolvedFormat === 'dotenv') {
      const locs = scanDotenvLines(content.split(/\r?\n/));
      const setKeys = new Set<string>();
      for (const loc of locs) {
        if (loc.hasValue) {
          setKeys.add(loc.key);
        }
      }
      allKeys = Array.from(setKeys);
      for (const k of keys ?? allKeys) {
        keyStatus[k] = setKeys.has(k) ? 'set' : 'missing';
      }
    } else if (resolvedFormat === 'json') {
      try {
        const parsed = content.trim() ? (JSON.parse(content) as unknown) : {};
        allKeys = collectLeafPaths(parsed);
        for (const k of keys ?? allKeys) {
          keyStatus[k] = hasNestedValue(parsed, k) ? 'set' : 'missing';
        }
      } catch {
        for (const k of keys ?? []) {
          keyStatus[k] = 'missing';
        }
      }
    } else if (resolvedFormat === 'yaml') {
      try {
        const doc = parseDocument(content);
        const parsed = doc.toJS() as unknown;
        allKeys = collectLeafPaths(parsed);
        for (const k of keys ?? allKeys) {
          keyStatus[k] = hasNestedValue(parsed, k) ? 'set' : 'missing';
        }
      } catch {
        for (const k of keys ?? []) {
          keyStatus[k] = 'missing';
        }
      }
    } else if (resolvedFormat === 'template') {
      const unresolvedInTarget = new Set(extractTemplateKeys(content));
      let templateKeys: string[] = [];
      if (templateFile) {
        const resolvedTpl = resolveTargetPath(templateFile, cwd);
        if (existsSync(resolvedTpl)) {
          templateKeys = extractTemplateKeys(readFileSync(resolvedTpl, 'utf8'));
        }
      }
      allKeys = templateKeys.filter((k) => !unresolvedInTarget.has(k));
      for (const k of keys ?? templateKeys) {
        keyStatus[k] = unresolvedInTarget.has(k) ? 'missing' : 'set';
      }
    }
  } else {
    for (const k of keys ?? []) {
      keyStatus[k] = 'missing';
    }
  }

  return {
    exists,
    resolvedTargetFile,
    format: resolvedFormat,
    keys: keyStatus,
    allKeys,
  };
}

export function applySubmission(
  rawPayload: FormSubmitPayload,
  cwd?: string
): ApplySubmissionResult {
  const payload = FormSubmitPayloadSchema.parse(rawPayload);
  const config = loadConfig();
  const resolvedTargetFile = resolveTargetPath(payload.targetFile, cwd);
  const format = detectFormat(payload.targetFile, payload.format, payload.templateFile);

  const updates = new Map<string, string | boolean | number>();
  const savedKeys: string[] = [];
  const skippedKeys: string[] = [];
  const keychainSavedKeys: string[] = [];

  for (const entry of payload.entries) {
    const destKey = (entry.targetPath && entry.targetPath.trim()) || entry.key;
    let resolvedVal: string | boolean | number | undefined;

    if (entry.useKeychainKey && entry.useKeychainKey.trim()) {
      const kcVal = readFromKeychain(entry.useKeychainKey.trim());
      if (kcVal === null) {
        throw new Error(`Keychain key "${entry.useKeychainKey.trim()}" not found`);
      }
      resolvedVal = kcVal;
    } else if (entry.keepExisting) {
      skippedKeys.push(entry.key);
      continue;
    } else if (entry.value === undefined || entry.value === '') {
      skippedKeys.push(entry.key);
      continue;
    } else {
      resolvedVal = entry.value;
    }

    if (entry.saveToKeychain) {
      const kcName = (entry.keychainName && entry.keychainName.trim()) || entry.key;
      saveToKeychain(kcName, String(resolvedVal));
      keychainSavedKeys.push(kcName);
    }

    updates.set(destKey, resolvedVal);
    savedKeys.push(entry.key);
  }

  const targetExists = existsSync(resolvedTargetFile);
  const shouldWrite = updates.size > 0 || !targetExists;

  if (shouldWrite) {
    const existing = targetExists ? readFileSync(resolvedTargetFile, 'utf8') : '';
    let nextContent: string;

    if (format === 'dotenv') {
      const stringUpdates = new Map<string, string>();
      for (const [k, v] of updates.entries()) {
        stringUpdates.set(k, String(v));
      }
      nextContent = updateDotenvContent(existing, stringUpdates);
    } else if (format === 'json') {
      nextContent = updateJsonContent(existing, updates);
    } else if (format === 'yaml') {
      nextContent = updateYamlContent(existing, updates);
    } else if (format === 'template') {
      if (!payload.templateFile || !payload.templateFile.trim()) {
        throw new Error('templateFile is required when format is "template"');
      }
      const resolvedTpl = resolveTargetPath(payload.templateFile, cwd);
      if (!existsSync(resolvedTpl)) {
        throw new Error(`Template file not found: ${resolvedTpl}`);
      }
      const templateContent = readFileSync(resolvedTpl, 'utf8');
      nextContent = renderTemplateContent(templateContent, updates);
    } else {
      throw new Error(`Unsupported target format: ${String(format)}`);
    }

    writeFileAtomic0600(resolvedTargetFile, nextContent);
  }

  const autoGitignore = payload.autoGitignore ?? config.autoGitignore;
  const gitIgnored = autoGitignore
    ? ensureGitignored(resolvedTargetFile)
    : isGitignored(resolvedTargetFile);

  registerProtectedFile(resolvedTargetFile);

  const result: ApplySubmissionResult = {
    ok: true,
    targetFile: payload.targetFile,
    resolvedTargetFile,
    savedKeys,
    skippedKeys,
    gitIgnored,
  };
  if (keychainSavedKeys.length > 0) {
    result.keychainSavedKeys = keychainSavedKeys;
  }
  return result;
}
