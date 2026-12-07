import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

export const KEYCHAIN_SERVICE = 'com.blindfill.secrets';
const SECURITY_BIN = '/usr/bin/security';

function getMockFilePath(): string | null {
  const envVal = process.env.BLINDFILL_KEYCHAIN_MOCK_FILE?.trim();
  return envVal ? resolve(envVal) : null;
}

function readMockStore(mockFile: string): Record<string, string> {
  if (!existsSync(mockFile)) {
    return {};
  }
  try {
    const raw = readFileSync(mockFile, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') {
          out[k] = v;
        }
      }
      return out;
    }
  } catch {
    // Corrupted mock file -> start clean
  }
  return {};
}

function writeMockStore(mockFile: string, store: Record<string, string>): void {
  const dir = dirname(mockFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.keychain.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Ignore on non-POSIX
  }
  renameSync(tmpPath, mockFile);
  try {
    chmodSync(mockFile, 0o600);
  } catch {
    // Ignore
  }
}

function parseBlobValue(rawLine: string): string | null {
  // Matches: "acct"<blob>="MY_KEY" or "acct"<blob>=0x4D59  "MY"
  const quoted = rawLine.match(/<blob>="([^"]*)"\s*$/);
  if (quoted) {
    return quoted[1];
  }
  const hex = rawLine.match(/<blob>=0x([0-9A-Fa-f]+)/);
  if (hex) {
    try {
      return Buffer.from(hex[1], 'hex').toString('utf8');
    } catch {
      return null;
    }
  }
  return null;
}

function parseDumpKeychainOutput(output: string): string[] {
  const keys = new Set<string>();
  const blocks = output.split(/(?=^keychain:\s)/m);
  for (const block of blocks) {
    if (!block.includes('class: "genp"')) {
      continue;
    }
    let service: string | null = null;
    let account: string | null = null;
    for (const line of block.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('"svce"<blob>=')) {
        service = parseBlobValue(trimmed);
      } else if (trimmed.startsWith('"acct"<blob>=')) {
        account = parseBlobValue(trimmed);
      }
    }
    if (service === KEYCHAIN_SERVICE && account) {
      keys.add(account);
    }
  }
  return Array.from(keys).sort();
}

export function listKeychainKeys(): string[] {
  const mockFile = getMockFilePath();
  if (mockFile) {
    return Object.keys(readMockStore(mockFile)).sort();
  }
  if (process.platform !== 'darwin' || !existsSync(SECURITY_BIN)) {
    return [];
  }
  try {
    const out = execFileSync(SECURITY_BIN, ['dump-keychain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 20 * 1024 * 1024,
    });
    return parseDumpKeychainOutput(out);
  } catch {
    return [];
  }
}

export function saveToKeychain(key: string, value: string): void {
  const cleanKey = key.trim();
  if (!cleanKey) {
    throw new Error('Keychain key name must not be empty');
  }
  const mockFile = getMockFilePath();
  if (mockFile) {
    const store = readMockStore(mockFile);
    store[cleanKey] = value;
    writeMockStore(mockFile, store);
    return;
  }
  if (process.platform !== 'darwin' || !existsSync(SECURITY_BIN)) {
    throw new Error('macOS Keychain (/usr/bin/security) is unavailable on this platform');
  }
  try {
    execFileSync(
      SECURITY_BIN,
      ['add-generic-password', '-U', '-a', cleanKey, '-s', KEYCHAIN_SERVICE, '-w', value],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
  } catch {
    // Never include secret value in error messages
    throw new Error(`Failed to save keychain item "${cleanKey}"`);
  }
}

export function readFromKeychain(key: string): string | null {
  const cleanKey = key.trim();
  if (!cleanKey) {
    return null;
  }
  const mockFile = getMockFilePath();
  if (mockFile) {
    const store = readMockStore(mockFile);
    return Object.prototype.hasOwnProperty.call(store, cleanKey) ? store[cleanKey] : null;
  }
  if (process.platform !== 'darwin' || !existsSync(SECURITY_BIN)) {
    return null;
  }
  try {
    const out = execFileSync(
      SECURITY_BIN,
      ['find-generic-password', '-a', cleanKey, '-s', KEYCHAIN_SERVICE, '-w'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    return out.replace(/\r?\n$/, '');
  } catch {
    return null;
  }
}

export function deleteFromKeychain(key: string): boolean {
  const cleanKey = key.trim();
  if (!cleanKey) {
    return false;
  }
  const mockFile = getMockFilePath();
  if (mockFile) {
    const store = readMockStore(mockFile);
    if (!Object.prototype.hasOwnProperty.call(store, cleanKey)) {
      return false;
    }
    delete store[cleanKey];
    writeMockStore(mockFile, store);
    return true;
  }
  if (process.platform !== 'darwin' || !existsSync(SECURITY_BIN)) {
    return false;
  }
  try {
    execFileSync(
      SECURITY_BIN,
      ['delete-generic-password', '-a', cleanKey, '-s', KEYCHAIN_SERVICE],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    return true;
  } catch {
    return false;
  }
}

export function findMatchingKeychainKey(
  fieldKey: string,
  keychainKeys: string[],
  hint?: string
): string | undefined {
  if (keychainKeys.length === 0) return undefined;
  const candidates = [hint, fieldKey].filter((v): v is string => Boolean(v && v.trim()));
  for (const cand of candidates) {
    if (keychainKeys.includes(cand)) {
      return cand;
    }
    const lower = cand.toLowerCase();
    const ciMatch = keychainKeys.find((k) => k.toLowerCase() === lower);
    if (ciMatch) {
      return ciMatch;
    }
  }
  return undefined;
}
