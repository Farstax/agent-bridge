import type { ProviderId } from "./types.js";
import { CURSOR_ACP_VERSION } from "./cursorAcpConfig.js";
import { OPENCODE_ACP_VERSION } from "./opencodeAcpConfig.js";

/**
 * ACP Registry v1 entry shape used as the upstream distribution contract.
 * Keep these fields aligned with agentclientprotocol/registry/FORMAT.md rather
 * than inventing a Bridge-specific agent manifest.
 */
export interface AcpRegistryBinaryTarget {
  readonly archive: string;
  readonly sha256?: string;
  readonly cmd: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface AcpRegistryAgentEntry {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly repository?: string;
  readonly website?: string;
  readonly authors?: readonly string[];
  readonly license?: string;
  readonly license_url?: string;
  readonly icon?: string;
  readonly distribution: {
    readonly binary?: Readonly<Record<string, AcpRegistryBinaryTarget>>;
    readonly npx?: {
      readonly package: string;
      readonly args?: readonly string[];
    };
    readonly uvx?: {
      readonly package: string;
      readonly args?: readonly string[];
    };
  };
}

export const ACP_REGISTRY_SCHEMA_VERSION = "1.0.0";

/**
 * Immutable release selection. The public ACP Registry is an update/discovery
 * source only; ordinary Runs never read it. A version change belongs in a
 * separately qualified Agent Bridge release.
 *
 * The immutable ACP distribution selection. Update only through isolated
 * provider qualification and the release lock.
 */
const RELEASE_LOCKED_ACP_REGISTRY_ENTRIES: Readonly<Partial<Record<ProviderId, AcpRegistryAgentEntry>>> = {
  codex: {
    id: "codex-acp",
    name: "Codex",
    version: "2.14.1",
    description: "ACP adapter for OpenAI's coding assistant",
    repository: "https://github.com/agentclientprotocol/codex-acp",
    authors: ["OpenAI", "JetBrains s.r.o", "Zed Industries"],
    license: "Apache-2.0",
    license_url: "https://github.com/agentclientprotocol/codex-acp/blob/main/LICENSE",
    distribution: {
      npx: {
        package: "@agentclientprotocol/codex-acp@2.14.1",
      },
    },
  },
  claude: {
    id: "claude-acp",
    name: "Claude Agent",
    version: "0.117.1",
    description: "ACP adapter for the Claude Agent SDK",
    repository: "https://github.com/agentclientprotocol/claude-agent-acp",
    license: "Apache-2.0",
    license_url: "https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.117.1/LICENSE",
    distribution: {
      npx: {
        package: "@agentclientprotocol/claude-agent-acp@0.117.1",
      },
    },
  },
  grok: {
    id: "grok-build",
    name: "Grok Build",
    version: "1.0.92",
    description: "xAI's coding agent and CLI",
    website: "https://x.ai/cli",
    authors: ["xAI"],
    license: "proprietary",
    license_url: "https://x.ai/legal/terms-of-service",
    distribution: {
      npx: {
        package: "@xai-official/grok@1.0.92",
        args: ["agent", "stdio"],
      },
    },
  },
  agy: {
    id: "antigravity-acp",
    name: "Google Antigravity",
    version: "1.5.30",
    description: "Official Google Antigravity CLI ACP",
    website: "https://antigravity.google/docs/cli/acp",
    authors: ["Google LLC"],
    license: "proprietary",
    license_url: "https://antigravity.google/terms",
    distribution: {
      binary: {
        "linux-x86_64": {
          archive: "https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.30/agy_cli_linux_x64.tar.gz",
          // Qualification-time pin from the exact versioned vendor URL; Google did not publish this digest.
          sha256: "716f4af3c71492cb6b42a71bce39cce7f861c301f6919ba5348c295adb036060",
          cmd: "./agy",
          args: ["acp"],
        },
      },
    },
  },
  opencode: {
    id: "opencode-v2",
    name: "OpenCode V2",
    version: OPENCODE_ACP_VERSION,
    repository: "https://github.com/anomalyco/opencode",
    website: "https://opencode.ai",
    license: "MIT",
    distribution: {
      binary: {
        "linux-x86_64": {
          archive: "https://opencode.ai/files/bin/2.3.2/opencode-linux-x64.tar.gz",
          sha256: "563b5d663637226b6e3bb4bb6803281bc39b0d2cd88db06d674b6420aab009b0",
          cmd: "./opencode",
          args: ["acp"],
        },
        "linux-aarch64": {
          archive: "https://opencode.ai/files/bin/2.3.2/opencode-linux-arm64.tar.gz",
          sha256: "9d10185acdb72336e086e699ca363a6065f410fd3c1caed0dc8046e95ac06ccb",
          cmd: "./opencode",
          args: ["acp"],
        },
      },
    },
  },
  cursor: {
    id: "cursor",
    name: "Cursor",
    version: CURSOR_ACP_VERSION,
    description: "Cursor's coding agent",
    website: "https://cursor.com/docs/cli/acp",
    authors: ["Cursor"],
    license: "proprietary",
    license_url: "https://cursor.com/terms-of-service",
    distribution: {
      binary: {
        "linux-x86_64": {
          archive: "https://downloads.cursor.com/lab/2026.11.22-e9042b2/linux/x64/agent-cli-package.tar.gz",
          sha256: "7663b1c5d1b56e095ef8e23bef38d66df6cfd665c4873470214e0e411f0f97b3",
          cmd: "./dist-package/cursor-agent",
          args: ["acp"],
        },
      },
    },
  },
};

export function getLockedAcpRegistryEntry(providerId: ProviderId): AcpRegistryAgentEntry | null {
  return RELEASE_LOCKED_ACP_REGISTRY_ENTRIES[providerId] ?? null;
}
