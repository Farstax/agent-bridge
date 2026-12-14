import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it.each([
  { args: [], code: 2 },
  { args: ['unknown'], code: 2 },
  { args: ['cursor'], code: 2 },
  { args: ['agy'], code: 2 },
  { args: ['claude'], code: 1 },
])('installed verifier returns $code for $args without disclosing credentials', ({ args, code }) => {
  const result = spawnSync(resolve('bin/agent-bridge-verify-provider-api-key'), args, {
    env: { PATH: process.env.PATH, CURSOR_API_KEY: 'do-not-disclose', GEMINI_API_KEY: 'do-not-disclose' },
    encoding: 'utf8', timeout: 10000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(code);
  expect(result.stdout + result.stderr).not.toContain('do-not-disclose');
}, 15000);
