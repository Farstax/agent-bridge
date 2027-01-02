import assert from "node:assert/strict";
import { test } from "node:test";
import { createDeskTransport, isRecoverableDeskConnectionFailure } from "../src/transport.ts";

test("explicit same-origin API path and real guarded requests", async () => {
  globalThis.location = new URL("http://127.0.0.1:1234/desk");
  const requests = [];
  globalThis.fetch = async (input, options) => {
    requests.push([input, options]);
    if (options.method === "POST") return Response.json({ id: "test", title: "Untitled" });
    return Response.json({ workstreams: [], access: { canStart: false, canManage: false } });
  };
  for (const base of [undefined, "https://example.org/desk", "//example.org/desk", "/a/../desk", "/desk/", "/desk?x=1"]) {
    assert.throws(() => createDeskTransport("installation", base));
  }
  const transport = createDeskTransport("installation", "/custom", "Agent Bridge", { guardedRequests: true });
  await transport.snapshot();
  await transport.createWorkstream();
  assert.equal(requests[0][0], "/custom/api/workstreams");
  assert.equal(requests[1][0], "/custom/api/workstreams");
  for (const [, options] of requests) {
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.redirect, "error");
    assert.equal(new Headers(options.headers).get("X-Desk-Request"), "1");
  }
  assert.equal(requests[1][1].method, "POST");
});

test("multipart prompt carries the same guarded request and stable operation id", async () => {
  globalThis.location = new URL("http://127.0.0.1:1234/desk");
  globalThis.sessionStorage = new Map();
  globalThis.sessionStorage.setItem = (key, value) => sessionStorage.set(key, value);
  globalThis.sessionStorage.getItem = (key) => sessionStorage.get(key) ?? null;
  const events = [], requests = [];
  globalThis.fetch = async (input, options) => {
    requests.push([input, options]);
    return new Response("data: {\"type\":\"complete\"}\n\n", { headers: { "Content-Type": "text/event-stream" } });
  };
  const transport = createDeskTransport("installation", "/custom", "Agent Bridge", { guardedRequests: true });
  await transport.prompt("workstream", "Test", [new File(["example"], "example.txt")], "operation", event => events.push(event));
  assert.equal(requests.length, 1);
  const [[url, options]] = requests;
  assert.equal(url, "/custom/api/workstreams/workstream/prompt");
  assert.equal(new Headers(options.headers).get("X-Desk-Request"), "1");
  assert.equal(new Headers(options.headers).get("Idempotency-Key"), "operation");
  assert.equal(options.credentials, "same-origin");
  assert.equal(options.redirect, "error");
  assert.ok(options.body instanceof FormData);
  assert.equal(options.body.get("files").name, "example.txt");
  assert.equal(options.body.get("text"), "Test");
  assert.deepEqual(events, [{ type: "complete" }]);
});


test("only the local receipt capability makes a bounded, exact, read-only evidence request", async () => {
  const operationId = "815810ff-ecf5-44f7-9d7e-77c2e18c51c3";
  const replyTarget = "1.2." + "a".repeat(64);
  const calls = [];
  let result = { operationId, admission: "accepted" };
  globalThis.fetch = async (url, options) => { calls.push([url, options]); return Response.json(result); };
  assert.equal(createDeskTransport("managed", "/desk").readRequestEvidence, undefined);
  const local = createDeskTransport("installation", "/", "Agent Bridge", { guardedRequests: true, requestEvidence: true });
  const accepted = await local.readRequestEvidence("session", operationId, replyTarget);
  assert.deepEqual(accepted, { operationId, admission: "accepted" });
  const [[url, options]] = calls;
  assert.equal(url, "/api/workstreams/session/request-evidence/" + operationId + "?replyTarget=" + replyTarget);
  assert.equal(options.method, undefined); // GET, never admission
  assert.equal(options.body, undefined);
  assert.equal(options.redirect, "error");
  assert.equal(options.credentials, "same-origin");
  assert.ok(options.signal instanceof AbortSignal);
  for (const malformed of [{ operationId: "other", admission: "accepted" }, { operationId, status: "done" }, { operationId, admission: true }, null]) {
    result = malformed;
    assert.deepEqual(await local.readRequestEvidence("session", operationId, replyTarget), { operationId, admission: "unknown" });
  }
  assert.equal(calls.length, 5);
});

test("only a complete typed reply-refusal stream is a definite rejection", async () => {
  globalThis.location = new URL("http://127.0.0.1:1234/desk");
  const refusal = 'data: {"type":"error","code":"reply_reference_unavailable","message":"Choose another reply"}\n\n';
  const complete = 'data: {"type":"complete"}\n\n';
  const transport = createDeskTransport("installation", "/desk");
  for (const [payload, recoverable] of [[refusal, true], [refusal + complete, false]]) {
    globalThis.fetch = async () => new Response(payload, { headers: { "Content-Type": "text/event-stream" } });
    await assert.rejects(transport.prompt("session", "reply", [], "operation", () => {}, undefined, "1.2." + "a".repeat(64)),
      error => {
        assert.equal(isRecoverableDeskConnectionFailure(error), recoverable);
        if (!recoverable) assert.equal(error.code, "reply_reference_unavailable");
        return true;
      });
  }
});
