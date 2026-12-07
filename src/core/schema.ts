import { z } from 'zod';

export const FieldTypeSchema = z.enum([
  'secret',
  'text',
  'email',
  'url',
  'textarea',
  'select',
  'boolean',
]);
export type FieldType = z.infer<typeof FieldTypeSchema>;

export const TargetFormatSchema = z.enum(['dotenv', 'json', 'yaml', 'template']);
export type TargetFormat = z.infer<typeof TargetFormatSchema>;

export const ProtectionModeSchema = z.enum(['balanced', 'lightweight']);
export type ProtectionMode = z.infer<typeof ProtectionModeSchema>;

export const FormFieldSchema = z.object({
  key: z.string().min(1, 'Field key is required'),
  label: z.string().optional(),
  description: z.string().optional(),
  type: FieldTypeSchema.optional(),
  required: z.boolean().optional(),
  placeholder: z.string().optional(),
  options: z.array(z.string()).optional(),
  targetPath: z.string().optional(),
  keychainHint: z.string().optional(),
});
export type FormField = z.infer<typeof FormFieldSchema>;

export const BlindFormRequestSchema = z.object({
  title: z.string().min(1, 'Title is required'),
  description: z.string().optional(),
  targetFile: z.string().min(1, 'targetFile is required'),
  format: TargetFormatSchema.optional(),
  templateFile: z.string().optional(),
  autoGitignore: z.boolean().optional(),
  fields: z.array(FormFieldSchema).min(1, 'At least one field is required'),
});
export type BlindFormRequest = z.infer<typeof BlindFormRequestSchema>;

export const FormViewFieldSchema = FormFieldSchema.extend({
  existsInTarget: z.boolean(),
  keychainMatch: z.string().optional(),
});
export type FormViewField = z.infer<typeof FormViewFieldSchema>;

export const FormViewPayloadSchema = z.object({
  mode: z.enum(['form', 'vault']),
  sessionId: z.string().min(1),
  title: z.string(),
  description: z.string().optional(),
  targetFile: z.string().optional(),
  resolvedTargetFile: z.string().optional(),
  format: TargetFormatSchema.optional(),
  templateFile: z.string().optional(),
  autoGitignore: z.boolean(),
  gitIgnored: z.boolean().optional(),
  riskWarning: z.string().optional(),
  protectionMode: ProtectionModeSchema,
  fields: z.array(FormViewFieldSchema),
  keychainKeys: z.array(z.string()),
  protectedFiles: z.array(z.string()),
  webToken: z.string().optional(),
});
export type FormViewPayload = z.infer<typeof FormViewPayloadSchema>;

export const FormSubmitEntrySchema = z.object({
  key: z.string().min(1),
  targetPath: z.string().optional(),
  value: z.union([z.string(), z.boolean(), z.number()]).optional(),
  useKeychainKey: z.string().optional(),
  saveToKeychain: z.boolean().optional(),
  keychainName: z.string().optional(),
  keepExisting: z.boolean().optional(),
});
export type FormSubmitEntry = z.infer<typeof FormSubmitEntrySchema>;

export const FormSubmitPayloadSchema = z.object({
  sessionId: z.string().optional(),
  targetFile: z.string().min(1, 'targetFile is required'),
  format: TargetFormatSchema.optional(),
  templateFile: z.string().optional(),
  autoGitignore: z.boolean().optional(),
  entries: z.array(FormSubmitEntrySchema),
});
export type FormSubmitPayload = z.infer<typeof FormSubmitPayloadSchema>;

export const SetModePayloadSchema = z.object({
  mode: ProtectionModeSchema,
});
export type SetModePayload = z.infer<typeof SetModePayloadSchema>;

export const VaultOpPayloadSchema = z.object({
  action: z.enum([
    'inspect',
    'delete_keychain',
    'remove_protected_file',
    'add_protected_file',
  ]),
  key: z.string().optional(),
  filePath: z.string().optional(),
  targetFile: z.string().optional(),
  format: TargetFormatSchema.optional(),
});
export type VaultOpPayload = z.infer<typeof VaultOpPayloadSchema>;

export const BlindFillConfigSchema = z.object({
  protectionMode: ProtectionModeSchema,
  autoGitignore: z.boolean(),
  protectedPatterns: z.array(z.string()),
  protectedFiles: z.array(z.string()),
});
export type BlindFillConfig = z.infer<typeof BlindFillConfigSchema>;

export interface ApplySubmissionResult {
  ok: true;
  targetFile: string;
  resolvedTargetFile: string;
  savedKeys: string[];
  skippedKeys: string[];
  gitIgnored: boolean;
  keychainSavedKeys?: string[];
}

export interface InspectTargetResult {
  exists: boolean;
  resolvedTargetFile: string;
  format: TargetFormat;
  keys: Record<string, 'set' | 'missing'>;
  allKeys: string[];
}
