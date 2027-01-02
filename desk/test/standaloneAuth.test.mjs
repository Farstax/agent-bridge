import assert from "node:assert/strict";
import test from "node:test";
import { confirmStandaloneSignOut, parseStandaloneDeskPage } from "../src/standaloneAuth.ts";

test("the page requires explicit installation identity and exact mounted base, including root", () => {
  assert.deepEqual(parseStandaloneDeskPage({installationId: "install_123", apiBase: "/"}, "/"),
    {installationId: "install_123", apiBaseHref: "/"});
  assert.deepEqual(parseStandaloneDeskPage({installationId: "install_123", apiBase: "/some/desk"}, "/some/desk"),
    {installationId: "install_123", apiBaseHref: "/some/desk"});
  for (const apiBase of [undefined, "", "desk", "//elsewhere/desk", "https://elsewhere/desk", "/desk/", "/a/../desk", "/desk?x", "/desk#x", "/%2fdesk"]) {
    assert.equal(parseStandaloneDeskPage({installationId:"install_123", apiBase}, "/desk"), null);
  }
  for (const installationId of [undefined, "", "another/install", "x".repeat(129)]) {
    assert.equal(parseStandaloneDeskPage({installationId, apiBase:"/desk"}, "/desk"), null);
  }
  assert.equal(parseStandaloneDeskPage({installationId:"install_123", apiBase:"/desk"}, "/other"), null);
});

test("sign-out is a guarded same-origin request; only confirmed or expired session resolves", async t => {
  const calls = [];
  let next = Response.json({signedOut:true});
  t.mock.method(globalThis, "fetch", async (path, init) => { calls.push([path, init]); if (next instanceof Error) throw next; return next; });
  await confirmStandaloneSignOut("/nested/desk");
  next = new Response("expired", {status:401});
  await confirmStandaloneSignOut("");
  assert.deepEqual(calls.map(([path]) => path), ["/nested/desk/api/auth/sign-out", "/api/auth/sign-out"]);
  for (const [, init] of calls) {
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(new Headers(init.headers).get("X-Desk-Request"), "1");
    assert.deepEqual(JSON.parse(init.body), {});
  }
  for (const response of [Response.json({}), Response.json({signedOut:false}), Response.json({signedOut:true}, {status:403}), new Response("invalid")]) {
    next = response;
    await assert.rejects(confirmStandaloneSignOut("/desk"), /could not be confirmed/);
  }
  const redirected = Response.json({signedOut:true});
  Object.defineProperty(redirected, "redirected", {value:true});
  next = redirected;
  await assert.rejects(confirmStandaloneSignOut("/desk"), /could not be confirmed/);
  next = new Error("transport failure details");
  await assert.rejects(confirmStandaloneSignOut("/desk"), /could not be confirmed/);
});

test("a malformed internal prefix never issues a request", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (...args) => { calls.push(args); return Response.json({signedOut:true}); });
  for (const prefix of ["//elsewhere", "https://elsewhere", "relative", "/", "/desk/", "/a/../desk", "/desk?x"]) {
    await assert.rejects(confirmStandaloneSignOut(prefix), /could not be confirmed/);
  }
  assert.deepEqual(calls, []);
});
