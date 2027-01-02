import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Bundle the actual browser dispatch module, not a duplicate of its admission
// decision. This uses Desk's existing bundler and Node's built-in test runner.
const bundle = await build({ entryPoints: [fileURLToPath(new URL("../src/deskPromptDispatch.ts", import.meta.url))],
  bundle: true, platform: "node", format: "esm", write: false });
const { createDeskPromptDispatch, promptFingerprint } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const reply = { id: "1.2." + "a".repeat(64), excerpt: "Earlier answer", truncated: false };
const originalId = "815810ff-ecf5-44f7-9d7e-77c2e18c51c3";
const noop = () => {};
const ref = current => ({ current });
function fixture({ local, unknown }) {
  const operation = { fingerprint: promptFingerprint("Reply", [], undefined, reply.id), id: originalId, text: "Reply",
    draftSourceId: "session", editVersion: 0, outcomeUnknown: unknown, replyTarget: reply, fileCount: 0 };
  const promptOperations = ref(new Map([["session", operation]]));
  const submitted = [], checked = [], errors = [], clears = [];
  const transport = { ...(local ? { readRequestEvidence: async () => ({ operationId: originalId, admission: "unknown" }) } : {}),
    prompt: async (id, text, files, operationId, onEvent, contextId, target) => { submitted.push({ id, text, operationId, target }); } };
  const effects = { hydrateReplyOperation: () => operation, reconcileReplyEvidence: id => checked.push(id),
    storeReplyDraft: noop, readReplyDraft: () => ({ target: reply }), clearReplyOperation: (...args) => clears.push(args), acknowledgeReply: noop,
    readDraft: () => "Reply", storeDraft: noop, clearVisibleSubmission: noop, setError: value => { if (value) errors.push(value); },
    setLocalPreviews: noop, setSending: noop, setErrorCode: noop, setRolloutNotice: noop, setEarlySend: noop,
    setSnapshot: noop, setDraft: noop, setFiles: noop, setRejectedSubmission: noop, receiveStreamEvent: () => noop,
    vibrate: noop, handleFailure: cause => { throw cause; }, loadHistory: async () => {}, refresh: async () => {} };
  const submit = createDeskPromptDispatch("installation", transport,
    { promptOperations, inflight: ref(new Map()), draftEdits: ref(new Map()), sendingRef: ref(new Set()), stoppedHapticRuns: ref(new Map()),
      hapticsRef: ref(false), selectedRef: ref("session"), reloadPending: ref(new Set()), uncertainPromptOutcome: ref(new Set()),
      transientFailureSince: ref(null), snapshotVersionRef: ref(0), earlySendRef: ref(null) }, effects);
  return { submit, submitted, checked, errors, clears, operation, promptOperations };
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
