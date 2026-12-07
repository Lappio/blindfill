import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  BlindFillConfigSchema,
  type BlindFillConfig,
  type ProtectionMode,
} from './schema.js';

export const DEFAULT_PROTECTED_PATTERNS: readonly string[] = [
  '.env',
  '.env.*',
  '*.secrets.json',
  '*.secret.json',
  '*.secrets.yaml',
  '*.secret.yaml',
];

const EXCLUDED_SUFFIXES = [
  '.example',
  '.sample',
  '.template',
  '.tpl',
  '.dist',
];

export function expandHome(inputPath: string): string {
  if (inputPath === '~') {
    return homedir();
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return join(homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function getConfigDir(): string {
  const override = process.env.BLINDFILL_CONFIG_DIR?.trim();
  if (override) {
    return resolve(expandHome(override));
  }
  return join(homedir(), '.config', 'blindfill');
}

export function getConfigFilePath(): string {
  return join(getConfigDir(), 'config.json');
}

export function getDefaultConfig(): BlindFillConfig {
  return {
    protectionMode: 'balanced',
    autoGitignore: true,
    protectedPatterns: [...DEFAULT_PROTECTED_PATTERNS],
    protectedFiles: [],
  };
}

export function loadConfig(): BlindFillConfig {
  const configPath = getConfigFilePath();
  const defaults = getDefaultConfig();
  if (!existsSync(configPath)) {
    return defaults;
  }
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const merged = {
      protectionMode:
        parsed.protectionMode === 'balanced' || parsed.protectionMode === 'lightweight'
          ? parsed.protectionMode
          : defaults.protectionMode,
      autoGitignore:
        typeof parsed.autoGitignore === 'boolean'
          ? parsed.autoGitignore
          : defaults.autoGitignore,
      protectedPatterns: Array.isArray(parsed.protectedPatterns)
        ? parsed.protectedPatterns.filter((x): x is string => typeof x === 'string')
        : defaults.protectedPatterns,
      protectedFiles: Array.isArray(parsed.protectedFiles)
        ? parsed.protectedFiles.filter((x): x is string => typeof x === 'string')
        : defaults.protectedFiles,
    };
    return BlindFillConfigSchema.parse(merged);
  } catch {
    return defaults;
  }
}

export function saveConfig(config: BlindFillConfig): BlindFillConfig {
  const validated = BlindFillConfigSchema.parse({
    ...config,
    protectedFiles: Array.from(new Set(config.protectedFiles)),
    protectedPatterns: Array.from(new Set(config.protectedPatterns)),
  });
  const configPath = getConfigFilePath();
  const dir = dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tmpPath = join(dir, `.config.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort on non-POSIX filesystems
  }
  renameSync(tmpPath, configPath);
  try {
    chmodSync(configPath, 0o600);
  } catch {
    // Best-effort
  }
  return validated;
}

export function setProtectionMode(mode: ProtectionMode): BlindFillConfig {
  const config = loadConfig();
  config.protectionMode = mode;
  return saveConfig(config);
}

function normalizeTrackedPath(filePath: string, cwd?: string): string {
  const expanded = expandHome(filePath.trim());
  const abs = cwd ? resolve(cwd, expanded) : resolve(expanded);
  try {
    if (existsSync(abs)) {
      return realpathSync(abs);
    }
  } catch {
    // Ignore realpath failure
  }
  return abs;
}

export function registerProtectedFile(filePath: string, cwd?: string): BlindFillConfig {
  const config = loadConfig();
  const normalized = normalizeTrackedPath(filePath, cwd);
  if (!config.protectedFiles.includes(normalized)) {
    config.protectedFiles.push(normalized);
  }
  return saveConfig(config);
}

export function removeProtectedFile(filePath: string, cwd?: string): BlindFillConfig {
  const config = loadConfig();
  const trimmed = filePath.trim();
  const normalized = normalizeTrackedPath(trimmed, cwd);
  const abs = cwd ? resolve(cwd, expandHome(trimmed)) : resolve(expandHome(trimmed));
  config.protectedFiles = config.protectedFiles.filter((entry) => {
    if (entry === trimmed || entry === normalized || entry === abs) {
      return false;
    }
    try {
      const entryNorm = normalizeTrackedPath(entry);
      if (entryNorm === normalized || entryNorm === abs) {
        return false;
      }
    } catch {
      // Keep entry if comparison fails
    }
    return true;
  });
  return saveConfig(config);
}

export function isExcludedSafeTemplatePath(filePath: string): boolean {
  const name = basename(filePath.trim()).toLowerCase();
  if (!name) return false;
  return EXCLUDED_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexStr = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${regexStr}$`, 'i');
}

export function isProtectedPath(
  filePath: string,
  config: BlindFillConfig = loadConfig(),
  cwd?: string
): boolean {
  const raw = filePath?.trim();
  if (!raw) return false;

  if (isExcludedSafeTemplatePath(raw)) {
    return false;
  }

  const expanded = expandHome(raw);
  const absPath = cwd ? resolve(cwd, expanded) : resolve(expanded);
  let realPath: string | null = null;
  try {
    if (existsSync(absPath)) {
      realPath = realpathSync(absPath);
    }
  } catch {
    realPath = null;
  }

  // Check explicitly registered protected files
  for (const pf of config.protectedFiles) {
    const pfExpanded = expandHome(pf);
    const pfAbs = resolve(pfExpanded);
    if (pf === raw || pfAbs === absPath || (realPath && pfAbs === realPath)) {
      return true;
    }
    try {
      if (existsSync(pfAbs)) {
        const pfReal = realpathSync(pfAbs);
        if (pfReal === absPath || (realPath && pfReal === realPath)) {
          return true;
        }
      }
    } catch {
      // Ignore
    }
  }

  // Check glob patterns against basename (or full normalized path if pattern includes '/')
  const base = basename(expanded);
  const posixPath = expanded.replace(/\\/g, '/');
  for (const pattern of config.protectedPatterns) {
    if (!pattern) continue;
    const rx = globToRegExp(pattern);
    if (pattern.includes('/')) {
      if (rx.test(posixPath) || rx.test(absPath.replace(/\\/g, '/'))) {
        return true;
      }
    } else if (rx.test(base)) {
      return true;
    }
  }

  return false;
}
