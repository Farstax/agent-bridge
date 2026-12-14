import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { getConfiguredProviderApiKey, filterProviderCredentialEnv, redactProviderApiKeySecrets } from '../src/providers/apiKeyAuth.js';

it('loads the selected systemd credential before the legacy environment value', () => {
  const root = mkdtempSync(join(tmpdir(), 'provider-credential-'));
  try {
    writeFileSync(join(root, 'ANTHROPIC_API_KEY'), 'file-candidate\n');
    expect(getConfiguredProviderApiKey('claude', { CREDENTIALS_DIRECTORY: root, ANTHROPIC_API_KEY: 'legacy' })).toBe('file-candidate');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it.each(['codex', 'claude', 'antigravity', 'grok', 'cursor', 'opencode', 'custom-acp'] as const)('withholds the systemd credential directory from %s children', (provider) => {
  expect(filterProviderCredentialEnv(provider, { CREDENTIALS_DIRECTORY: '/private/credentials' }).CREDENTIALS_DIRECTORY).toBeUndefined();
});

it('withholds unverified same-provider alias credentials', () => {
  const child = filterProviderCredentialEnv('claude', { ANTHROPIC_API_KEY: 'candidate', ANTHROPIC_AUTH_TOKEN: 'cached-account' });
  expect(child.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
});

it('redacts file-backed provider secrets', () => {
  const root = mkdtempSync(join(tmpdir(), 'provider-redaction-'));
  try {
    writeFileSync(join(root, 'ANTHROPIC_API_KEY'), 'file-only-secret');
    expect(redactProviderApiKeySecrets('failed file-only-secret', { CREDENTIALS_DIRECTORY: root })).not.toContain('file-only-secret');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('falls back only when the canonical credential file is missing', () => {
  const root = mkdtempSync(join(tmpdir(), 'provider-fallback-'));
  try {
    const env = { CREDENTIALS_DIRECTORY: root, ANTHROPIC_API_KEY: 'legacy' };
    expect(getConfiguredProviderApiKey('claude', env)).toBe('legacy');
    writeFileSync(join(root, 'ANTHROPIC_API_KEY'), '');
    expect(getConfiguredProviderApiKey('claude', env)).toBeNull();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
