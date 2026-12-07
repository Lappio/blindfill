import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type {
  ApplySubmissionResult,
  FieldType,
  FormSubmitEntry,
  FormSubmitPayload,
  FormViewField,
  FormViewPayload,
  InspectTargetResult,
  ProtectionMode,
  TargetFormat,
  VaultOpPayload,
} from '../core/schema.js';

declare global {
  interface Window {
    __BLINDFILL_SESSION__?: FormViewPayload;
  }
}

interface VaultOpResponse {
  ok: boolean;
  error?: string;
  deleted?: boolean;
  exists?: boolean;
  resolvedTargetFile?: string;
  format?: TargetFormat;
  keys?: Record<string, 'set' | 'missing'>;
  allKeys?: string[];
  keychainKeys?: string[];
  protectedFiles?: string[];
  protectionMode?: ProtectionMode;
}

interface Transport {
  readonly kind: 'web' | 'mcp-app';
  submitForm(payload: FormSubmitPayload): Promise<ApplySubmissionResult>;
  cancelForm(): Promise<void>;
  setProtectionMode(mode: ProtectionMode): Promise<{ ok: true; protectionMode: ProtectionMode }>;
  vaultOp(op: VaultOpPayload): Promise<VaultOpResponse>;
  notifyFormSaved(result: ApplySubmissionResult): Promise<boolean>;
}

interface FieldDraft {
  value: string;
  boolValue: boolean;
  boolTouched: boolean;
  revealed: boolean;
  useKeychain: boolean;
  selectedKeychainKey: string;
  saveToKeychain: boolean;
  keychainName: string;
  error: string | null;
}

interface DynamicRow {
  id: number;
  key: string;
  isSecret: boolean;
  value: string;
  revealed: boolean;
  useKeychain: boolean;
  selectedKeychainKey: string;
  saveToKeychain: boolean;
  keychainName: string;
}

type VaultTab = 'quick-fill' | 'keychain' | 'protection';

interface UiState {
  phase: 'loading' | 'ready' | 'submitted' | 'cancelled' | 'error';
  loadingTitle: string;
  loadingTarget: string;
  errorMessage: string;
  payload: FormViewPayload | null;
  autoGitignore: boolean;
  fieldDrafts: Record<string, FieldDraft>;
  extraRows: DynamicRow[];
  submitting: boolean;
  modeUpdating: boolean;
  formError: string | null;
  submitResult: ApplySubmissionResult | null;
  chatNotified: boolean;
  // Vault state
  vaultTab: VaultTab;
  vaultTargetFile: string;
  vaultFormat: TargetFormat | '';
  vaultAutoGitignore: boolean;
  vaultRows: DynamicRow[];
  vaultInspecting: boolean;
  vaultInspection: InspectTargetResult | null;
  vaultLastSaved: ApplySubmissionResult | null;
  vaultError: string | null;
  vaultBusy: boolean;
  vaultNewProtectedFile: string;
  pendingDeleteKey: string | null;
}

// Static inline SVG icons (zero external assets, strict CSP safe)
const ICONS = {
  shield: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`,
  lock: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,
  file: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`,
  eye: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`,
  eyeOff: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`,
  alert: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`,
  check: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`,
  key: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>`,
  trash: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>`,
  plus: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`,
  refresh: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>`,
};

let nextRowId = 1;
function makeDynamicRow(initialKey = ''): DynamicRow {
  return {
    id: nextRowId++,
    key: initialKey,
    isSecret: true,
    value: '',
    revealed: false,
    useKeychain: false,
    selectedKeychainKey: '',
    saveToKeychain: false,
    keychainName: '',
  };
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svgSpan(svgHtml: string, className?: string): HTMLSpanElement {
  const span = document.createElement('span');
  if (className) span.className = className;
  span.style.display = 'inline-flex';
  span.style.alignItems = 'center';
  span.innerHTML = svgHtml;
  return span;
}

function showToast(message: string, isError = false): void {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const toast = el('div', isError ? 'bf-toast is-error' : 'bf-toast', message);
  root.appendChild(toast);
  window.setTimeout(() => {
    toast.remove();
  }, 2800);
}

function fieldDraftId(field: FormViewField, index: number): string {
  return `${index}:${field.targetPath || field.key}`;
}

function resolveFieldType(field: FormViewField): FieldType {
  return field.type ?? 'secret';
}

function buildSanitizedChatMessage(result: ApplySubmissionResult): string {
  const target = result.targetFile || result.resolvedTargetFile;
  if (result.savedKeys.length > 0) {
    return `✅ 已通过 BlindFill 盲填保存以下字段到 ${target}：${result.savedKeys.join(', ')}（明文已隐藏，请继续执行）`;
  }
  if (result.skippedKeys.length > 0) {
    return `✅ 已确认 ${target} 中的已有配置字段：${result.skippedKeys.join(', ')}（保留原值，明文已隐藏，请继续执行）`;
  }
  return `✅ 已通过 BlindFill 完成 ${target} 配置确认（明文已隐藏，请继续执行）`;
}

// --- Transports ---

function createWebTransport(session: FormViewPayload): Transport {
  const token = session.webToken ?? '';

  async function postJson<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-BlindFill-Token': token,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = { error: text };
      }
    }
    if (!res.ok || parsed.ok === false) {
      const msg =
        typeof parsed.error === 'string' && parsed.error
          ? parsed.error
          : `请求失败 (HTTP ${res.status})`;
      throw new Error(msg);
    }
    return parsed as T;
  }

  return {
    kind: 'web',
    submitForm(payload) {
      return postJson<ApplySubmissionResult>('/api/submit', payload);
    },
    async cancelForm() {
      await postJson('/api/cancel', {});
    },
    setProtectionMode(mode) {
      return postJson<{ ok: true; protectionMode: ProtectionMode }>('/api/mode', { mode });
    },
    vaultOp(op) {
      return postJson<VaultOpResponse>('/api/vault', op);
    },
    async notifyFormSaved() {
      return false;
    },
  };
}

function extractToolStructured<T>(result: {
  isError?: boolean;
  content?: Array<{ type: string; [key: string]: unknown }>;
  structuredContent?: unknown;
}): T {
  const getFirstText = (): string | undefined => {
    const block = result.content?.find(
      (c) => c.type === 'text' && typeof c.text === 'string'
    );
    return typeof block?.text === 'string' ? block.text : undefined;
  };
  if (result.isError) {
    throw new Error(getFirstText() || '工具执行失败');
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as T;
  }
  const text = getFirstText();
  if (text) {
    try {
      return JSON.parse(text) as T;
    } catch {
      // fall through
    }
  }
  throw new Error('服务端返回了无效的结果格式');
}

function createMcpAppTransport(app: App): Transport {
  return {
    kind: 'mcp-app',
    async submitForm(payload) {
      const res = await app.callServerTool({
        name: 'app_submit_form',
        arguments: payload as unknown as Record<string, unknown>,
      });
      return extractToolStructured<ApplySubmissionResult>(res);
    },
    async cancelForm() {
      // MCP App frame remains active; local UI switches to cancelled view.
    },
    async setProtectionMode(mode) {
      const res = await app.callServerTool({
        name: 'app_set_mode',
        arguments: { mode },
      });
      return extractToolStructured<{ ok: true; protectionMode: ProtectionMode }>(res);
    },
    async vaultOp(op) {
      const res = await app.callServerTool({
        name: 'app_vault_ops',
        arguments: op as unknown as Record<string, unknown>,
      });
      return extractToolStructured<VaultOpResponse>(res);
    },
    async notifyFormSaved(result) {
      try {
        if (!app.getHostCapabilities()?.message) {
          return false;
        }
        const msgResult = await app.sendMessage({
          role: 'user',
          content: [
            {
              type: 'text',
              text: buildSanitizedChatMessage(result),
            },
          ],
        });
        return !msgResult.isError;
      } catch {
        return false;
      }
    },
  };
}

// --- Application State & Controller ---

const state: UiState = {
  phase: 'loading',
  loadingTitle: 'BlindFill',
  loadingTarget: '',
  errorMessage: '',
  payload: null,
  autoGitignore: true,
  fieldDrafts: {},
  extraRows: [],
  submitting: false,
  modeUpdating: false,
  formError: null,
  submitResult: null,
  chatNotified: false,
  vaultTab: 'quick-fill',
  vaultTargetFile: '.env',
  vaultFormat: '',
  vaultAutoGitignore: true,
  vaultRows: [makeDynamicRow()],
  vaultInspecting: false,
  vaultInspection: null,
  vaultLastSaved: null,
  vaultError: null,
  vaultBusy: false,
  vaultNewProtectedFile: '',
  pendingDeleteKey: null,
};

let transport: Transport | null = null;

function clearAllSecretDrafts(): void {
  for (const draft of Object.values(state.fieldDrafts)) {
    draft.value = '';
    draft.revealed = false;
  }
  for (const row of state.extraRows) {
    row.value = '';
    row.revealed = false;
  }
  for (const row of state.vaultRows) {
    row.value = '';
    row.revealed = false;
  }
}

function hydratePayload(payload: FormViewPayload): void {
  state.payload = payload;
  state.phase = 'ready';
  state.autoGitignore = payload.autoGitignore;
  state.vaultAutoGitignore = payload.autoGitignore;
  state.formError = null;
  state.vaultError = null;
  state.submitResult = null;
  state.chatNotified = false;
  state.extraRows = [];
  state.fieldDrafts = {};
  state.pendingDeleteKey = null;

  payload.fields.forEach((field, idx) => {
    const id = fieldDraftId(field, idx);
    const defaultKc = field.keychainMatch || payload.keychainKeys[0] || '';
    state.fieldDrafts[id] = {
      value: '',
      boolValue: false,
      boolTouched: false,
      revealed: false,
      useKeychain: false,
      selectedKeychainKey: defaultKc,
      saveToKeychain: false,
      keychainName: field.keychainHint || field.key,
      error: null,
    };
  });

  if (payload.mode === 'vault') {
    if (payload.targetFile) {
      state.vaultTargetFile = payload.targetFile;
    }
    if (state.vaultRows.length === 0) {
      state.vaultRows = [makeDynamicRow()];
    }
  }

  document.title = payload.title ? `${payload.title} — BlindFill` : 'BlindFill — 零明文安全盲填';
  render();
}

async function handleSwitchProtectionMode(nextMode: ProtectionMode): Promise<void> {
  if (!state.payload || !transport || state.modeUpdating) return;
  if (state.payload.protectionMode === nextMode) return;

  state.modeUpdating = true;
  render();
  try {
    const res = await transport.setProtectionMode(nextMode);
    state.payload.protectionMode = res.protectionMode;
    showToast(
      res.protectionMode === 'balanced'
        ? '已切换为 🛡️ 平衡模式（自动拦截敏感文件读取）'
        : '已切换为 🪶 轻量模式（仅盲填保护明文）'
    );
  } catch (err) {
    showToast(err instanceof Error ? err.message : '切换保护模式失败', true);
  } finally {
    state.modeUpdating = false;
    render();
  }
}

async function handleFormSubmit(): Promise<void> {
  if (!state.payload || !transport || state.submitting) return;
  const payload = state.payload;
  state.formError = null;

  const entries: FormSubmitEntry[] = [];
  let hasError = false;

  payload.fields.forEach((field, idx) => {
    const id = fieldDraftId(field, idx);
    const draft = state.fieldDrafts[id];
    if (!draft) return;
    draft.error = null;

    const fieldType = resolveFieldType(field);
    const required = Boolean(field.required) && !field.existsInTarget;

    if (draft.useKeychain && fieldType !== 'boolean') {
      if (!draft.selectedKeychainKey) {
        draft.error = '请选择要复用的钥匙串键名';
        hasError = true;
        return;
      }
      entries.push({
        key: field.key,
        targetPath: field.targetPath,
        useKeychainKey: draft.selectedKeychainKey,
      });
      return;
    }

    if (fieldType === 'boolean') {
      if (field.existsInTarget && !draft.boolTouched) {
        entries.push({
          key: field.key,
          targetPath: field.targetPath,
          keepExisting: true,
        });
      } else {
        entries.push({
          key: field.key,
          targetPath: field.targetPath,
          value: draft.boolValue,
        });
      }
      return;
    }

    const rawVal = draft.value;
    const isBlank = rawVal.length === 0;
    if (isBlank) {
      if (field.existsInTarget) {
        entries.push({
          key: field.key,
          targetPath: field.targetPath,
          keepExisting: true,
        });
        return;
      }
      if (required) {
        draft.error = '此字段为必填项';
        hasError = true;
        return;
      }
      return;
    }

    const entry: FormSubmitEntry = {
      key: field.key,
      targetPath: field.targetPath,
      value: rawVal,
    };
    if (draft.saveToKeychain) {
      entry.saveToKeychain = true;
      const kcName = draft.keychainName.trim();
      if (kcName) {
        entry.keychainName = kcName;
      }
    }
    entries.push(entry);
  });

  // Extra ad-hoc fields
  for (const row of state.extraRows) {
    const key = row.key.trim();
    if (!key && !row.value && !row.useKeychain) {
      continue;
    }
    if (!key) {
      state.formError = '额外字段的键名不能为空';
      hasError = true;
      break;
    }
    if (row.useKeychain) {
      if (!row.selectedKeychainKey) {
        state.formError = `额外字段 "${key}" 请选择钥匙串键名`;
        hasError = true;
        break;
      }
      entries.push({
        key,
        useKeychainKey: row.selectedKeychainKey,
      });
    } else if (row.value.length > 0) {
      const entry: FormSubmitEntry = {
        key,
        value: row.value,
      };
      if (row.saveToKeychain) {
        entry.saveToKeychain = true;
        if (row.keychainName.trim()) {
          entry.keychainName = row.keychainName.trim();
        }
      }
      entries.push(entry);
    }
  }

  if (hasError) {
    render();
    const errEl = document.querySelector('.bf-field-card.has-error input, .bf-field-card.has-error textarea, .bf-field-card.has-error select') as HTMLElement | null;
    errEl?.focus();
    return;
  }

  if (!payload.targetFile) {
    state.formError = '缺少目标文件路径';
    render();
    return;
  }

  state.submitting = true;
  render();

  try {
    const submitPayload: FormSubmitPayload = {
      sessionId: payload.sessionId,
      targetFile: payload.targetFile,
      format: payload.format,
      templateFile: payload.templateFile,
      autoGitignore: state.autoGitignore,
      entries,
    };
    const result = await transport.submitForm(submitPayload);
    clearAllSecretDrafts();
    state.submitResult = result;
    state.phase = 'submitted';
    state.submitting = false;

    if (transport.kind === 'mcp-app') {
      state.chatNotified = await transport.notifyFormSaved(result);
    }
    render();
  } catch (err) {
    state.submitting = false;
    state.formError = err instanceof Error ? err.message : '保存失败，请重试';
    render();
  }
}

async function handleFormCancel(): Promise<void> {
  if (!transport || state.submitting) return;
  state.submitting = true;
  render();
  try {
    await transport.cancelForm();
  } catch {
    // Ignore cancel transport error if server already closed
  } finally {
    clearAllSecretDrafts();
    state.submitting = false;
    state.phase = 'cancelled';
    render();
  }
}

// --- Vault Actions ---

async function refreshVaultState(targetFile?: string, format?: TargetFormat): Promise<void> {
  if (!transport || !state.payload) return;
  state.vaultInspecting = true;
  state.vaultError = null;
  render();
  try {
    const res = await transport.vaultOp({
      action: 'inspect',
      targetFile: targetFile || undefined,
      format: format || undefined,
    });
    if (Array.isArray(res.keychainKeys)) {
      state.payload.keychainKeys = res.keychainKeys;
    }
    if (Array.isArray(res.protectedFiles)) {
      state.payload.protectedFiles = res.protectedFiles;
    }
    if (res.protectionMode) {
      state.payload.protectionMode = res.protectionMode;
    }
    if (targetFile && typeof res.exists === 'boolean') {
      state.vaultInspection = {
        exists: res.exists,
        resolvedTargetFile: res.resolvedTargetFile || targetFile,
        format: res.format || 'dotenv',
        keys: res.keys || {},
        allKeys: res.allKeys || [],
      };
    }
  } catch (err) {
    state.vaultError = err instanceof Error ? err.message : '检查失败';
    showToast(state.vaultError, true);
  } finally {
    state.vaultInspecting = false;
    render();
  }
}

async function handleVaultQuickSubmit(): Promise<void> {
  if (!transport || !state.payload || state.vaultBusy) return;
  state.vaultError = null;
  state.vaultLastSaved = null;

  const targetFile = state.vaultTargetFile.trim();
  if (!targetFile) {
    state.vaultError = '请输入目标文件路径（例如 .env 或 config.secrets.json）';
    render();
    return;
  }

  const entries: FormSubmitEntry[] = [];
  for (const row of state.vaultRows) {
    const key = row.key.trim();
    if (!key && !row.value && !row.useKeychain) continue;
    if (!key) {
      state.vaultError = '请填写字段键名';
      render();
      return;
    }
    if (row.useKeychain) {
      if (!row.selectedKeychainKey) {
        state.vaultError = `字段 "${key}" 请选择钥匙串键名`;
        render();
        return;
      }
      entries.push({ key, useKeychainKey: row.selectedKeychainKey });
    } else if (row.value.length > 0) {
      const entry: FormSubmitEntry = { key, value: row.value };
      if (row.saveToKeychain) {
        entry.saveToKeychain = true;
        if (row.keychainName.trim()) {
          entry.keychainName = row.keychainName.trim();
        }
      }
      entries.push(entry);
    } else {
      state.vaultError = `字段 "${key}" 的值不能为空（或选择从钥匙串复用）`;
      render();
      return;
    }
  }

  if (entries.length === 0) {
    state.vaultError = '请至少添加一个包含键名和值的字段';
    render();
    return;
  }

  state.vaultBusy = true;
  render();
  try {
    const result = await transport.submitForm({
      sessionId: state.payload.sessionId,
      targetFile,
      format: state.vaultFormat || undefined,
      autoGitignore: state.vaultAutoGitignore,
      entries,
    });
    clearAllSecretDrafts();
    state.vaultRows = [makeDynamicRow()];
    state.vaultBusy = false;

    if (transport.kind === 'web') {
      // In web bridge mode, /api/submit closes the ephemeral server immediately
      state.submitResult = result;
      state.phase = 'submitted';
      render();
      return;
    }

    state.vaultLastSaved = result;
    showToast(`已安全写入 ${result.savedKeys.length} 个字段到 ${result.targetFile}`);
    await refreshVaultState(targetFile, state.vaultFormat || undefined);
  } catch (err) {
    state.vaultBusy = false;
    state.vaultError = err instanceof Error ? err.message : '保存失败';
    render();
  }
}

async function handleDeleteKeychainKey(key: string): Promise<void> {
  if (!transport || !state.payload || state.vaultBusy) return;
  state.vaultBusy = true;
  state.pendingDeleteKey = null;
  render();
  try {
    const res = await transport.vaultOp({ action: 'delete_keychain', key });
    if (Array.isArray(res.keychainKeys)) {
      state.payload.keychainKeys = res.keychainKeys;
    }
    showToast(`已从钥匙串删除 "${key}"`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '删除失败', true);
  } finally {
    state.vaultBusy = false;
    render();
  }
}

async function handleRemoveProtectedFile(filePath: string): Promise<void> {
  if (!transport || !state.payload || state.vaultBusy) return;
  state.vaultBusy = true;
  render();
  try {
    const res = await transport.vaultOp({ action: 'remove_protected_file', filePath });
    if (Array.isArray(res.protectedFiles)) {
      state.payload.protectedFiles = res.protectedFiles;
    }
    showToast('已从受保护列表移除');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '移除失败', true);
  } finally {
    state.vaultBusy = false;
    render();
  }
}

async function handleAddProtectedFile(): Promise<void> {
  if (!transport || !state.payload || state.vaultBusy) return;
  const filePath = state.vaultNewProtectedFile.trim();
  if (!filePath) return;

  state.vaultBusy = true;
  render();
  try {
    const res = await transport.vaultOp({ action: 'add_protected_file', filePath });
    if (Array.isArray(res.protectedFiles)) {
      state.payload.protectedFiles = res.protectedFiles;
    }
    state.vaultNewProtectedFile = '';
    showToast('已添加到受保护文件列表');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '添加失败', true);
  } finally {
    state.vaultBusy = false;
    render();
  }
}

// --- Renderers ---

function renderHeader(payload: FormViewPayload): HTMLElement {
  const header = el('header', 'bf-header');

  const top = el('div', 'bf-header-top');

  // Brand + title
  const brand = el('div', 'bf-brand-group');
  const logo = el('div', 'bf-logo');
  logo.innerHTML = ICONS.shield;
  brand.appendChild(logo);

  const titleWrap = el('div', 'bf-title-wrap');
  const titleRow = el('div', 'bf-title-row');
  titleRow.appendChild(el('h1', 'bf-title', payload.title || 'BlindFill'));
  titleRow.appendChild(
    el(
      'span',
      'bf-runtime-tag',
      transport?.kind === 'web' ? 'Local Web Bridge' : 'Antigravity MCP App'
    )
  );
  titleWrap.appendChild(titleRow);

  if (payload.description) {
    titleWrap.appendChild(el('p', 'bf-description', payload.description));
  }
  brand.appendChild(titleWrap);
  top.appendChild(brand);

  // Prominent Protection Mode Toggle
  const toggle = el('div', 'bf-mode-toggle');
  toggle.setAttribute('role', 'group');
  toggle.setAttribute('aria-label', '保护模式切换');

  const balancedBtn = el(
    'button',
    `bf-mode-btn${payload.protectionMode === 'balanced' ? ' is-active' : ''}`,
    '🛡️ 平衡模式'
  );
  balancedBtn.type = 'button';
  balancedBtn.disabled = state.modeUpdating;
  balancedBtn.title = '拦截 Agent 直接读取敏感文件，盲填自动保护';
  balancedBtn.addEventListener('click', () => void handleSwitchProtectionMode('balanced'));

  const lightweightBtn = el(
    'button',
    `bf-mode-btn${payload.protectionMode === 'lightweight' ? ' is-active' : ''}`,
    '🪶 轻量模式'
  );
  lightweightBtn.type = 'button';
  lightweightBtn.disabled = state.modeUpdating;
  lightweightBtn.title = '仅盲填时隐藏明文，不拦截常规读取';
  lightweightBtn.addEventListener('click', () => void handleSwitchProtectionMode('lightweight'));

  toggle.appendChild(balancedBtn);
  toggle.appendChild(lightweightBtn);
  top.appendChild(toggle);
  header.appendChild(top);

  // Target file & .gitignore strip for form mode
  if (payload.mode === 'form' && (payload.resolvedTargetFile || payload.targetFile)) {
    const strip = el('div', 'bf-meta-strip');

    const filePill = el('span', 'bf-pill');
    filePill.title = payload.resolvedTargetFile || payload.targetFile || '';
    filePill.appendChild(svgSpan(ICONS.file));
    filePill.appendChild(
      el('span', 'bf-pill-path', payload.resolvedTargetFile || payload.targetFile || '')
    );
    strip.appendChild(filePill);

    if (payload.format) {
      strip.appendChild(el('span', 'bf-pill bf-pill-format', payload.format));
    }

    if (payload.templateFile) {
      strip.appendChild(el('span', 'bf-pill', `模板: ${payload.templateFile}`));
    }

    if (payload.gitIgnored === true) {
      strip.appendChild(el('span', 'bf-pill bf-pill-success', '✓ 已在 .gitignore 中'));
    } else if (state.autoGitignore) {
      strip.appendChild(el('span', 'bf-pill bf-pill-info', '保存时自动加入 .gitignore'));
    } else {
      strip.appendChild(el('span', 'bf-pill bf-pill-warning', '⚠ 未受 .gitignore 保护'));
    }

    header.appendChild(strip);
  }

  // Risk warning banner
  if (payload.riskWarning) {
    const banner = el('div', 'bf-banner bf-banner-danger');
    banner.setAttribute('role', 'alert');
    banner.appendChild(svgSpan(ICONS.alert, 'bf-banner-icon'));
    const textWrap = el('div');
    const strong = el('strong', undefined, '安全风险提示：');
    textWrap.appendChild(strong);
    textWrap.appendChild(document.createTextNode(payload.riskWarning));
    banner.appendChild(textWrap);
    header.appendChild(banner);
  }

  return header;
}

function renderKeychainReusePanel(
  keychainKeys: string[],
  selectedKey: string,
  onSelect: (key: string) => void
): HTMLElement {
  const panel = el('div', 'bf-kc-panel');
  const select = el('select', 'bf-select is-mono');
  select.setAttribute('aria-label', '选择钥匙串中的密钥');
  for (const k of keychainKeys) {
    const opt = document.createElement('option');
    opt.value = k;
    opt.textContent = k;
    if (k === selectedKey) opt.selected = true;
    select.appendChild(opt);
  }
  select.addEventListener('change', () => onSelect(select.value));
  panel.appendChild(select);
  panel.appendChild(
    el(
      'p',
      'bf-kc-panel-note',
      '已启用钥匙串直通：服务端将直接从 macOS 钥匙串读取该密钥并写入目标文件，明文不经过浏览器或 AI 模型。'
    )
  );
  return panel;
}

function renderFormFieldCard(
  field: FormViewField,
  index: number,
  keychainKeys: string[]
): HTMLElement {
  const id = fieldDraftId(field, index);
  const draft = state.fieldDrafts[id];
  const fieldType = resolveFieldType(field);
  const inputDomId = `bf-field-${index}`;

  const card = el('div', `bf-field-card${draft.error ? ' has-error' : ''}`);

  // Header row
  const head = el('div', 'bf-field-header');
  const labelGroup = el('div', 'bf-field-label-group');

  const label = el('label', 'bf-field-label', field.label || field.key);
  label.htmlFor = inputDomId;
  if (field.required && !field.existsInTarget) {
    label.appendChild(el('span', 'bf-required-mark', '*'));
  }
  labelGroup.appendChild(label);

  const keyDisplay =
    field.targetPath && field.targetPath !== field.key
      ? `${field.key} → ${field.targetPath}`
      : field.key;
  if (field.label && field.label !== keyDisplay) {
    labelGroup.appendChild(el('span', 'bf-key-chip', keyDisplay));
  } else if (field.targetPath && field.targetPath !== field.key) {
    labelGroup.appendChild(el('span', 'bf-key-chip', field.targetPath));
  }
  head.appendChild(labelGroup);

  const badges = el('div', 'bf-field-badges');
  if (field.existsInTarget) {
    badges.appendChild(el('span', 'bf-pill bf-pill-success', '已配置（留空保留原值）'));
  }

  if (keychainKeys.length > 0 && fieldType !== 'boolean') {
    const kcBtn = el(
      'button',
      `bf-kc-toggle${draft.useKeychain ? ' is-active' : field.keychainMatch ? ' is-match' : ''}`
    );
    kcBtn.type = 'button';
    if (draft.useKeychain) {
      kcBtn.textContent = '🔗 使用钥匙串（点击改手动输入）';
    } else if (field.keychainMatch) {
      kcBtn.textContent = `🔗 从钥匙串复用（匹配: ${field.keychainMatch}）`;
    } else {
      kcBtn.textContent = '🔗 从钥匙串复用';
    }
    kcBtn.addEventListener('click', () => {
      draft.useKeychain = !draft.useKeychain;
      if (draft.useKeychain) {
        draft.value = '';
        draft.revealed = false;
        draft.saveToKeychain = false;
        if (!draft.selectedKeychainKey) {
          draft.selectedKeychainKey = field.keychainMatch || keychainKeys[0] || '';
        }
      }
      draft.error = null;
      render();
    });
    badges.appendChild(kcBtn);
  }

  head.appendChild(badges);
  card.appendChild(head);

  if (field.description) {
    card.appendChild(el('p', 'bf-field-desc', field.description));
  }

  // Input control or Keychain reuse panel
  if (draft.useKeychain && keychainKeys.length > 0 && fieldType !== 'boolean') {
    card.appendChild(
      renderKeychainReusePanel(keychainKeys, draft.selectedKeychainKey, (chosen) => {
        draft.selectedKeychainKey = chosen;
        draft.error = null;
      })
    );
  } else if (fieldType === 'boolean') {
    const boolRow = el('div', 'bf-bool-row');
    const switchLabel = el('label', 'bf-switch-label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.id = inputDomId;
    checkbox.className = 'bf-checkbox';
    checkbox.checked = draft.boolValue;
    checkbox.addEventListener('change', () => {
      draft.boolValue = checkbox.checked;
      draft.boolTouched = true;
      draft.error = null;
      render();
    });
    switchLabel.appendChild(checkbox);
    const statusText =
      field.existsInTarget && !draft.boolTouched
        ? '保留现有布尔值（勾选/切换以覆盖）'
        : draft.boolValue
          ? '开启 (true)'
          : '关闭 (false)';
    switchLabel.appendChild(document.createTextNode(statusText));
    boolRow.appendChild(switchLabel);
    card.appendChild(boolRow);
  } else if (fieldType === 'select') {
    const select = el('select', 'bf-select');
    select.id = inputDomId;
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = field.existsInTarget
      ? '— 留空保留原值 —'
      : field.placeholder || '— 请选择 —';
    select.appendChild(emptyOpt);

    for (const optionVal of field.options ?? []) {
      const opt = document.createElement('option');
      opt.value = optionVal;
      opt.textContent = optionVal;
      if (draft.value === optionVal) opt.selected = true;
      select.appendChild(opt);
    }
    select.addEventListener('change', () => {
      draft.value = select.value;
      draft.error = null;
    });
    card.appendChild(select);
  } else if (fieldType === 'textarea') {
    const ta = el('textarea', 'bf-textarea is-mono');
    ta.id = inputDomId;
    ta.value = draft.value;
    ta.spellcheck = false;
    ta.placeholder = field.existsInTarget
      ? '已配置，留空将保留原值…'
      : field.placeholder || '支持多行内容（如证书、私钥或 JSON）';
    ta.addEventListener('input', () => {
      draft.value = ta.value;
      if (draft.error) {
        draft.error = null;
        card.classList.remove('has-error');
        card.querySelector('.bf-field-error')?.remove();
      }
    });
    card.appendChild(ta);
  } else {
    const inputWrap = el('div', 'bf-input-wrap');
    const input = el(
      'input',
      `bf-input${fieldType === 'secret' ? ' is-mono has-icon-right' : fieldType === 'url' ? ' is-mono' : ''}`
    );
    input.id = inputDomId;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = draft.value;

    if (fieldType === 'secret') {
      input.type = draft.revealed ? 'text' : 'password';
    } else if (fieldType === 'email') {
      input.type = 'email';
    } else if (fieldType === 'url') {
      input.type = 'url';
    } else {
      input.type = 'text';
    }

    input.placeholder = field.existsInTarget
      ? '已配置，留空将保留原值'
      : field.placeholder || (fieldType === 'secret' ? '输入密钥（本地盲填，AI 不可见）' : '');

    input.addEventListener('input', () => {
      draft.value = input.value;
      if (draft.error) {
        draft.error = null;
        card.classList.remove('has-error');
        card.querySelector('.bf-field-error')?.remove();
      }
    });
    inputWrap.appendChild(input);

    if (fieldType === 'secret') {
      const eyeBtn = el('button', 'bf-eye-btn');
      eyeBtn.type = 'button';
      eyeBtn.setAttribute('aria-label', draft.revealed ? '隐藏明文' : '显示明文');
      eyeBtn.title = draft.revealed ? '隐藏明文' : '显示明文';
      eyeBtn.innerHTML = draft.revealed ? ICONS.eyeOff : ICONS.eye;
      eyeBtn.addEventListener('click', () => {
        draft.revealed = !draft.revealed;
        input.type = draft.revealed ? 'text' : 'password';
        eyeBtn.innerHTML = draft.revealed ? ICONS.eyeOff : ICONS.eye;
        eyeBtn.setAttribute('aria-label', draft.revealed ? '隐藏明文' : '显示明文');
        eyeBtn.title = draft.revealed ? '隐藏明文' : '显示明文';
      });
      inputWrap.appendChild(eyeBtn);
    }
    card.appendChild(inputWrap);
  }

  // Subtle saveToKeychain row (when manually entering non-boolean fields)
  if (!draft.useKeychain && fieldType !== 'boolean' && fieldType !== 'select') {
    const footer = el('div', 'bf-field-footer');
    const saveKcLabel = el('label', 'bf-save-kc-label');
    const kcCheck = document.createElement('input');
    kcCheck.type = 'checkbox';
    kcCheck.className = 'bf-checkbox';
    kcCheck.checked = draft.saveToKeychain;
    kcCheck.addEventListener('change', () => {
      draft.saveToKeychain = kcCheck.checked;
      render();
    });
    saveKcLabel.appendChild(kcCheck);
    saveKcLabel.appendChild(document.createTextNode('存入钥匙串复用'));
    footer.appendChild(saveKcLabel);

    if (draft.saveToKeychain) {
      const aliasInput = el('input', 'bf-input bf-kc-name-input');
      aliasInput.type = 'text';
      aliasInput.placeholder = field.key;
      aliasInput.title = 'macOS 钥匙串键名';
      aliasInput.value = draft.keychainName;
      aliasInput.addEventListener('input', () => {
        draft.keychainName = aliasInput.value;
      });
      footer.appendChild(aliasInput);
    }

    card.appendChild(footer);
  }

  if (draft.error) {
    card.appendChild(el('p', 'bf-field-error', draft.error));
  }

  return card;
}

function renderDynamicRow(
  row: DynamicRow,
  keychainKeys: string[],
  onRemove: () => void,
  canRemove: boolean
): HTMLElement {
  const wrap = el('div', 'bf-extra-row');
  const grid = el('div', 'bf-extra-grid');

  const keyInput = el('input', 'bf-input is-mono');
  keyInput.type = 'text';
  keyInput.placeholder = '键名（如 API_KEY 或 db.password）';
  keyInput.value = row.key;
  keyInput.spellcheck = false;
  keyInput.autocomplete = 'off';
  keyInput.addEventListener('input', () => {
    row.key = keyInput.value;
  });
  grid.appendChild(keyInput);

  if (row.useKeychain && keychainKeys.length > 0) {
    const select = el('select', 'bf-select is-mono');
    for (const k of keychainKeys) {
      const opt = document.createElement('option');
      opt.value = k;
      opt.textContent = `🔗 ${k}`;
      if (k === row.selectedKeychainKey) opt.selected = true;
      select.appendChild(opt);
    }
    select.addEventListener('change', () => {
      row.selectedKeychainKey = select.value;
    });
    grid.appendChild(select);
  } else {
    const valWrap = el('div', 'bf-input-wrap');
    const valInput = el(
      'input',
      `bf-input is-mono${row.isSecret ? ' has-icon-right' : ''}`
    );
    valInput.type = row.isSecret && !row.revealed ? 'password' : 'text';
    valInput.placeholder = row.isSecret ? '输入敏感值' : '输入明文配置值';
    valInput.value = row.value;
    valInput.spellcheck = false;
    valInput.autocomplete = 'off';
    valInput.addEventListener('input', () => {
      row.value = valInput.value;
    });
    valWrap.appendChild(valInput);

    if (row.isSecret) {
      const eyeBtn = el('button', 'bf-eye-btn');
      eyeBtn.type = 'button';
      eyeBtn.innerHTML = row.revealed ? ICONS.eyeOff : ICONS.eye;
      eyeBtn.setAttribute('aria-label', row.revealed ? '隐藏' : '显示');
      eyeBtn.addEventListener('click', () => {
        row.revealed = !row.revealed;
        valInput.type = row.revealed ? 'text' : 'password';
        eyeBtn.innerHTML = row.revealed ? ICONS.eyeOff : ICONS.eye;
      });
      valWrap.appendChild(eyeBtn);
    }
    grid.appendChild(valWrap);
  }

  const removeBtn = el('button', 'bf-btn bf-btn-icon');
  removeBtn.type = 'button';
  removeBtn.title = '移除此行';
  removeBtn.setAttribute('aria-label', '移除此行');
  removeBtn.disabled = !canRemove;
  removeBtn.innerHTML = ICONS.trash;
  removeBtn.addEventListener('click', onRemove);
  grid.appendChild(removeBtn);

  wrap.appendChild(grid);

  // Row options bar
  const footer = el('div', 'bf-field-footer');
  const leftOpts = el('div', 'bf-field-badges');

  if (!row.useKeychain) {
    const typeToggle = el('label', 'bf-save-kc-label');
    const secretCb = document.createElement('input');
    secretCb.type = 'checkbox';
    secretCb.className = 'bf-checkbox';
    secretCb.checked = row.isSecret;
    secretCb.addEventListener('change', () => {
      row.isSecret = secretCb.checked;
      render();
    });
    typeToggle.appendChild(secretCb);
    typeToggle.appendChild(document.createTextNode('掩码输入'));
    leftOpts.appendChild(typeToggle);

    const saveKc = el('label', 'bf-save-kc-label');
    const saveCb = document.createElement('input');
    saveCb.type = 'checkbox';
    saveCb.className = 'bf-checkbox';
    saveCb.checked = row.saveToKeychain;
    saveCb.addEventListener('change', () => {
      row.saveToKeychain = saveCb.checked;
      render();
    });
    saveKc.appendChild(saveCb);
    saveKc.appendChild(document.createTextNode('存入钥匙串复用'));
    leftOpts.appendChild(saveKc);
  }

  footer.appendChild(leftOpts);

  if (keychainKeys.length > 0) {
    const kcBtn = el('button', `bf-kc-toggle${row.useKeychain ? ' is-active' : ''}`);
    kcBtn.type = 'button';
    kcBtn.textContent = row.useKeychain ? '🔗 使用钥匙串（改手动）' : '🔗 从钥匙串复用';
    kcBtn.addEventListener('click', () => {
      row.useKeychain = !row.useKeychain;
      if (row.useKeychain) {
        row.value = '';
        row.saveToKeychain = false;
        row.selectedKeychainKey = row.selectedKeychainKey || keychainKeys[0] || '';
      }
      render();
    });
    footer.appendChild(kcBtn);
  }

  wrap.appendChild(footer);
  return wrap;
}

function renderFormMode(payload: FormViewPayload): HTMLElement {
  const form = el('form', 'bf-main');
  form.noValidate = true;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void handleFormSubmit();
  });

  if (state.formError) {
    const errBanner = el('div', 'bf-banner bf-banner-danger');
    errBanner.setAttribute('role', 'alert');
    errBanner.appendChild(svgSpan(ICONS.alert, 'bf-banner-icon'));
    errBanner.appendChild(el('span', undefined, state.formError));
    form.appendChild(errBanner);
  }

  // Primary requested fields
  const fieldsContainer = el('div', 'bf-fields');
  payload.fields.forEach((field, idx) => {
    fieldsContainer.appendChild(renderFormFieldCard(field, idx, payload.keychainKeys));
  });
  form.appendChild(fieldsContainer);

  // Ad-hoc extra key-value section
  const extraSection = el('div', 'bf-fields');
  const extraHead = el('div', 'bf-section-head');
  extraHead.appendChild(
    el(
      'h2',
      'bf-section-title',
      state.extraRows.length > 0 ? `额外自定义字段 (${state.extraRows.length})` : '额外自定义字段（可选）'
    )
  );
  const addExtraBtn = el('button', 'bf-btn bf-btn-sm');
  addExtraBtn.type = 'button';
  addExtraBtn.appendChild(svgSpan(ICONS.plus));
  addExtraBtn.appendChild(document.createTextNode('添加额外字段'));
  addExtraBtn.addEventListener('click', () => {
    state.extraRows.push(makeDynamicRow());
    render();
  });
  extraHead.appendChild(addExtraBtn);
  extraSection.appendChild(extraHead);

  state.extraRows.forEach((row) => {
    extraSection.appendChild(
      renderDynamicRow(
        row,
        payload.keychainKeys,
        () => {
          state.extraRows = state.extraRows.filter((r) => r.id !== row.id);
          render();
        },
        true
      )
    );
  });
  form.appendChild(extraSection);

  // Auto-gitignore opt-in toggle when not already ignored
  if (payload.gitIgnored !== true) {
    const gitLabel = el('label', 'bf-save-kc-label');
    const gitCb = document.createElement('input');
    gitCb.type = 'checkbox';
    gitCb.className = 'bf-checkbox';
    gitCb.checked = state.autoGitignore;
    gitCb.addEventListener('change', () => {
      state.autoGitignore = gitCb.checked;
      render();
    });
    gitLabel.appendChild(gitCb);
    gitLabel.appendChild(document.createTextNode('自动将目标文件添加到项目 .gitignore'));
    form.appendChild(gitLabel);
  }

  // Actions bar
  const actions = el('div', 'bf-actions-bar');
  const note = el('div', 'bf-security-note');
  note.appendChild(svgSpan(ICONS.lock));
  note.appendChild(document.createTextNode('零明文写入本地磁盘，不会发送给 AI 模型'));
  actions.appendChild(note);

  const right = el('div', 'bf-actions-right');
  const cancelBtn = el('button', 'bf-btn', '取消');
  cancelBtn.type = 'button';
  cancelBtn.disabled = state.submitting;
  cancelBtn.addEventListener('click', () => void handleFormCancel());
  right.appendChild(cancelBtn);

  const submitBtn = el('button', 'bf-btn bf-btn-primary');
  submitBtn.type = 'submit';
  submitBtn.disabled = state.submitting;
  submitBtn.appendChild(svgSpan(ICONS.lock));
  submitBtn.appendChild(document.createTextNode(state.submitting ? '正在安全保存…' : '安全保存'));
  right.appendChild(submitBtn);

  actions.appendChild(right);
  form.appendChild(actions);

  return form;
}

function renderSummaryCard(result: ApplySubmissionResult): HTMLElement {
  const rows = el('div', 'bf-summary-rows');

  const addRow = (labelText: string, contentNode: HTMLElement | string) => {
    const row = el('div', 'bf-summary-row');
    row.appendChild(el('span', 'bf-summary-label', labelText));
    if (typeof contentNode === 'string') {
      row.appendChild(el('span', 'bf-pill-path', contentNode));
    } else {
      row.appendChild(contentNode);
    }
    rows.appendChild(row);
  };

  addRow('目标文件', result.resolvedTargetFile || result.targetFile);

  const savedChips = el('div', 'bf-key-chips');
  if (result.savedKeys.length > 0) {
    for (const k of result.savedKeys) {
      savedChips.appendChild(el('span', 'bf-key-chip', k));
    }
  } else {
    savedChips.appendChild(el('span', 'bf-field-desc', '（无新增或覆盖）'));
  }
  addRow('已写入字段', savedChips);

  if (result.skippedKeys.length > 0) {
    const keptChips = el('div', 'bf-key-chips');
    for (const k of result.skippedKeys) {
      keptChips.appendChild(el('span', 'bf-key-chip', k));
    }
    addRow('保留原值字段', keptChips);
  }

  if (result.keychainSavedKeys && result.keychainSavedKeys.length > 0) {
    const kcChips = el('div', 'bf-key-chips');
    for (const k of result.keychainSavedKeys) {
      kcChips.appendChild(el('span', 'bf-key-chip', `🔑 ${k}`));
    }
    addRow('已存入钥匙串', kcChips);
  }

  addRow(
    '.gitignore 状态',
    el(
      'span',
      `bf-pill ${result.gitIgnored ? 'bf-pill-success' : 'bf-pill-warning'}`,
      result.gitIgnored ? '✓ 已受 .gitignore 保护' : '未自动加入 .gitignore'
    )
  );

  return rows;
}

function renderSubmittedScreen(result: ApplySubmissionResult): HTMLElement {
  const main = el('main', 'bf-main');
  const card = el('div', 'bf-result-card');

  const header = el('div', 'bf-result-header');
  const badge = el('div', 'bf-result-badge is-success');
  badge.innerHTML = ICONS.check;
  header.appendChild(badge);

  const titles = el('div');
  const mainTitle =
    transport?.kind === 'web'
      ? '✅ 已安全落盘，临时端口已关闭，可关闭此页面'
      : '✅ 已安全盲填保存';
  titles.appendChild(el('h2', 'bf-result-title', mainTitle));

  const subText =
    transport?.kind === 'web'
      ? '明文仅写入本地目标文件（0600 权限），未经过 AI 模型或外部网络。'
      : state.chatNotified
        ? '已向对话发送脱敏确认消息（不含任何明文），Agent 将继续执行。'
        : '明文已安全写入本地文件并从界面内存清除。';
  titles.appendChild(el('p', 'bf-result-sub', subText));
  header.appendChild(titles);
  card.appendChild(header);

  card.appendChild(renderSummaryCard(result));

  if (transport?.kind === 'mcp-app' && state.payload) {
    const actions = el('div', 'bf-actions-right');
    const editAgain = el('button', 'bf-btn bf-btn-sm', '继续修改字段');
    editAgain.type = 'button';
    editAgain.addEventListener('click', () => {
      if (!state.payload) return;
      // Mark saved keys as existing so re-editing preserves them if left blank
      const savedSet = new Set(result.savedKeys);
      state.payload.fields = state.payload.fields.map((f) => ({
        ...f,
        existsInTarget: f.existsInTarget || savedSet.has(f.targetPath || f.key) || savedSet.has(f.key),
      }));
      if (result.gitIgnored) {
        state.payload.gitIgnored = true;
      }
      hydratePayload(state.payload);
    });
    actions.appendChild(editAgain);
    card.appendChild(actions);
  }

  main.appendChild(card);
  return main;
}

function renderCancelledScreen(): HTMLElement {
  const main = el('main', 'bf-main');
  const card = el('div', 'bf-result-card');

  const header = el('div', 'bf-result-header');
  const badge = el('div', 'bf-result-badge is-muted');
  badge.innerHTML = ICONS.shield;
  header.appendChild(badge);

  const titles = el('div');
  titles.appendChild(
    el(
      'h2',
      'bf-result-title',
      transport?.kind === 'web'
        ? '已取消盲填，临时端口已关闭，可关闭此页面'
        : '已取消本次盲填'
    )
  );
  titles.appendChild(
    el('p', 'bf-result-sub', '未对目标文件执行任何写入操作，所有临时输入已清空。')
  );
  header.appendChild(titles);
  card.appendChild(header);

  if (transport?.kind === 'mcp-app' && state.payload) {
    const actions = el('div', 'bf-actions-right');
    const reopen = el('button', 'bf-btn bf-btn-sm', '重新填写');
    reopen.type = 'button';
    reopen.addEventListener('click', () => {
      state.phase = 'ready';
      render();
    });
    actions.appendChild(reopen);
    card.appendChild(actions);
  }

  main.appendChild(card);
  return main;
}

// --- Vault Mode Renderer ---

function renderVaultMode(payload: FormViewPayload): DocumentFragment {
  const frag = document.createDocumentFragment();

  const tabs = el('nav', 'bf-tabs');
  tabs.setAttribute('role', 'tablist');

  const tabDefs: Array<{ id: VaultTab; label: string; count?: number }> = [
    { id: 'quick-fill', label: '快速盲填' },
    { id: 'keychain', label: '钥匙串复用', count: payload.keychainKeys.length },
    { id: 'protection', label: '受保护文件与模式', count: payload.protectedFiles.length },
  ];

  for (const t of tabDefs) {
    const btn = el('button', `bf-tab-btn${state.vaultTab === t.id ? ' is-active' : ''}`);
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(state.vaultTab === t.id));
    btn.appendChild(document.createTextNode(t.label));
    if (t.count !== undefined) {
      btn.appendChild(el('span', 'bf-tab-count', String(t.count)));
    }
    btn.addEventListener('click', () => {
      state.vaultTab = t.id;
      state.vaultError = null;
      render();
    });
    tabs.appendChild(btn);
  }
  frag.appendChild(tabs);

  const main = el('main', 'bf-main');

  if (state.vaultTab === 'quick-fill') {
    main.appendChild(renderVaultQuickFillTab(payload));
  } else if (state.vaultTab === 'keychain') {
    main.appendChild(renderVaultKeychainTab(payload));
  } else {
    main.appendChild(renderVaultProtectionTab(payload));
  }

  frag.appendChild(main);
  return frag;
}

function renderVaultQuickFillTab(payload: FormViewPayload): HTMLElement {
  const container = el('form', 'bf-fields');
  container.noValidate = true;
  container.addEventListener('submit', (e) => {
    e.preventDefault();
    void handleVaultQuickSubmit();
  });

  if (state.vaultError) {
    const err = el('div', 'bf-banner bf-banner-danger');
    err.appendChild(svgSpan(ICONS.alert, 'bf-banner-icon'));
    err.appendChild(el('span', undefined, state.vaultError));
    container.appendChild(err);
  }

  if (state.vaultLastSaved) {
    const ok = el('div', 'bf-banner bf-banner-success');
    ok.appendChild(svgSpan(ICONS.check, 'bf-banner-icon'));
    const msg = `已安全写入 ${state.vaultLastSaved.savedKeys.join(', ')} 到 ${state.vaultLastSaved.resolvedTargetFile}（明文已隐藏）`;
    ok.appendChild(el('span', undefined, msg));
    container.appendChild(ok);
  }

  // Target file & format picker
  const topGrid = el('div', 'bf-vault-grid');

  const pathGroup = el('div', 'bf-input-group');
  const pathLabel = el('label', undefined, '目标文件路径');
  pathLabel.htmlFor = 'bf-vault-target';
  const pathInput = el('input', 'bf-input is-mono');
  pathInput.id = 'bf-vault-target';
  pathInput.type = 'text';
  pathInput.placeholder = '.env 或 config.secrets.json';
  pathInput.value = state.vaultTargetFile;
  pathInput.spellcheck = false;
  pathGroup.appendChild(pathLabel);
  pathGroup.appendChild(pathInput);
  topGrid.appendChild(pathGroup);

  const fmtGroup = el('div', 'bf-input-group');
  const fmtLabel = el('label', undefined, '文件格式');
  fmtLabel.htmlFor = 'bf-vault-format';
  const fmtSelect = el('select', 'bf-select');
  fmtSelect.id = 'bf-vault-format';
  const fmtOptions: Array<[TargetFormat | '', string]> = [
    ['', '自动识别'],
    ['dotenv', '.env (dotenv)'],
    ['json', 'JSON'],
    ['yaml', 'YAML'],
  ];
  for (const [val, text] of fmtOptions) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = text;
    if (state.vaultFormat === val) opt.selected = true;
    fmtSelect.appendChild(opt);
  }
  fmtSelect.addEventListener('change', () => {
    state.vaultFormat = fmtSelect.value as TargetFormat | '';
  });
  fmtGroup.appendChild(fmtLabel);
  fmtGroup.appendChild(fmtSelect);
  topGrid.appendChild(fmtGroup);

  const inspectBtn = el('button', 'bf-btn');
  inspectBtn.type = 'button';
  inspectBtn.disabled = state.vaultInspecting || !state.vaultTargetFile.trim();
  inspectBtn.appendChild(svgSpan(ICONS.refresh));
  inspectBtn.appendChild(document.createTextNode(state.vaultInspecting ? '检查中…' : '检查现有键'));
  inspectBtn.addEventListener('click', () => {
    void refreshVaultState(
      state.vaultTargetFile.trim(),
      state.vaultFormat ? state.vaultFormat : undefined
    );
  });
  pathInput.addEventListener('input', () => {
    state.vaultTargetFile = pathInput.value;
    inspectBtn.disabled = state.vaultInspecting || !pathInput.value.trim();
  });
  topGrid.appendChild(inspectBtn);
  container.appendChild(topGrid);

  // Inspected existing keys box (zero plaintext)
  if (state.vaultInspection) {
    const box = el('div', 'bf-inspected-box');
    const summaryText = state.vaultInspection.exists
      ? `已存在 ${state.vaultInspection.allKeys.length} 个键（${state.vaultInspection.format} · 仅展示键名，点击键名可快速添加到下方以覆盖更新）：`
      : `文件尚不存在，保存时将自动以 0600 权限创建：${state.vaultInspection.resolvedTargetFile}`;
    box.appendChild(el('span', undefined, summaryText));

    if (state.vaultInspection.allKeys.length > 0) {
      const chips = el('div', 'bf-key-chips');
      for (const k of state.vaultInspection.allKeys) {
        const chipBtn = el('button', 'bf-inspected-key-btn', k);
        chipBtn.type = 'button';
        chipBtn.title = `点击填入键名 ${k}`;
        chipBtn.addEventListener('click', () => {
          const emptyRow = state.vaultRows.find((r) => !r.key.trim());
          if (emptyRow) {
            emptyRow.key = k;
          } else {
            state.vaultRows.push(makeDynamicRow(k));
          }
          render();
        });
        chips.appendChild(chipBtn);
      }
      box.appendChild(chips);
    }
    container.appendChild(box);
  }

  // Dynamic key-value rows
  const rowsHead = el('div', 'bf-section-head');
  rowsHead.appendChild(el('h2', 'bf-section-title', '要写入的字段'));
  const addRowBtn = el('button', 'bf-btn bf-btn-sm');
  addRowBtn.type = 'button';
  addRowBtn.appendChild(svgSpan(ICONS.plus));
  addRowBtn.appendChild(document.createTextNode('添加字段'));
  addRowBtn.addEventListener('click', () => {
    state.vaultRows.push(makeDynamicRow());
    render();
  });
  rowsHead.appendChild(addRowBtn);
  container.appendChild(rowsHead);

  state.vaultRows.forEach((row) => {
    container.appendChild(
      renderDynamicRow(
        row,
        payload.keychainKeys,
        () => {
          if (state.vaultRows.length <= 1) return;
          state.vaultRows = state.vaultRows.filter((r) => r.id !== row.id);
          render();
        },
        state.vaultRows.length > 1
      )
    );
  });

  // Auto-gitignore checkbox
  const gitLabel = el('label', 'bf-save-kc-label');
  const gitCb = document.createElement('input');
  gitCb.type = 'checkbox';
  gitCb.className = 'bf-checkbox';
  gitCb.checked = state.vaultAutoGitignore;
  gitCb.addEventListener('change', () => {
    state.vaultAutoGitignore = gitCb.checked;
  });
  gitLabel.appendChild(gitCb);
  gitLabel.appendChild(document.createTextNode('自动添加到项目 .gitignore（推荐）'));
  container.appendChild(gitLabel);

  // Submit bar
  const bar = el('div', 'bf-actions-bar');
  const note = el('div', 'bf-security-note');
  note.appendChild(svgSpan(ICONS.lock));
  note.appendChild(document.createTextNode('明文仅直接写入目标文件，不经由对话上下文'));
  bar.appendChild(note);

  const right = el('div', 'bf-actions-right');
  const submitBtn = el('button', 'bf-btn bf-btn-primary');
  submitBtn.type = 'submit';
  submitBtn.disabled = state.vaultBusy;
  submitBtn.appendChild(svgSpan(ICONS.lock));
  submitBtn.appendChild(document.createTextNode(state.vaultBusy ? '正在保存…' : '安全保存'));
  right.appendChild(submitBtn);
  bar.appendChild(right);
  container.appendChild(bar);

  return container;
}

function renderVaultKeychainTab(payload: FormViewPayload): HTMLElement {
  const wrap = el('div', 'bf-fields');

  const head = el('div', 'bf-section-head');
  head.appendChild(
    el(
      'h2',
      'bf-section-title',
      `macOS 钥匙串复用键（共 ${payload.keychainKeys.length} 项 · 仅显示键名，不读取明文）`
    )
  );
  const refreshBtn = el('button', 'bf-btn bf-btn-sm');
  refreshBtn.type = 'button';
  refreshBtn.disabled = state.vaultInspecting;
  refreshBtn.appendChild(svgSpan(ICONS.refresh));
  refreshBtn.appendChild(document.createTextNode('刷新'));
  refreshBtn.addEventListener('click', () => void refreshVaultState());
  head.appendChild(refreshBtn);
  wrap.appendChild(head);

  if (payload.keychainKeys.length === 0) {
    wrap.appendChild(
      el(
        'div',
        'bf-empty',
        '钥匙串中暂无 BlindFill 复用键。在盲填表单中勾选「存入钥匙串复用」后，可跨项目一键直通复用，明文无需再次输入。'
      )
    );
    return wrap;
  }

  const list = el('div', 'bf-list');
  for (const key of payload.keychainKeys) {
    const item = el('div', 'bf-list-item');
    const itemMain = el('div', 'bf-list-item-main');
    itemMain.appendChild(svgSpan(ICONS.key));
    itemMain.appendChild(el('span', 'bf-list-item-text', key));
    item.appendChild(itemMain);

    if (state.pendingDeleteKey === key) {
      const confirmGroup = el('div', 'bf-field-badges');
      const yesBtn = el('button', 'bf-btn bf-btn-sm bf-btn-danger', '确认删除');
      yesBtn.type = 'button';
      yesBtn.disabled = state.vaultBusy;
      yesBtn.addEventListener('click', () => void handleDeleteKeychainKey(key));

      const noBtn = el('button', 'bf-btn bf-btn-sm', '取消');
      noBtn.type = 'button';
      noBtn.addEventListener('click', () => {
        state.pendingDeleteKey = null;
        render();
      });

      confirmGroup.appendChild(yesBtn);
      confirmGroup.appendChild(noBtn);
      item.appendChild(confirmGroup);
    } else {
      const delBtn = el('button', 'bf-btn bf-btn-sm', '删除');
      delBtn.type = 'button';
      delBtn.disabled = state.vaultBusy;
      delBtn.addEventListener('click', () => {
        state.pendingDeleteKey = key;
        render();
      });
      item.appendChild(delBtn);
    }

    list.appendChild(item);
  }
  wrap.appendChild(list);
  return wrap;
}

function renderVaultProtectionTab(payload: FormViewPayload): HTMLElement {
  const wrap = el('div', 'bf-fields');

  // Mode explanation cards
  wrap.appendChild(el('h2', 'bf-section-title', '保护模式'));
  const modeGrid = el('div', 'bf-mode-explain-grid');

  const balCard = el(
    'button',
    `bf-mode-card${payload.protectionMode === 'balanced' ? ' is-active' : ''}`
  );
  balCard.type = 'button';
  balCard.disabled = state.modeUpdating;
  balCard.appendChild(el('div', 'bf-mode-card-title', '🛡️ 平衡模式（推荐）'));
  balCard.appendChild(
    el(
      'div',
      'bf-mode-card-desc',
      '盲填保护明文的同时，通过 Guard Hook 拦截 Agent 读取受保护文件或执行 cat .env / printenv 等命令，允许正常读取 .env.example / .env.template。'
    )
  );
  balCard.addEventListener('click', () => void handleSwitchProtectionMode('balanced'));
  modeGrid.appendChild(balCard);

  const lightCard = el(
    'button',
    `bf-mode-card${payload.protectionMode === 'lightweight' ? ' is-active' : ''}`
  );
  lightCard.type = 'button';
  lightCard.disabled = state.modeUpdating;
  lightCard.appendChild(el('div', 'bf-mode-card-title', '🪶 轻量模式'));
  lightCard.appendChild(
    el(
      'div',
      'bf-mode-card-desc',
      '仅在盲填填写与写入阶段隐藏明文，不拦截 Agent 的文件读取与终端命令，适合临时排障或自由调试。'
    )
  );
  lightCard.addEventListener('click', () => void handleSwitchProtectionMode('lightweight'));
  modeGrid.appendChild(lightCard);
  wrap.appendChild(modeGrid);

  // Add protected file form
  const addSectionHead = el('div', 'bf-section-head');
  addSectionHead.appendChild(
    el('h2', 'bf-section-title', `已登记的受保护文件 (${payload.protectedFiles.length})`)
  );
  wrap.appendChild(addSectionHead);

  const addRow = el('form', 'bf-add-file-row');
  addRow.noValidate = true;
  addRow.addEventListener('submit', (e) => {
    e.preventDefault();
    void handleAddProtectedFile();
  });
  const addInput = el('input', 'bf-input is-mono');
  addInput.type = 'text';
  addInput.placeholder = '输入需要保护的文件路径（如 /path/to/.env.prod）';
  addInput.value = state.vaultNewProtectedFile;
  addInput.spellcheck = false;
  addInput.addEventListener('input', () => {
    state.vaultNewProtectedFile = addInput.value;
  });
  const addBtn = el('button', 'bf-btn bf-btn-primary bf-btn-sm', '添加保护');
  addBtn.type = 'submit';
  addBtn.disabled = state.vaultBusy;
  addRow.appendChild(addInput);
  addRow.appendChild(addBtn);
  wrap.appendChild(addRow);

  if (payload.protectedFiles.length === 0) {
    wrap.appendChild(
      el(
        'div',
        'bf-empty',
        '尚未登记自定义受保护文件。每次通过 BlindFill 盲填写入的文件都会自动加入此处；此外默认模式规则始终保护 .env、.env.*、*.secrets.json、*.secrets.yaml（自动放行 *.example / *.template）。'
      )
    );
  } else {
    const list = el('div', 'bf-list');
    for (const filePath of payload.protectedFiles) {
      const item = el('div', 'bf-list-item');
      const itemMain = el('div', 'bf-list-item-main');
      itemMain.appendChild(svgSpan(ICONS.file));
      const pathSpan = el('span', 'bf-list-item-text', filePath);
      pathSpan.title = filePath;
      itemMain.appendChild(pathSpan);
      item.appendChild(itemMain);

      const rmBtn = el('button', 'bf-btn bf-btn-sm', '移除');
      rmBtn.type = 'button';
      rmBtn.disabled = state.vaultBusy;
      rmBtn.addEventListener('click', () => void handleRemoveProtectedFile(filePath));
      item.appendChild(rmBtn);
      list.appendChild(item);
    }
    wrap.appendChild(list);
  }

  return wrap;
}

// --- Root Render ---

function render(): void {
  const root = document.getElementById('app');
  if (!root) return;
  root.replaceChildren();

  if (state.phase === 'loading') {
    const box = el('div', 'bf-loading');
    box.appendChild(el('div', 'bf-spinner'));
    const msg = state.loadingTarget
      ? `正在准备 ${state.loadingTitle} (${state.loadingTarget})…`
      : '正在等待 BlindFill 主机传入安全表单…';
    box.appendChild(el('p', 'bf-loading-text', msg));
    root.appendChild(box);
    return;
  }

  if (state.phase === 'error') {
    const main = el('main', 'bf-main');
    const banner = el('div', 'bf-banner bf-banner-danger');
    banner.appendChild(svgSpan(ICONS.alert, 'bf-banner-icon'));
    banner.appendChild(el('span', undefined, state.errorMessage || '初始化失败'));
    main.appendChild(banner);
    root.appendChild(main);
    return;
  }

  if (!state.payload) return;

  root.appendChild(renderHeader(state.payload));

  if (state.phase === 'submitted' && state.submitResult) {
    root.appendChild(renderSubmittedScreen(state.submitResult));
    return;
  }

  if (state.phase === 'cancelled') {
    root.appendChild(renderCancelledScreen());
    return;
  }

  if (state.payload.mode === 'vault') {
    root.appendChild(renderVaultMode(state.payload));
  } else {
    root.appendChild(renderFormMode(state.payload));
  }
}

// --- Bootstrap ---

function isFormViewPayload(val: unknown): val is FormViewPayload {
  if (!val || typeof val !== 'object') return false;
  const obj = val as Record<string, unknown>;
  return (
    (obj.mode === 'form' || obj.mode === 'vault') &&
    typeof obj.sessionId === 'string' &&
    Array.isArray(obj.fields) &&
    Array.isArray(obj.keychainKeys) &&
    Array.isArray(obj.protectedFiles)
  );
}

async function bootstrap(): Promise<void> {
  // 1. Web Bridge Mode (session injected by local 127.0.0.1 HTTP bridge)
  if (window.__BLINDFILL_SESSION__) {
    document.body.classList.add('bf-standalone');
    transport = createWebTransport(window.__BLINDFILL_SESSION__);
    hydratePayload(window.__BLINDFILL_SESSION__);
    return;
  }

  // 2. Antigravity MCP App Mode
  const app = new App({ name: 'BlindFill', version: '1.0.0' }, {}, { autoResize: true });
  transport = createMcpAppTransport(app);

  // Register ALL handlers BEFORE app.connect() so no notification is missed
  app.ontoolinput = (params) => {
    const args = params.arguments as Record<string, unknown> | undefined;
    if (args) {
      if (typeof args.title === 'string' && args.title) {
        state.loadingTitle = args.title;
      }
      if (typeof args.targetFile === 'string' && args.targetFile) {
        state.loadingTarget = args.targetFile;
      }
      if (state.phase === 'loading') {
        render();
      }
    }
  };

  app.ontoolresult = (result) => {
    if (result.isError) {
      const textBlock = result.content?.find(
        (c): c is { type: 'text'; text: string } => c.type === 'text' && 'text' in c
      );
      state.phase = 'error';
      state.errorMessage = textBlock?.text || 'BlindFill 工具调用返回错误';
      render();
      return;
    }

    const sc = result.structuredContent;
    if (isFormViewPayload(sc)) {
      hydratePayload(sc);
      return;
    }

    // Fallback: try parsing first text block if structuredContent was omitted
    const textBlock = result.content?.find(
      (c): c is { type: 'text'; text: string } => c.type === 'text' && 'text' in c
    );
    if (textBlock?.text) {
      try {
        const parsed: unknown = JSON.parse(textBlock.text);
        if (isFormViewPayload(parsed)) {
          hydratePayload(parsed);
          return;
        }
      } catch {
        // ignore non-JSON summary text
      }
    }

    state.phase = 'error';
    state.errorMessage = '未收到有效的 BlindFill 表单数据';
    render();
  };

  app.ontoolcancelled = () => {
    clearAllSecretDrafts();
    state.phase = 'cancelled';
    render();
  };

  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
  };

  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx?.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
  } catch (err) {
    state.phase = 'error';
    state.errorMessage =
      err instanceof Error ? `无法连接到 MCP App 主机：${err.message}` : '无法连接到 MCP App 主机';
    render();
  }
}

void bootstrap();
