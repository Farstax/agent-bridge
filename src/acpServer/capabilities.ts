import { PROTOCOL_VERSION, type AgentCapabilities, type Implementation } from "@agentclientprotocol/sdk/unstable";
import type { readInstalledReleaseIdentity } from "../releaseIdentity.js";

export type OutwardReleaseIdentity = ReturnType<typeof readInstalledReleaseIdentity>;

/**
 * Capabilities Agent Bridge truthfully guarantees as an outward ACP agent.
 * `loadSession` reflects whether the durable session store handed to
 * `createOutwardAcpAgent` actually supports history replay, rather than
 * promising a capability the current wiring cannot satisfy.
 */
export function bridgeAgentCapabilities(
  options: { loadSession: boolean; attachmentEnvelope?: boolean; workstreams?: boolean; workstreamEvents?: boolean; commands?: boolean; deferredCapacity?: boolean; ordinaryContinuations?: boolean; busyMessages?: boolean; historyPages?: boolean; replyReferences?: boolean; artifacts?: boolean; schedules?: boolean; releaseIdentity?: OutwardReleaseIdentity },
): AgentCapabilities {
  // Extension controls are advertised only when wired (#1101).
  const bridge = {
    ...(options.releaseIdentity === undefined ? {} : {
      releaseIdentity: options.releaseIdentity ?? { status: "unavailable" },
    }),
    ...(options.attachmentEnvelope ? { attachmentEnvelope: 1 } : {}),
    ...(options.workstreams ? { workstreams: 1, workstreamObservation: 1 } : {}),
    ...(options.workstreamEvents ? { workstreamEvents: 1 } : {}),
    ...(options.schedules ? { schedules: 1 } : {}),
    ...(options.commands ? { commands: 1, providerChoiceReads: 1 } : {}),
    ...(options.deferredCapacity ? { deferredCapacity: 1 } : {}),
    ...(options.ordinaryContinuations ? { ordinaryContinuations: 1 } : {}),
    ...(options.busyMessages ? { busyMessages: 1 } : {}),
    ...(options.historyPages ? { historyPages: 1 } : {}),
    ...(options.replyReferences ? { replyReferences: 1 } : {}),
    ...(options.artifacts ? { artifacts: 1 } : {}),
  };
  return {
    loadSession: options.loadSession,
    ...(Object.keys(bridge).length > 0 ? { _meta: { "agent-bridge": bridge } } : {}),
  };
}

export const BRIDGE_ACP_AGENT_INFO: Implementation = {
  name: "agent-bridge",
  title: "Agent Bridge",
  version: "0.1.0",
};

export function bridgeAgentProtocolVersion(): number {
  return PROTOCOL_VERSION;
}
