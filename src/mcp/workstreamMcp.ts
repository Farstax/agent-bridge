import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError, SubscribeRequestSchema, UnsubscribeRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/**
 * An already-authorized outward ACP connection supplied by the host. The adapter
 * never opens connections, holds credentials or decides who may call it.
 * `request` rejects with an error carrying the JSON-RPC `code` when ACP answered
 * with an error, and with any other error on transport failure.
 */
export interface AcpPeer {
  request(method: string, params: Record<string, unknown>): Promise<any>;
  onUpdate(listener: (notification: { sessionId: string; update: any }) => void): () => void;
}

export type WorkstreamPollParams = {
  cwd: string; cursor: string | null; name?: string; workstreamId?: string; maxEvents?: number; maxAgeMs?: number;
};
/** One short-lived pacing lease per already-authorized grant (or standalone owner). */
export function createWorkstreamPollFloor(maxOwners: number) {
  type Lease = { readyAt: number; pending: boolean; backlog?: string; filter?: string };
  const leases = new Map<string, Lease>();
  return async (owner: string, params: WorkstreamPollParams, poll: () => Promise<unknown>) => {
    const now = performance.now();
    const prior = leases.get(owner);
    const filter = JSON.stringify([params.name, params.workstreamId, params.maxAgeMs]);
    const immediate = params.cursor !== null && prior?.backlog === params.cursor && prior.filter === filter;
    if (prior?.pending || (prior && now < prior.readyAt && !immediate)) {
      throw new WorkstreamPollBackpressure(prior.pending ? 1_000 : Math.max(1, Math.ceil(prior.readyAt - now)));
    }
    if (!prior && leases.size >= maxOwners) {
      for (const [id, lease] of leases) {
        if (!lease.pending && now >= lease.readyAt) leases.delete(id);
      }
      if (leases.size >= maxOwners) throw new WorkstreamPollBackpressure(1_000);
    }
    const lease: Lease = { pending: true, readyAt: now + 1_000 };
    leases.set(owner, lease);
    try {
      const value = await poll();
      if (value && typeof value === "object" && "hasMore" in value && value.hasMore === true
          && "cursor" in value && typeof value.cursor === "string" && value.cursor !== params.cursor) {
        lease.backlog = value.cursor;
        lease.filter = filter;
      }
      return value;
    } finally { lease.pending = false; }
  };
}

class WorkstreamPollBackpressure extends Error {
  constructor(readonly nextPollMs: number) { super("Workstream event poll rate limited"); }
}

const eventNames = [
  "workstream.run.completed", "workstream.run.failed", "workstream.question.asked",
  "workstream.artifact.created", "workstream.state.changed",
] as const;
const eventState = z.enum(["running", "waiting", "attention", "failed", "cancelled", "expired", "idle"]);
const eventRef = { workstreamId: z.string(), runId: z.string().optional(), state: eventState, historyRevision: z.string() };
const eventOccurrence = { eventId: z.string(), timestamp: z.string() };
const eventShape = <T extends typeof eventNames[number]>(name: T, data: z.ZodRawShape) => z.strictObject({
  ...eventOccurrence, name: z.literal(name), data: z.strictObject({ ...eventRef, ...data }),
});
const eventPollOutput = {
  events: z.array(z.discriminatedUnion("name", [
    eventShape("workstream.run.completed", { runId: z.string(), outcome: z.enum(["complete", "continue", "blocked", "unconfirmed"]) }),
    eventShape("workstream.run.failed", { runId: z.string(), category: z.enum(["interrupted", "capacity", "provider", "unknown"]) }),
    eventShape("workstream.question.asked", { messageId: z.string(), fromWorkstreamId: z.string() }),
    eventShape("workstream.artifact.created", { artifactId: z.string(), mimeType: z.string(), size: z.number().int().nonnegative() }),
    eventShape("workstream.state.changed", { from: eventState, to: eventState, queued: z.number().int().nonnegative() }),
  ])),
  cursor: z.string(), truncated: z.boolean(), hasMore: z.boolean(), nextPollMs: z.number().int().nonnegative(),
};

export interface WorkstreamMcpOptions {
  releaseIdentity?: { version: string; tag: string; commit: string } | null;
  /** Workspace directory the host authorizes; callers can never choose another. */
  cwd: string;
  /** Bound on waiting for durable admission before reporting `uncertain`. */
  admissionTimeoutMs?: number;
  /** Product-specific guidance from the embedding host, added to the generic brief (initialize instructions and send_message). */
  guidance?: string;
  /** Tools to offer; unlisted tools are not registered, so a crafted call for one fails. Default: all tools. */
  tools?: readonly WorkstreamToolName[];
  /** Host-owned observation, for authenticated transports able to send notifications. */
  observation?: ReturnType<typeof createWorkstreamObservation>;
  assertCurrent?: () => void;
  /** True only when the host negotiated the durable ACP feed. */
  workstreamEvents?: boolean;
  /** Remote host may bind grant incarnation and enforce its own authorized poll floor. */
  pollWorkstreamEvents?: (params: WorkstreamPollParams) => Promise<unknown>;
}

export const READ_WORKSTREAM_TOOLS = ["list_workstreams", "get_workstream", "list_artifacts", "read_artifact", "list_events"] as const;
const ALL_WORKSTREAM_TOOLS = [...READ_WORKSTREAM_TOOLS, "create_workstream", "send_message", "stop_workstream", "rotate_workstream"] as const;
export type WorkstreamToolName = typeof ALL_WORKSTREAM_TOOLS[number];

/** Outward ACP extension methods; the real-boundary tests pin them to the server. */
const WORKSTREAM_METHODS = {
  list: "_agent-bridge/workstreams/list",
  eventsPoll: "_agent-bridge/workstreams/events_poll",
  historyPage: "_agent-bridge/workstreams/history_page",
  status: "_agent-bridge/workstreams/status",
  runCommand: "_agent-bridge/commands/run",
  listArtifacts: "_agent-bridge/artifacts/list",
  readArtifact: "_agent-bridge/artifacts/read",
} as const;
const COORDINATION_BRIEF = "Workstreams are conversations with a resident agent that does durable, asynchronous work in its own workspace. "
  + "create_workstream (or list_workstreams to continue one), then send_message; it returns once the message is durably accepted, not when the work finishes. Clients without resource subscriptions can poll get_workstream for status and the result. "
  + "If a response is lost, repeat the identical call (same workstreamId and requestId): it replays and never runs twice. "
  + "The resident agent has its own tools and Skills and may keep durable context, routines and sensors and coordinate specialist Workstreams where its runtime grants it; ask it to inspect what it can actually do instead of assuming. Installs, connections and secrets may need the owner's approval, depending on the deployment.";
const QUEUE_BRIEF = "If the Workstream is already running, the message is durably queued, or steers or interrupts the running work, according to that Workstream's busy-message setting; the result state says running, queued, steered or deferred. stop_workstream discards queued messages and cancels running work.";
const LIST_LIMIT = 200;
const DEFAULT_TEXT_LIMIT = 2000;
const MAX_TEXT_LIMIT = 20_000;
const requestId = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const workstreamId = z.string().min(1).max(128);

const reply = (body: Record<string, unknown>, isError = false): CallToolResult =>
  ({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, ...(isError ? { isError } : {}) });

/** Only an invalid-params/unknown-method refusal is definitive; any other failure may follow an admission. */
function failure(error: unknown, extra: Record<string, unknown> = {}): CallToolResult {
  const code = (error as { code?: unknown })?.code;
  const message = String((error as Error)?.message ?? error).slice(0, 300);
  return reply({ ...extra, outcome: code === -32602 || code === -32601 ? "rejected" : "uncertain", message }, true);
}

const resourcePrefix = "workstream:///";
const MAX_OBSERVED_WORKSTREAMS = 32;
const workstreamUri = (id: string) => resourcePrefix + encodeURIComponent(id);

function resourceId(uri: string): string {
  try {
    if (uri.startsWith(resourcePrefix)) {
      const id = decodeURIComponent(uri.slice(resourcePrefix.length));
      if (workstreamId.safeParse(id).success && workstreamUri(id) === uri) return id;
    }
  } catch { /* malformed URI */ }
  throw new McpError(ErrorCode.InvalidParams, "Invalid Workstream resource URI");
}

interface ObservedWorkstream {
  revision?: string;
  ready?: Promise<void>;
}

interface WorkstreamSubscriber {
  revisions: Map<string, ObservedWorkstream>;
  sending?: boolean;
  assertCurrent: () => void;
  invalidate: (id: string) => Promise<void>;
  close: () => Promise<void>;
}

/** One timer over the existing batched outward status projection per host/workspace.
 * Revisions are change hints, never events or objective dispositions. */
export function createWorkstreamObservation(peer: {
  request(method: string, params: Record<string, unknown>, assertCurrent: () => void): Promise<any>;
}, cwd: string) {
  const subscribers = new Set<WorkstreamSubscriber>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sampling = false;

  async function read(ids: string[], assertCurrent: () => void): Promise<Map<string, string>> {
    assertCurrent();
    const { workstreams } = await peer.request(WORKSTREAM_METHODS.list, { cwd, observeSessionIds: ids }, assertCurrent);
    assertCurrent();
    const requested = new Set(ids);
    return new Map(workstreams.filter((item: any) => requested.has(item.sessionId) && typeof item.artifactRevision === "string").map((item: any) => [
      item.sessionId,
      JSON.stringify([item.status.state, item.status.queued, item.status.historyRevision, item.status.lastRun, item.artifactRevision]),
    ]));
  }

  function schedule() {
    if (subscribers.size && !timer && !sampling) timer = setTimeout(() => { timer = undefined; void sample(); }, 1000);
  }

  function remove(subscriber: WorkstreamSubscriber) {
    subscribers.delete(subscriber);
    subscriber.revisions.clear();
    if (!subscribers.size) { clearTimeout(timer); timer = undefined; }
  }

  const targets = () => new Set([...subscribers].flatMap(subscriber => [...subscriber.revisions.keys()]));
  const drop = (subscriber: WorkstreamSubscriber) => {
    remove(subscriber);
    void subscriber.close().catch(() => {});
  };

  async function sample() {
    sampling = true;
    try {
      for (const subscriber of subscribers) {
        try { subscriber.assertCurrent(); } catch { drop(subscriber); }
      }
      const ids = [...new Set([...subscribers].flatMap(subscriber =>
        [...subscriber.revisions].filter(([, entry]) => !entry.ready).map(([id]) => id)))];
      if (!ids.length) return;
      const revisions = await read(ids, () => {
        for (const subscriber of subscribers) {
          try { subscriber.assertCurrent(); return; } catch { drop(subscriber); }
        }
        throw new Error("No current Workstream subscribers");
      });
      for (const subscriber of subscribers) {
        try {
          subscriber.assertCurrent();
          if (subscriber.sending) continue;
          const changed: Array<[string, ObservedWorkstream]> = [];
          for (const [id, entry] of subscriber.revisions) {
            if (!ids.includes(id) || entry.ready) continue;
            const revision = revisions.get(id);
            if (revision === entry.revision) continue;
            entry.revision = revision;
            changed.push([id, entry]);
          }
          if (changed.length) {
            // One bounded delivery at a time per connection. A slow SDK
            // transport cannot delay observation or another subscriber.
            subscriber.sending = true;
            void (async () => {
              try {
                for (const [id, entry] of changed) {
                  if (subscriber.revisions.get(id) !== entry) continue;
                  subscriber.assertCurrent();
                  if (entry.revision === undefined) subscriber.revisions.delete(id);
                  await subscriber.invalidate(id);
                }
              } catch { drop(subscriber); }
              finally {
                subscriber.sending = false;
                if (!subscriber.revisions.size) remove(subscriber);
              }
            })();
          }

        } catch { drop(subscriber); }
      }
    } catch {
      // No fabricated change on temporary ACP failure. Reconnect/readback still
      // retrieves authoritative current state.
    } finally { sampling = false; schedule(); }
  }

  return {
    read,
    async subscribe(subscriber: WorkstreamSubscriber, id: string) {
      subscriber.assertCurrent();
      const existing = subscriber.revisions.get(id);
      if (existing) return existing.ready;
      const ids = targets();
      if ((subscribers.size >= MAX_OBSERVED_WORKSTREAMS && !subscribers.has(subscriber))
            || (ids.size >= MAX_OBSERVED_WORKSTREAMS && !ids.has(id))) {
        throw new McpError(ErrorCode.InternalError, "Workstream subscription limit reached");
      }
      const entry: ObservedWorkstream = {};
      subscriber.revisions.set(id, entry);
      subscribers.add(subscriber);
      schedule();
      entry.ready = read([id], subscriber.assertCurrent).then(revisions => {
        if (subscriber.revisions.get(id) !== entry) return;
        entry.revision = revisions.get(id);
        if (entry.revision === undefined) throw new McpError(ErrorCode.InvalidParams, "Unknown Workstream resource");
      }).catch(error => {
        if (subscriber.revisions.get(id) === entry) {
          subscriber.revisions.delete(id);
          if (!subscriber.revisions.size) remove(subscriber);
          throw error;
        }
      }).finally(() => { entry.ready = undefined; });
      return entry.ready;
    },
    unsubscribe(subscriber: WorkstreamSubscriber, id: string) {
      subscriber.revisions.delete(id);
      if (!subscriber.revisions.size) remove(subscriber);
    },
    remove,
  };
}

const contextOccupancySchema = z.object({
  used: z.number().int().nonnegative(),
  size: z.number().int().positive(),
  observedAt: z.number().int().positive(),
});

function contextOccupancy(value: unknown) {
  const result = contextOccupancySchema.safeParse(value);
  return result.success ? result.data : null;
}

export function createWorkstreamMcpServer(peer: AcpPeer, options: WorkstreamMcpOptions): McpServer {
  const { cwd, releaseIdentity } = options;
  const host = options.guidance?.trim();
  const offered = new Set<string>(options.tools ?? ALL_WORKSTREAM_TOOLS);
  if (!options.workstreamEvents) offered.delete("list_events");
  const readOnly = !ALL_WORKSTREAM_TOOLS.some(name => !(READ_WORKSTREAM_TOOLS as readonly string[]).includes(name) && offered.has(name));
  const brief = readOnly
    ? ["Workstreams are conversations with a resident agent that does durable, asynchronous work in its own workspace. This connection is read-only. Discover the available tools to inspect Workstream status, history, context, usage and retained artifacts."]
    : [COORDINATION_BRIEF, QUEUE_BRIEF];
  // The essential brief rides in send_message too: clients that ignore initialize instructions still read tool descriptions.
  const server = new McpServer({ name: "agent-bridge", version: releaseIdentity?.version ?? "unknown" },
    { capabilities: { experimental: { "agent-bridge/release-identity": releaseIdentity
      ? { status: "available", tag: releaseIdentity.tag, commit: releaseIdentity.commit }
      : { status: "unavailable" } } },
      instructions: [...brief, host, offered.has("list_events") ? "Use list_events to read durable change references, using cursor null for future changes or cursor \"0\" to replay retained changes. Keep the returned cursor and respect nextPollMs. Use get_workstream or list_artifacts for authoritative details. This poll tool does not wake clients automatically." : null, options.observation && offered.has("get_workstream")
      ? "Subscribe to workstream:///{id} for change hints, then use get_workstream or list_artifacts. Reconnect by reading current state; notifications are not replayed." : null].filter(Boolean).join("\n\n") });
  const observation = offered.has("get_workstream") ? options.observation : undefined;
  if (observation) {
    let closed = false;
    const subscriber: WorkstreamSubscriber = {
      revisions: new Map(),
      assertCurrent() {
        if (closed) throw new Error("Workstream subscription closed");
        options.assertCurrent?.();
      },
      invalidate: id => server.server.sendResourceUpdated({ uri: workstreamUri(id) }),
      close: () => server.close(),
    };
    server.server.onclose = () => { closed = true; observation.remove(subscriber); };
    server.server.registerCapabilities({ resources: { subscribe: true } });
    server.registerResource("workstream", new ResourceTemplate(resourcePrefix + "{id}", { list: undefined }),
      { description: "Workstream change reference. Use get_workstream and list_artifacts for authoritative current evidence." },
      async (uri) => {
        const id = resourceId(uri.href);
        subscriber.assertCurrent();
        const revision = (await observation.read([id], subscriber.assertCurrent)).get(id);
        subscriber.assertCurrent();
        if (revision === undefined) throw new McpError(ErrorCode.InvalidParams, "Unknown Workstream resource");
        return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ workstreamId: id }) }] };
      });
    server.server.setRequestHandler(SubscribeRequestSchema, async ({ params }) => {
      await observation.subscribe(subscriber, resourceId(params.uri));
      return {};
    });
    server.server.setRequestHandler(UnsubscribeRequestSchema, ({ params }) => {
      observation.unsubscribe(subscriber, resourceId(params.uri));
      return {};
    });
  }
  /** Fails closed for unknown, foreign-workspace or archived Workstreams. */
  const known = async (id: string, detail: Record<string, unknown> = {}) => {
    const found = await peer.request(WORKSTREAM_METHODS.status, { sessionId: id, cwd, ...detail });
    return found as { workstream: { sessionId: string; title: string | null; archived: boolean }; status: Record<string, any>; requestEvidence?: Record<string, unknown>; usage?: Record<string, unknown>; context?: Record<string, unknown> };
  };
  const tool = (name: WorkstreamToolName, description: string, inputSchema: z.ZodRawShape, handler: (args: any) => Promise<CallToolResult>) =>
    offered.has(name) && server.registerTool(name, { description, inputSchema: z.strictObject(inputSchema) }, async (args: any) => {
      try { return await handler(args); } catch (error) { return failure(error); }
    });

  if (offered.has("list_events")) server.registerTool("list_events", {
    description: "Poll ordered durable Workstream change references. Use cursor null to start at the current head with an empty page, or cursor \"0\" to replay retained changes. Reuse the returned opaque cursor with the same filters. A truncated result indicates a gap; refresh current Workstream state. Replay can repeat stable event IDs. Follow nextPollMs unless hasMore is true. Result contains IDs and state, not messages or artifacts; read those through their existing tools.",
    inputSchema: z.strictObject({
      cursor: z.string().min(1).max(1024).nullable(), name: z.enum(eventNames).optional(),
      workstreamId: workstreamId.optional(), maxEvents: z.number().int().min(1).max(100).optional(),
      maxAgeMs: z.number().int().min(1).max(7 * 24 * 60 * 60 * 1000).optional(),
    }),
    outputSchema: z.strictObject(eventPollOutput),
  }, async (input) => {
    try {
      options.assertCurrent?.();
      const params = { ...input, cwd };
      const value = options.pollWorkstreamEvents
        ? await options.pollWorkstreamEvents(params)
        : await peer.request(WORKSTREAM_METHODS.eventsPoll, params);
      options.assertCurrent?.();
      return reply(z.strictObject(eventPollOutput).parse(value));
    } catch (error) {
      const body = error instanceof WorkstreamPollBackpressure
        ? { outcome: "rate_limited", nextPollMs: error.nextPollMs }
        : (error as { code?: unknown })?.code === -32602
          ? { outcome: "rejected", message: "Invalid Workstream event poll" }
          : { outcome: "uncertain", message: "Workstream event poll unavailable" };
      // The declared output schema owns successful pages, not tool errors.
      return { isError: true, content: [{ type: "text", text: JSON.stringify(body) }] };
    }
  });

  tool("list_workstreams", "List this workspace's Agent Bridge Workstreams with their current state.",
    { includeArchived: z.boolean().optional() }, async ({ includeArchived }) => {
      const { workstreams } = await peer.request(WORKSTREAM_METHODS.list, { cwd, includeArchived: includeArchived ?? false });
      return reply({
        workstreams: workstreams.slice(0, LIST_LIMIT).map((w: any) => ({
          workstreamId: w.sessionId, title: w.title, archived: w.archived, createdAt: w.createdAt,
          state: w.status.state, queued: w.status.queued, context: contextOccupancy(w.status.context),
          selectedProvider: w.status.selectedProvider, nextProvider: w.status.nextProvider, providers: w.status.providers,
        })),
        truncated: workstreams.length > LIST_LIMIT,
      });
    });

  tool("create_workstream", "Create an empty Workstream and return its workstreamId. Nothing runs until send_message. If the response is lost, creating again only leaves an empty Workstream.",
    { title: z.string().optional() }, async ({ title }) => reply({ workstreamId: (await peer.request("session/new", { cwd, mcpServers: [],
      ...(title === undefined ? {} : { _meta: { "agent-bridge/title": title } }),
    })).sessionId }));

  tool("send_message",
    [`Submit a message to an existing Workstream. ${COORDINATION_BRIEF}`, QUEUE_BRIEF, host].filter(Boolean).join(" "),
    { workstreamId, message: z.string().min(1).max(16_000), requestId },
    async (args) => {
      const id: string = args.workstreamId;
      if ((await known(id)).workstream.archived) return reply({ outcome: "rejected", message: "Workstream is archived" }, true);
      let off = () => {};
      let timer: NodeJS.Timeout | undefined;
      try {
        const running = new Promise<Record<string, unknown>>((resolve) => {
          off = peer.onUpdate(({ sessionId, update }) => {
            const accepted = update?._meta?.["agent-bridge/prompt-accepted"];
            if (sessionId === id && accepted?.requestId === args.requestId) resolve({ state: "running", runId: accepted.runId });
          });
        });
        const prompt = peer.request("session/prompt", {
          sessionId: id, prompt: [{ type: "text", text: args.message }],
          // The same request-scoped opt-ins Desk sends: durable queueing, capacity deferral and the ordinary-continuation
          // authority that lets the resident Run use its outcome and specialist-coordination helpers. A server without
          // the capability ignores them.
          _meta: { "agent-bridge/busy-messages": 1, "agent-bridge/request-id": args.requestId,
            "agent-bridge/defer-capacity": 1, "agent-bridge/ordinary-continuations": 1, "agent-bridge/mcp-origin": "" },
        });
        prompt.catch(() => undefined);
        const receipt = prompt.then((response) => ({ ...(response?._meta?.["agent-bridge"] ?? { state: response?.stopReason === "cancelled" ? "cancelled" : "completed" }) }));
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("durable admission not confirmed; retry with the same requestId")), options.admissionTimeoutMs ?? 30_000);
        });
        const result = await Promise.race([running, receipt, timeout]);
        const { outcome, state, runId, queueId, position } = result as Record<string, unknown>;
        return reply({ outcome: "accepted", workstreamId: id, requestId: args.requestId, state: state ?? outcome, runId, queueId, position });
      } catch (error) {
        return failure(error, { workstreamId: id, requestId: args.requestId });
      } finally { off(); clearTimeout(timer); }
    });

  tool("get_workstream", "Get a Workstream's status and one page of history. Pass requestId for exact retained admission and Run evidence; includeUsage for reported recent telemetry. Query matches text on the current page; continue with nextCursor as before even when a page has no matches. Context reads a bounded named text file in shared or this Workstream's durable context, e.g. README.md. Raise maxChars to read longer messages. No external correlated reply authority is available.",
    { workstreamId, before: z.number().int().min(1).optional(), maxChars: z.number().int().min(100).max(MAX_TEXT_LIMIT).optional(),
      requestId: requestId.optional(), query: z.string().min(1).max(256).optional(), includeUsage: z.boolean().optional(),
      context: z.strictObject({ scope: z.enum(["shared", "workstream"]), filename: z.string().min(1).max(128) }).optional() },
    async ({ workstreamId: id, before, maxChars, requestId, query, includeUsage, context }) => {
      const limit = maxChars ?? DEFAULT_TEXT_LIMIT;
      const { workstream, status, requestEvidence, usage, context: retainedContext } = await known(id, { ...(requestId ? { requestId } : {}), ...(includeUsage ? { includeUsage: true } : {}), ...(context ? { context } : {}) });
      const page = await peer.request(WORKSTREAM_METHODS.historyPage, { sessionId: id, cwd, ...(before ? { beforeId: before } : {}) });
      const matched = query ? page.messages.filter((m: any) => String(m.text).toLowerCase().includes(query.toLowerCase())) : page.messages;
      return reply({
        workstreamId: id, title: workstream.title, archived: workstream.archived,
        status: { state: status.state, queued: status.queued, lastRun: status.lastRun, historyRevision: status.historyRevision,
          selectedProvider: status.selectedProvider, nextProvider: status.nextProvider, providers: status.providers,
          hasProviderPreference: status.hasProviderPreference, context: contextOccupancy(status.context) },
        capabilities: { tools: [...offered], externalReply: "unavailable", grant: readOnly ? "read-only" : "read-write" },
        ...(requestId ? { requestEvidence: requestEvidence ?? { requestId, status: "unavailable", objectiveDisposition: "unknown" } } : {}),
        ...(includeUsage ? { usage: usage ?? { status: "unavailable" } } : {}),
        ...(context ? { context: retainedContext ?? { status: "unavailable" } } : {}),
        ...(query ? { searchTruncated: matched.length > LIST_LIMIT } : {}),
        messages: (query ? matched.slice(0, LIST_LIMIT) : matched).map((m: any) => ({
          id: m.id, operationId: m.operationId, admitted: m.admitted, displayOnly: m.displayOnly, question: m.question, collaborationOrigin: m.collaborationOrigin,
          role: m.role, state: m.state, createdAt: m.createdAt, text: String(m.text).slice(0, limit), truncated: String(m.text).length > limit,
        })),
        nextCursor: page.nextCursor,
      });
    });

  tool("list_artifacts", "List retained generated files from completed Runs of this Workstream. Artifact IDs are opaque; expiry and access are enforced by ACP.",
    { workstreamId }, async ({ workstreamId: id }) => {
      const { artifacts } = await peer.request(WORKSTREAM_METHODS.listArtifacts, { sessionId: id, cwd });
      return reply({ workstreamId: id, artifacts });
    });

  tool("read_artifact", "Read a retained Workstream artifact by opaque ID. Returns its metadata and base64 bytes when available.",
    { workstreamId, artifactId: z.string().min(1).max(64) }, async ({ workstreamId: id, artifactId }) => {
      const result = await peer.request(WORKSTREAM_METHODS.readArtifact, { sessionId: id, cwd, artifactId });
      return reply({ workstreamId: id, ...result }, result.status !== "found");
    });

  tool("stop_workstream", "Stop a Workstream: discard queued messages and cancel the running work. `pending` means cancellation was requested but is not yet confirmed.",
    { workstreamId }, async ({ workstreamId: id }) => {
      await known(id);
      const { stop } = await peer.request(WORKSTREAM_METHODS.runCommand, { sessionId: id, cwd, command: "stop" });
      return reply({ workstreamId: id, stop });
    });

  tool("rotate_workstream", "Rotate only the selected provider’s session for its next Run; other providers keep their own sessions. Stops active execution but keeps history, working notes, collaboration context and other pending work. Requires confirm: true. Optional but recommended: pass provider as status.selectedProvider from get_workstream to refuse a changed selection before stopping a Run. If omitted, Rotate uses the provider selected when the command starts. If the response is lost, inspect state before issuing another command.",
    { workstreamId, confirm: z.literal(true), provider: z.string().min(1).max(64).optional() }, async ({ workstreamId: id, confirm, provider }) => {
      await known(id);
      const { session, kept, text } = await peer.request(WORKSTREAM_METHODS.runCommand, {
        sessionId: id, cwd, command: "rotate", confirm,
        ...(provider !== undefined ? { argument: `provider:${provider}` } : {}),
        _meta: { "agent-bridge/rotate-origin": "mcp" },
      });
      return reply({ workstreamId: id, session, kept, text });
    });

  return server;
}
