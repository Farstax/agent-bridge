import { createHash } from "node:crypto";
import { hasSystemdProviderCredential, readProviderCredential } from "./runtimeEnvironment.js";
import type { BotKind } from "../types.js";
import { resolveProviderRuntime } from "./acpRuntime.js";
import { applyProviderChildEnvPolicy, getAcpProviderPolicy } from "./registry.js";
import { isManagedProviderId, type ManagedProviderId, type ProviderId } from "./types.js";

type Env = Record<string, string | undefined>;

export interface ProviderApiKeyAuthCapability {
  readonly envVar: string;
  readonly verification: "bounded_acp_turn" | "key_endpoint";
  readonly notes: string;
}

type ProviderApiKeyAuthDefinition = Omit<ProviderApiKeyAuthCapability, "verification"> & {
  readonly verification?: ProviderApiKeyAuthCapability["verification"];
};

export const PROVIDER_API_KEY_AUTH: Readonly<Record<ManagedProviderId, ProviderApiKeyAuthDefinition>> = {
  codex: {
    envVar: "CODEX_API_KEY",
    notes: "Codex verifies through the managed ACP adapter's authenticate + bounded prompt path.",
  },
  claude: {
    envVar: "ANTHROPIC_API_KEY",
    notes: "Claude verifies the key through the selected managed ACP adapter with an isolated bounded prompt.",
  },
  agy: {
    envVar: "GEMINI_API_KEY",
    notes: "Agy ACP authenticates with workspace-local oauth-personal credentials under ~/.gemini/antigravity-acp/; GEMINI_API_KEY is redacted when present but is not a Bridge-managed ACP auth method.",
  },
  grok: {
    envVar: "XAI_API_KEY",
    notes: "Grok Build supports XAI_API_KEY for headless use; Bridge verifies it without account state.",
  },
  cursor: {
    envVar: "CURSOR_API_KEY",
    notes: "Cursor verifies CURSOR_API_KEY through the selected ACP adapter with an isolated bounded prompt.",
  },
  opencode: {
    envVar: "OPENROUTER_API_KEY",
    verification: "key_endpoint",
    notes: "OpenCode verifies OpenRouter through OpenRouter's GET /api/v1/key metadata endpoint after checking the managed OpenCode binary version.",
  },
};

const PROVIDER_SECRET_ENV_KEYS = [
  "CODEX_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
  "GROK_CODE_XAI_API_KEY",
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "OPENROUTER_API_KEY",
] as const;

const PROVIDER_SECRET_ENV_KEY_SET = new Set<string>(PROVIDER_SECRET_ENV_KEYS);
export const PROVIDER_API_KEY_NEGATIVE_CACHE_TTL_MS = 30_000;
const verificationCache = new Map<string, boolean>();
const verificationFailures = new Map<string, number>();
const verificationInvalidated = new Set<string>();
const verificationInFlight = new Map<string, Promise<boolean>>();

export type AcpApiKeyProbeExecutor = (
  provider: ManagedProviderId,
  env: NodeJS.ProcessEnv,
) => Promise<void>;

export interface VerifyProviderApiKeyOptions {
  env?: Env;
  /** Generic test seam for ACP-backed providers. Production uses registered provider policy. */
  acpProbe?: AcpApiKeyProbeExecutor;
  useCache?: boolean;
}

export function getProviderApiKeyCapability(provider: string): ProviderApiKeyAuthCapability | null {
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_API_KEY_AUTH, provider)) return null;
  const providerId = provider as ManagedProviderId;
  if (!getAcpProviderPolicy(providerId)?.verifyApiKey) return null;
  const definition = PROVIDER_API_KEY_AUTH[providerId];
  return { ...definition, verification: definition.verification ?? "bounded_acp_turn" };
}

export function getConfiguredProviderApiKey(provider: ProviderId, env: Env = process.env): string | null {
  if (!isManagedProviderId(provider)) return null;
  const name = PROVIDER_API_KEY_AUTH[provider].envVar;
  return readProviderCredential(name, env);
}

export function isProviderApiKeyConfigured(provider: ProviderId, env: Env = process.env): boolean {
  return getConfiguredProviderApiKey(provider, env) !== null;
}

export function getProviderApiKeySecretValues(env: Env = process.env): string[] {
  return [...new Set(
    [...PROVIDER_SECRET_ENV_KEYS.map((name) => env[name]?.trim()),
      ...(Object.keys(PROVIDER_API_KEY_AUTH) as ManagedProviderId[]).map(provider => getConfiguredProviderApiKey(provider, env))]
      .filter((value): value is string => Boolean(value)),
  )].sort((a, b) => b.length - a.length);
}

export function isProviderApiKeyVerified(provider: ProviderId, env: Env = process.env): boolean {
  if (!isManagedProviderId(provider)) return false;
  const apiKey = getConfiguredProviderApiKey(provider, env);
  if (!apiKey) return false;
  const key = cacheKey(provider, apiKey, env);
  if (verificationCache.get(key) === true) return true;
  if (verificationInvalidated.has(key)) return false;
  // Platform verifies candidate keys via agent-bridge-verify-provider-api-key
  // before installing root-owned LoadCredentialEncrypted files; treat mounted
  // systemd credentials as pre-verified across cold outward ACP spawns unless
  // an in-process verification explicitly failed for this exact key fingerprint.
  return hasSystemdProviderCredential(PROVIDER_API_KEY_AUTH[provider].envVar, env);
}

/**
 * Keep provider credentials out of unrelated provider children. Candidate keys
 * are withheld until their selected provider runtime has verified them.
 */
export function filterProviderCredentialEnv(
  bot: BotKind | "custom-acp" | undefined,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (!bot) {
    return applyProviderChildEnvPolicy(null, Object.fromEntries(Object.entries(env).filter(([key]) => key !== "CREDENTIALS_DIRECTORY" && !PROVIDER_SECRET_ENV_KEY_SET.has(key))));
  }
  const provider: ProviderId = bot === "antigravity" ? "agy" : bot;
  const managedProvider = isManagedProviderId(provider) ? provider : null;
  const candidateKey = managedProvider ? PROVIDER_API_KEY_AUTH[managedProvider].envVar : null;
  const candidateVerified = managedProvider ? isProviderApiKeyVerified(managedProvider, env) : false;
  const out = Object.fromEntries(
    Object.entries(env).filter(([key]) => {
      if (key === "CREDENTIALS_DIRECTORY") return false;
      if (!PROVIDER_SECRET_ENV_KEY_SET.has(key)) return true;
      return key === candidateKey && candidateVerified;
    }),
  );

  if (candidateVerified && candidateKey && managedProvider) out[candidateKey] = getConfiguredProviderApiKey(managedProvider, env)!;
  return applyProviderChildEnvPolicy(provider, out);
}

export function redactProviderApiKeySecrets(text: string, env: Env = process.env): string {
  let redacted = text;
  for (const value of getProviderApiKeySecretValues(env)) {
    redacted = redacted.split(value).join("[REDACTED_PROVIDER_CREDENTIAL]");
  }
  return redacted;
}

export function clearProviderApiKeyVerificationCache(): void {
  verificationCache.clear();
  verificationFailures.clear();
  verificationInvalidated.clear();
  verificationInFlight.clear();
}

function buildProbeEnv(provider: ManagedProviderId, env: Env): NodeJS.ProcessEnv {
  const activeKey = PROVIDER_API_KEY_AUTH[provider].envVar;
  return { ...Object.fromEntries(
    Object.entries(env).filter(([key]) =>
      key !== "CREDENTIALS_DIRECTORY" && !/^TELEGRAM_BOT_TOKEN/.test(key)
      && !/^TELEGRAM_ALLOWED_USER_IDS/.test(key)
      && (!PROVIDER_SECRET_ENV_KEY_SET.has(key) || key === activeKey),
    ),
  ), [activeKey]: getConfiguredProviderApiKey(provider, env) ?? "" };
}

function verificationScope(provider: ManagedProviderId, env: Env): string {
  return resolveProviderRuntime(provider, env).runtimeIdentity;
}

function cacheKey(provider: ManagedProviderId, apiKey: string, env: Env): string {
  const fingerprint = createHash("sha256").update(apiKey).digest("hex");
  return `${provider}:${verificationScope(provider, env)}:${fingerprint}`;
}

export async function verifyProviderApiKey(
  provider: ProviderId,
  options: VerifyProviderApiKeyOptions = {},
): Promise<boolean> {
  if (!isManagedProviderId(provider)) return false;
  const env = options.env ?? process.env;
  const apiKey = getConfiguredProviderApiKey(provider, env);
  if (!apiKey) return false;

  const key = cacheKey(provider, apiKey, env);
  if (options.useCache !== false) {
    if (verificationCache.get(key) === true) return true;
    const failedAt = verificationFailures.get(key);
    if (failedAt !== undefined) {
      if (Date.now() - failedAt < PROVIDER_API_KEY_NEGATIVE_CACHE_TTL_MS) return false;
      verificationFailures.delete(key);
    }
    const inFlight = verificationInFlight.get(key);
    if (inFlight) return inFlight;
  }

  const verification = (async () => {
    let verified = false;
    try {
      const acpProbe = getAcpProviderPolicy(provider)?.verifyApiKey;
      if (acpProbe) {
        const probeEnv = buildProbeEnv(provider, env);
        if (options.acpProbe) await options.acpProbe(provider, probeEnv);
        else await acpProbe(probeEnv);
      } else {
        return false;
      }
      verified = true;
    } catch {
      verified = false;
    }
    if (options.useCache !== false) {
      if (verified) {
        verificationCache.set(key, true);
        verificationFailures.delete(key);
        verificationInvalidated.delete(key);
      } else {
        verificationFailures.set(key, Date.now());
        verificationInvalidated.add(key);
      }
    }
    return verified;
  })();

  if (options.useCache === false) return verification;
  verificationInFlight.set(key, verification);
  try {
    return await verification;
  } finally {
    if (verificationInFlight.get(key) === verification) verificationInFlight.delete(key);
  }
}

export async function verifyConfiguredProviderApiKeys(
  options: VerifyProviderApiKeyOptions = {},
): Promise<void> {
  const env = options.env ?? process.env;
  const providers = (Object.keys(PROVIDER_API_KEY_AUTH) as ManagedProviderId[])
    .filter((provider) => isProviderApiKeyConfigured(provider, env)
      && (options.useCache === false || !isProviderApiKeyVerified(provider, env)));
  await Promise.all(providers.map((provider) => verifyProviderApiKey(provider, { ...options, env })));
}
