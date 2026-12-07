import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadConfig, setProtectionMode } from '../core/config.js';
import { listKeychainKeys } from '../core/keychain.js';
import {
  BlindFormRequestSchema,
  FormSubmitPayloadSchema,
  SetModePayloadSchema,
  TargetFormatSchema,
  VaultOpPayloadSchema,
  type FormViewPayload,
} from '../core/schema.js';
import { applySubmission, inspectTargetKeys } from '../core/writer.js';
import {
  buildFormViewPayload,
  buildVaultViewPayload,
  executeVaultOp,
  loadUiHtml,
  runWebBridge,
} from './web-bridge.js';

export const APP_RESOURCE_URI = 'ui://blindfill/form.html';
export const APP_RESOURCE_MIME = 'text/html;profile=mcp-app';

export type ServerMode = 'mcp-app' | 'web' | 'auto';

function parseServerMode(argv: string[] = process.argv.slice(2)): ServerMode {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--mode=')) {
      const val = arg.slice('--mode='.length).trim();
      if (val === 'mcp-app' || val === 'web' || val === 'auto') {
        return val;
      }
    } else if (arg === '--mode' && i + 1 < argv.length) {
      const val = argv[i + 1].trim();
      if (val === 'mcp-app' || val === 'web' || val === 'auto') {
        return val;
      }
    }
  }
  const envMode = process.env.BLINDFILL_MODE?.trim();
  if (envMode === 'mcp-app' || envMode === 'web' || envMode === 'auto') {
    return envMode;
  }
  return 'auto';
}

interface SessionMetadata {
  payload: FormViewPayload;
  cwd: string;
}

export function createBlindFillServer(configuredMode: ServerMode = 'auto'): McpServer {
  const server = new McpServer(
    {
      name: 'blindfill',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  // Stores ONLY non-secret form metadata keyed by sessionId for fallback lookup
  const sessions = new Map<string, SessionMetadata>();
  const rememberSession = (payload: FormViewPayload, cwd: string): void => {
    sessions.set(payload.sessionId, { payload, cwd });
    if (sessions.size > 50) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey) {
        sessions.delete(oldestKey);
      }
    }
  };

  const resolveEffectiveMode = (): 'mcp-app' | 'web' => {
    if (configuredMode === 'mcp-app' || configuredMode === 'web') {
      return configuredMode;
    }
    const caps = server.server.getClientCapabilities() as
      | { extensions?: Record<string, unknown> }
      | undefined;
    if (caps?.extensions && 'io.modelcontextprotocol/ui' in caps.extensions) {
      return 'mcp-app';
    }
    const clientInfo = server.server.getClientVersion();
    if (clientInfo?.name && /antigravity/i.test(clientInfo.name)) {
      return 'mcp-app';
    }
    return 'web';
  };

  // --- MCP App UI Resource ---
  server.registerResource(
    'BlindFill UI',
    APP_RESOURCE_URI,
    {
      title: 'BlindFill Secure Form & Vault',
      description: 'Self-contained HTML UI for zero-plaintext blind secret filling.',
      mimeType: APP_RESOURCE_MIME,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: APP_RESOURCE_URI,
          mimeType: APP_RESOURCE_MIME,
          text: loadUiHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    })
  );

  // --- Model + App Tool: blindfill_request_form ---
  server.registerTool(
    'blindfill_request_form',
    {
      title: 'Request BlindFill Form',
      description:
        'Open a secure zero-plaintext form for the user to fill secrets or sensitive config values directly into a target file (.env, JSON, YAML, or template). Plaintext values are never returned to the model.',
      inputSchema: BlindFormRequestSchema.extend({
        cwd: z.string().optional().describe('Optional working directory to resolve relative paths'),
      }),
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      const cwd = args.cwd?.trim() || process.cwd();
      const payload = buildFormViewPayload(args, cwd);
      rememberSession(payload, cwd);

      const effectiveMode = resolveEffectiveMode();
      if (effectiveMode === 'mcp-app') {
        const fieldKeys = payload.fields.map((f) => f.key).join(', ');
        const summary = [
          `BlindFill form ready for "${payload.targetFile}" (${payload.format}).`,
          `Requested keys: ${fieldKeys}.`,
          `Waiting for user to submit securely via the BlindFill UI. Do not ask the user to paste secret values in chat.`,
        ].join(' ');
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      }

      // Web bridge mode: launch local 127.0.0.1 ephemeral server and wait for user submission
      const result = await runWebBridge(payload, { cwd });
      if ('cancelled' in result) {
        const reason = result.timedOut
          ? 'BlindFill form timed out before submission.'
          : 'BlindFill form was cancelled by the user.';
        return {
          content: [{ type: 'text', text: reason }],
          structuredContent: {
            ok: false,
            cancelled: true,
            timedOut: Boolean(result.timedOut),
            targetFile: payload.targetFile,
          },
        };
      }

      const saved = result;
      const savedSummary = [
        `BlindFill saved ${saved.savedKeys.length} key(s) to ${saved.targetFile} (${saved.resolvedTargetFile}).`,
        `Saved keys: ${saved.savedKeys.join(', ') || '(none)'}.`,
        saved.skippedKeys.length > 0 ? `Skipped/kept keys: ${saved.skippedKeys.join(', ')}.` : '',
        `Gitignored: ${saved.gitIgnored ? 'yes' : 'no'}.`,
        `Plaintext values are hidden.`,
      ]
        .filter(Boolean)
        .join(' ');

      return {
        content: [{ type: 'text', text: savedSummary }],
        structuredContent: saved as unknown as Record<string, unknown>,
      };
    }
  );

  // --- Model + App Tool: blindfill_open_vault ---
  server.registerTool(
    'blindfill_open_vault',
    {
      title: 'BlindFill',
      description:
        'Open the BlindFill Vault panel to manage blind-fill entries, macOS Keychain reuse keys (names only), protected files, and protection mode.',
      inputSchema: {
        cwd: z.string().optional().describe('Optional working directory'),
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'BlindFill' },
            { type: 'global', title: 'BlindFill' },
          ],
        },
      },
    },
    async (args) => {
      const cwd = args?.cwd?.trim() || process.cwd();
      const payload = buildVaultViewPayload();
      rememberSession(payload, cwd);

      const effectiveMode = resolveEffectiveMode();
      if (effectiveMode === 'mcp-app') {
        const summary = `BlindFill Vault opened (protection mode: ${payload.protectionMode}, keychain keys: ${payload.keychainKeys.length}, protected files: ${payload.protectedFiles.length}).`;
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      }

      const result = await runWebBridge(payload, { cwd });
      if ('cancelled' in result) {
        return {
          content: [{ type: 'text', text: 'BlindFill Vault closed without saving.' }],
          structuredContent: {
            ok: false,
            cancelled: true,
            timedOut: Boolean(result.timedOut),
          },
        };
      }
      return {
        content: [
          {
            type: 'text',
            text: `BlindFill Vault saved keys [${result.savedKeys.join(', ')}] to ${result.targetFile} (plaintext hidden).`,
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  // --- Model-only Read Tool: blindfill_check_keys ---
  server.registerTool(
    'blindfill_check_keys',
    {
      title: 'Check BlindFill Keys',
      description:
        'Check whether specific keys exist (set or missing) in a target config/secret file without reading or exposing any plaintext values or lengths.',
      inputSchema: {
        targetFile: z.string().min(1).describe('Path to the target file to inspect'),
        format: TargetFormatSchema.optional().describe('Optional file format override'),
        keys: z
          .array(z.string())
          .optional()
          .describe('Optional list of key names or dot-paths to check'),
        templateFile: z.string().optional().describe('Optional template file path'),
        cwd: z.string().optional().describe('Optional working directory'),
      },
      _meta: {
        ui: {
          visibility: ['model'],
        },
      },
    },
    async (args) => {
      const cwd = args.cwd?.trim() || process.cwd();
      const inspection = inspectTargetKeys(
        args.targetFile,
        args.format,
        args.keys,
        cwd,
        args.templateFile
      );
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(inspection, null, 2),
          },
        ],
        structuredContent: inspection as unknown as Record<string, unknown>,
      };
    }
  );

  // --- Model-only Read Tool: blindfill_get_status ---
  server.registerTool(
    'blindfill_get_status',
    {
      title: 'Get BlindFill Status',
      description:
        'Return current BlindFill protection mode, protected file list, patterns, and available Keychain key names (never secret values).',
      inputSchema: {},
      _meta: {
        ui: {
          visibility: ['model'],
        },
      },
    },
    async () => {
      const config = loadConfig();
      const keychainKeys = listKeychainKeys();
      const status = {
        mode: resolveEffectiveMode(),
        configuredMode,
        protectionMode: config.protectionMode,
        autoGitignore: config.autoGitignore,
        protectedPatterns: config.protectedPatterns,
        protectedFiles: config.protectedFiles,
        keychainKeys,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(status, null, 2) }],
        structuredContent: status as unknown as Record<string, unknown>,
      };
    }
  );

  // --- App-only Tool: app_submit_form ---
  server.registerTool(
    'app_submit_form',
    {
      title: 'Submit BlindFill Form (App Only)',
      description: 'Internal app-only tool to atomically write blind-filled entries to disk.',
      inputSchema: FormSubmitPayloadSchema.extend({
        cwd: z.string().optional(),
      }),
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      const sessionMeta = args.sessionId ? sessions.get(args.sessionId) : undefined;
      const cwd = args.cwd?.trim() || sessionMeta?.cwd || process.cwd();
      const payload = {
        sessionId: args.sessionId,
        targetFile: args.targetFile || sessionMeta?.payload.targetFile || '',
        format: args.format ?? sessionMeta?.payload.format,
        templateFile: args.templateFile ?? sessionMeta?.payload.templateFile,
        autoGitignore: args.autoGitignore ?? sessionMeta?.payload.autoGitignore,
        entries: args.entries,
      };
      const result = applySubmission(payload, cwd);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result),
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  // --- App-only Tool: app_set_mode ---
  server.registerTool(
    'app_set_mode',
    {
      title: 'Set Protection Mode (App Only)',
      description: 'Internal app-only tool to switch BlindFill protection mode.',
      inputSchema: SetModePayloadSchema,
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      const updated = setProtectionMode(args.mode);
      const result = {
        ok: true,
        protectionMode: updated.protectionMode,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      };
    }
  );

  // --- App-only Tool: app_vault_ops ---
  server.registerTool(
    'app_vault_ops',
    {
      title: 'Vault Operations (App Only)',
      description: 'Internal app-only tool for Keychain and protected-file management.',
      inputSchema: VaultOpPayloadSchema.extend({
        cwd: z.string().optional(),
      }),
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      const result = executeVaultOp(args, args.cwd?.trim() || process.cwd());
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      };
    }
  );

  return server;
}

async function main(): Promise<void> {
  const mode = parseServerMode();
  const server = createBlindFillServer(mode);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[blindfill-mcp] Fatal startup error: ${msg}\n`);
  process.exit(1);
});
