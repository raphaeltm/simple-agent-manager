import { request } from './client';

export type SettingValue = boolean | number | string | string[] | null;

/** Admin setting groups, in display order. Mirrors `AdminSettingDefinition['category']` in the API. */
export const ADMIN_SETTING_CATEGORIES = [
  'OAuth',
  'Connector',
  'Operations',
  'Collaboration',
  'Chat',
  'AI models',
  'Email',
  'Security',
] as const;
export type AdminSettingCategory = (typeof ADMIN_SETTING_CATEGORIES)[number];

export interface AdminSetting {
  name: string;
  type: 'boolean' | 'integer' | 'string' | 'string-list' | 'enum';
  defaultValue: SettingValue;
  value: SettingValue;
  category: AdminSettingCategory;
  description: string;
  secret: boolean;
  risky: boolean;
  range?: { min: number; max: number };
  choices?: string[];
  /** Present only when the stored override fails current validation. */
  storedValueInvalid?: true;
  storedValueFallback?: 'default' | 'safe';
  /** Raw stored text; omitted for secrets. Effective value remains in `value`. */
  storedValue?: string;
  configured: boolean;
  source: 'database' | 'environment' | 'kv' | 'default';
  updatedAt: string | null;
  updatedBy: string | null;
}
export interface AdminSettingsView {
  revision: number;
  settings: AdminSetting[];
  history: {
    name: string;
    action: 'set' | 'reset';
    actorUserId: string;
    createdAt: string;
    revision: number;
  }[];
}
export function fetchAdminSettings(signal?: AbortSignal) {
  return request<AdminSettingsView>('/api/admin/settings', { signal });
}
export function patchAdminSettings(
  expectedRevision: number,
  changes: { name: string; value: SettingValue }[]
) {
  return request<AdminSettingsView>('/api/admin/settings', {
    method: 'PATCH',
    body: JSON.stringify({ expectedRevision, changes }),
  });
}
