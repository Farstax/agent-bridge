import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Bundle the actual browser dispatch module, not a duplicate of its admission
// decision. This uses Desk's existing bundler and Node's built-in test runner.
const bundle = await build({ stdin: { contents: 'export * from "./deskPromptDispatch.ts"; export { createDeskTransport } from "./transport.ts";',
    resolveDir: fileURLToPath(new URL("../src/", import.meta.url)), loader: "ts" },
  bundle: true, platform: "node", format: "esm", write: false });
const { createDeskPromptDispatch, promptFingerprint, createDeskTransport } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const reply = { id: "1.2." + "a".repeat(64), excerpt: "Earlier answer", truncated: false };
const originalId = "815810ff-ecf5-44f7-9d7e-77c2e18c51c3";
const noop = () => {};
const ref = current => ({ current });
function fixture({ local, unknown, fresh = false, actualTransport }) {
  const operation = { fingerprint: promptFingerprint("Reply", [], undefined, reply.id), id: originalId, text: "Reply",
    draftSourceId: "session", editVersion: 0, outcomeUnknown: unknown, replyTarget: reply, fileCount: 0 };
  const promptOperations = ref(new Map(fresh ? [] : [["session", operation]]));
  const submitted = [], checked = [], errors = [], clears = [], failures = [], restored = [], restoredFiles = [];
  const transport = actualTransport ?? { ...(local ? { readRequestEvidence: async () => ({ operationId: originalId, admission: "unknown" }) } : {}),
    prompt: async (id, text, files, operationId, onEvent, contextId, target) => { submitted.push({ id, text, operationId, target }); } };
  const effects = { hydrateReplyOperation: () => operation, reconcileReplyEvidence: id => checked.push(id),
    storeReplyDraft: noop, readReplyDraft: () => ({ target: reply }), clearReplyOperation: (...args) => clears.push(args), acknowledgeReply: noop,
    readDraft: () => "Reply", storeDraft: (id, text) => restored.push({ id, text }), clearVisibleSubmission: noop, setError: value => { if (value) errors.push(value); },
    setLocalPreviews: noop, setSending: noop, setErrorCode: noop, setRolloutNotice: noop, setEarlySend: noop,
    setSnapshot: noop, setDraft: noop, setFiles: update => restoredFiles.push(update([])), setRejectedSubmission: noop, receiveStreamEvent: () => noop,
    vibrate: noop, handleFailure: cause => { if (actualTransport) failures.push(cause); else throw cause; }, loadHistory: async () => {}, refresh: async () => {} };
  const submit = createDeskPromptDispatch("installation", transport,
    { promptOperations, inflight: ref(new Map()), draftEdits: ref(new Map()), sendingRef: ref(new Set()), stoppedHapticRuns: ref(new Map()),
      hapticsRef: ref(false), selectedRef: ref("session"), reloadPending: ref(new Set()), uncertainPromptOutcome: ref(new Set()),
      transientFailureSince: ref(null), snapshotVersionRef: ref(0), earlySendRef: ref(null) }, effects);
  return { submit, submitted, checked, errors, clears, operation, promptOperations, failures, restored, restoredFiles };
}

test("hydrated local unknown reply never replays its POST even with identical draft", () => {
  const f = fixture({ local: true, unknown: true });
  f.submit("session", "Reply", [], undefined, "session", true, undefined, reply);
  assert.deepEqual(f.submitted, []);
  assert.deepEqual(f.checked, ["session"]);
  assert.deepEqual(f.clears, []);
  assert.equal(f.promptOperations.current.get("session").id, originalId);
  assert.equal(f.operation.outcomeUnknown, true);
});

test("removing a local quote does not bypass uncertain-operation readback", () => {
  const f = fixture({ local: true, unknown: true });
  f.submit("session", "Changed", []);
  assert.deepEqual(f.submitted, []);
  assert.deepEqual(f.checked, ["session"]);
  assert.equal(f.promptOperations.current.get("session").id, originalId);
  assert.deepEqual(f.clears, []);
});

test("explicitly known pre-admission local retry still uses the same request; managed legacy behavior is unchanged", () => {
  const local = fixture({ local: true, unknown: false });
  local.submit("session", "Reply", [], originalId, "session", true, undefined, reply);
  assert.equal(local.submitted[0].operationId, originalId);
  assert.deepEqual(local.checked, []);
  const managed = fixture({ local: false, unknown: true });
  managed.submit("session", "Reply", [], undefined, "session", true, undefined, reply);
  assert.equal(managed.submitted[0].operationId, originalId);
});

test("complete refusal restores captured draft and allows a new operation; interruption stays unknown", async () => {
  globalThis.location = new URL("http://127.0.0.1:1234/desk");
  const refusal = 'data: {"type":"error","code":"reply_reference_unavailable","message":"Choose another reply"}\n\n';
  const complete = 'data: {"type":"complete"}\n\n';
  for (const definitive of [true, false]) {
    const calls = [];
    globalThis.fetch = async (url, options) => {
      calls.push({ url, operationId: new Headers(options.headers).get("Idempotency-Key") });
      return new Response(calls.length === 1 ? refusal + (definitive ? complete : "") : complete,
        { headers: { "Content-Type": "text/event-stream" } });
    };
    const transport = createDeskTransport("installation", "/desk", "Agent Bridge", { requestEvidence: true });
    const f = fixture({ local: true, fresh: true, actualTransport: transport });
    const attachment = new File(["data"], "draft.txt");
    f.submit("session", "Reply", [attachment], originalId, "session", true, undefined, reply);
    for (let attempt = 0; attempt < 100 && !f.failures.length; attempt++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.failures.length, 1);
    assert.equal(calls.length, 1);
    if (definitive) {
      assert.deepEqual(f.clears, [["session", originalId]]);
      assert.equal(f.promptOperations.current.has("session"), false);
      assert.deepEqual(f.restored, [{ id: "session", text: "Reply" }]);
      assert.deepEqual(f.restoredFiles, [[attachment]]);
      f.submit("session", "Different", []);
      assert.equal(calls.length, 2);
      assert.notEqual(calls[1].operationId, originalId);
    } else {
      assert.deepEqual(f.clears, []);
      assert.deepEqual(f.restored, []);
      assert.equal(f.promptOperations.current.get("session").outcomeUnknown, true);
      f.submit("session", "Different", []);
      assert.deepEqual(f.checked, ["session"]);
      assert.equal(calls.length, 1);
    }
  }
});
