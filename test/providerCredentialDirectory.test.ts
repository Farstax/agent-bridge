import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, it, expect } from 'vitest';
import {
  clearProviderApiKeyVerificationCache,
  getConfiguredProviderApiKey,
  filterProviderCredentialEnv,
  isProviderApiKeyVerified,
  redactProviderApiKeySecrets,
  verifyConfiguredProviderApiKeys,
  verifyProviderApiKey,
} from '../src/providers/apiKeyAuth.js';

afterEach(() => {
  clearProviderApiKeyVerificationCache();
});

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

it('treats systemd-projected credentials as pre-verified on startup without blocking on live probes, while preserving isolation and explicit useCache=false checks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'provider-credential-verified-'));
  try {
    writeFileSync(join(root, 'OPENROUTER_API_KEY'), 'sk-or-v1-systemd\n');
    const env = { CREDENTIALS_DIRECTORY: root };

    expect(isProviderApiKeyVerified('opencode', env)).toBe(true);
    expect(isProviderApiKeyVerified('claude', env)).toBe(false);

    // Startup verification skips pre-verified systemd credentials (0 live probes).
    let probeCalls = 0;
    await verifyConfiguredProviderApiKeys({
      env,
      acpProbe: async () => { probeCalls += 1; },
    });
    expect(probeCalls).toBe(0);

    // Isolation remains strict: only opencode receives OPENROUTER_API_KEY, never CREDENTIALS_DIRECTORY or other providers.
    const openCodeChild = filterProviderCredentialEnv('opencode', env);
    expect(openCodeChild.OPENROUTER_API_KEY).toBe('sk-or-v1-systemd');
    expect(openCodeChild.CREDENTIALS_DIRECTORY).toBeUndefined();
    expect(filterProviderCredentialEnv('codex', env).OPENROUTER_API_KEY).toBeUndefined();
    expect(filterProviderCredentialEnv('claude', env).OPENROUTER_API_KEY).toBeUndefined();

    // Explicit uncached verification (agent-bridge-verify-provider-api-key) still runs the live probe.
    await expect(verifyProviderApiKey('opencode', {
      env,
      useCache: false,
      acpProbe: async () => { probeCalls += 1; },
    })).resolves.toBe(true);
    expect(probeCalls).toBe(1);

    // An explicit failed cached verification overrides pre-verified status.
    await expect(verifyProviderApiKey('opencode', {
      env,
      acpProbe: async () => { throw new Error('authentication required'); },
    })).resolves.toBe(false);
    expect(isProviderApiKeyVerified('opencode', env)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
