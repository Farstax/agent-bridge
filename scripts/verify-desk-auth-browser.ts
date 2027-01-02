import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalDeskPreview, ownerRequest } from "../src/desk/localAuth.js";
import { localAuthPreviewPageHandlers } from "../src/desk/localAuthPage.js";
import { createLocalDeskCoreFixture } from "../test/support/localDeskCoreFixture.js";

async function eventually<T>(probe: () => Promise<T | undefined>, description: string, timeoutMs = 15_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const result = await probe();
      if (result !== undefined) return result;
    } catch {
      // Document can be replaced during navigation.
    }
    await delay(100);
  }
  throw new Error("Timed out waiting for " + description);
}
interface CdpResponse { id?: number; method?: string; params?: Record<string, unknown>; error?: unknown; result?: unknown }
interface EvaluationResult { exceptionDetails?: unknown; result: { value?: unknown } }
class Cdp {
  private id = 0;
  private pending = new Map<number, (message: CdpResponse) => void>();
  private listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private constructor(private socket: WebSocket) {
    socket.addEventListener("message", event => {
      const message = JSON.parse(String(event.data)) as CdpResponse;
      if (message.id !== undefined) this.pending.get(message.id)?.(message);
      else if (message.method) for (const listener of this.listeners.get(message.method) ?? []) listener(message.params ?? {});
    });
  }
  static async connect(url: string) {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("Chrome CDP connection failed")), { once: true });
    });
    return new Cdp(socket);
  }
  call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 5000): Promise<T> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Chrome command timed out: " + method));
      }, timeoutMs);
      this.pending.set(id, message => {
        clearTimeout(timer); this.pending.delete(id);
        if (message.error) reject(new Error("Chrome command failed: " + method));
        else resolve(message.result as T);
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    const listeners = this.listeners.get(method) ?? new Set();
    listeners.add(listener); this.listeners.set(method, listeners);
    return () => listeners.delete(listener);
  }
  async evaluate<T = unknown>(expression: string, timeoutMs = 5000): Promise<T> {
    const response = await this.call<EvaluationResult>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (response.exceptionDetails) throw new Error("Browser evaluation failed");
    return response.result.value as T;
  }
  close() { this.socket.close(); }
}
async function closeChrome(chrome: ChildProcess) {
  if (chrome.pid === undefined || chrome.exitCode !== null || chrome.signalCode !== null) return;
  const exited = new Promise<void>(resolve => chrome.once("exit", () => resolve()));
  chrome.kill("SIGTERM");
  await Promise.race([exited, delay(5000)]);
  if (chrome.exitCode === null && chrome.signalCode === null) {
    chrome.kill("SIGKILL");
    await exited;
  }
}
async function openChrome(profile: string) {
  const chrome = spawn(process.env.CHROME_BIN ?? "google-chrome", [
    "--headless=new", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
    "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
  ], { stdio: "ignore" });
  let launchFailed = false;
  chrome.on("error", () => { launchFailed = true; });
  try {
    const port = await eventually(async () => {
      if (launchFailed) throw new Error("Chrome failed to launch");
      const value = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0];
      return /^\d+$/.test(value) ? value : undefined;
    }, "Chrome debugging port");
    const endpoint = await eventually(async () => {
      const targets = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json() as { type: string; webSocketDebuggerUrl: string }[];
      return targets.find(target => target.type === "page")?.webSocketDebuggerUrl;
    }, "Chrome page");
    return { chrome, browser: await Cdp.connect(endpoint) };
  } catch (cause) { await closeChrome(chrome); throw cause; }
}
async function qualify(basePath: string, installationId: string) {
  const dir = await mkdtemp(join(tmpdir(), "desk-auth-browser-"));
  let preview: Awaited<ReturnType<typeof createLocalDeskPreview>> | undefined;
  let chrome: ChildProcess | undefined;
  let cdp: Cdp | undefined;
  let now = Date.now();
  const socketPath = join(dir, "owner.sock");
  try {
    preview = await createLocalDeskPreview({ installationId, basePath, port: 0, socketPath },
      { ...localAuthPreviewPageHandlers(basePath), now: () => now, sessionCustody: { statePath: join(dir,"remembered","sessions.json"), authority: "browser-fixture" } });
    const url = preview.origin + basePath;
    const prefix = basePath === "/" ? "" : basePath;
    const authSession = prefix + "/api/auth/session";
    const launched = await openChrome(join(dir, "chrome-profile"));
    chrome = launched.chrome; cdp = launched.browser;
    const browser = cdp;
    await browser.call("Page.enable");
    const waitPage = async (state: "paired" | "unpaired") => {
      await eventually(async () => {
        const actual = await browser.evaluate("document.querySelector('[data-local-auth-status]')?.dataset.localAuthStatus");
        return actual === state ? true : undefined;
      }, state + " page");
      assert.equal(await browser.evaluate("location.href"), url);
    };
    const sessionStatus = () => browser.evaluate(`fetch(${JSON.stringify(authSession)}).then(r => r.status)`);
    const pair = async () => {
      const grant = await ownerRequest(socketPath, "pair") as { code: string; expiresAt: number; url: string };
      assert.equal(grant.url, url);
      await browser.evaluate("document.querySelector('#pairing-code').focus()");
      await browser.call("Input.insertText", { text: grant.code });
      await browser.evaluate("document.querySelector('#pairing-form button').click()");
      await waitPage("paired");
      assert.equal(await sessionStatus(), 200);
      assert.equal(await browser.evaluate("document.cookie"), "");
      assert.equal(await browser.evaluate("sessionStorage.length + localStorage.length"), 0);
      const sessions = await ownerRequest(socketPath, "sessions") as { installationId: string; sessionId: string; expiresAt: number }[];
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].installationId, installationId);
      return sessions[0];
    };
    await browser.call("Page.navigate", { url });
    await waitPage("unpaired");
    assert.equal(await sessionStatus(), 401);

    // A bad code must not navigate or leave the supplied code in the input.
    await browser.evaluate("document.querySelector('#pairing-code').focus()");
    await browser.call("Input.insertText", { text: "incorrect" });
    await browser.evaluate("document.querySelector('#pairing-form button').click()");
    await eventually(async () => (await browser.evaluate<string | undefined>("document.querySelector('#auth-message')?.textContent"))?.includes("refused") ? true : undefined, "pairing refusal");
    assert.equal(await browser.evaluate("document.querySelector('#pairing-code').value"), "");
    await waitPage("unpaired");

    const remembered = await pair();
    const port = preview.port;
    await preview.close();
    now += 9 * 60 * 60_000;
    preview = await createLocalDeskPreview({ installationId, basePath, port, socketPath },
      { ...localAuthPreviewPageHandlers(basePath), now: () => now, sessionCustody: { statePath: join(dir,"remembered","sessions.json"), authority: "browser-fixture" } });
    await browser.call("Page.reload");
    await waitPage("paired");
    assert.equal(await sessionStatus(), 200);
    assert.equal((await ownerRequest(socketPath,"sessions") as Array<{sessionId:string}>)[0].sessionId, remembered.sessionId);
    await browser.evaluate("document.querySelector('#sign-out').click()");
    await waitPage("unpaired");
    assert.equal(await sessionStatus(), 401);
    assert.deepEqual(await ownerRequest(socketPath, "sessions"), []);
    const revoked = await pair();
    await ownerRequest(socketPath, "revoke", revoked.sessionId);
    assert.equal(await sessionStatus(), 401);
    await browser.call("Page.reload");
    await waitPage("unpaired");

    const expired = await pair();
    now = expired.expiresAt + 1;
    assert.equal(await sessionStatus(), 401);
    await browser.call("Page.reload");
    await waitPage("unpaired");
    console.log("PASS: browser pairing, bad code, sign-out, re-pair, owner revocation and expiry at " + basePath);
  } finally {
    cdp?.close();
    if (chrome) await closeChrome(chrome);
    await preview?.close();
    // Chrome child processes can finish profile cleanup just after the browser exits.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

await qualify("/desk", "browser-test-default");
await qualify("/preview/local", "browser-test-alternate");

/** Exercise the packaged shared App against the real local HTTP/auth/ACP adapter
 * and Core's durable DB/receipt owner. Browser interception delays or loses a
 * response; it never fabricates server admission, history or provider output. */
async function qualifyBuiltDesk(basePath: string, width: number, managedFixture = false) {
  const fixture = await createLocalDeskCoreFixture(join(process.cwd(), "desk", "dist"));
  const start = (port = 0) => managedFixture ? fixture.startPretendManagedDesk(port, basePath) : fixture.startDesk(port, basePath);
  let desk = await start().catch(async cause => { await fixture.close(); throw cause; });
  let chrome: ChildProcess | undefined;
  let cdp: Cdp | undefined;
  const url = desk.origin + basePath, prefix = basePath === "/" ? "" : basePath;
  const sessionUrl = prefix + "/api/auth/session";
  const installationId = managedFixture ? "fixture-managed-installation" : fixture.installationId;
  const selectionKey = `desk-workstream:${installationId}`;
  let activeSessionId: string | undefined;
  const promptRequests: Array<{ operationId: string; url: string }> = [];
  const evidenceRequests: string[] = [];
  const remoteResponses: string[] = [];
  const artifactResponses: Array<{ path: string; status: number; mime: string }> = [];
  type SavedReply = { targetId: string; operation: { id: string; fingerprint: string; text: string; replyTargetId: string; fileCount: number } };
  try {
    const launched = await openChrome(join(fixture.root, "chrome-ui"));
    chrome = launched.chrome; cdp = launched.browser; const browser = cdp;
    await browser.call("Page.enable"); await browser.call("Network.enable");
    await browser.call("Emulation.setDeviceMetricsOverride", { width, height: 850, deviceScaleFactor: 1, mobile: false });
    await browser.call("Page.addScriptToEvaluateOnNewDocument", { source: `
      window.__deskCsp = [];
      document.addEventListener('securitypolicyviolation', event => window.__deskCsp.push({blocked: event.blockedURI, directive: event.effectiveDirective}));
    ` });
    browser.on("Network.requestWillBeSent", params => {
      const request = params.request as { url?: string; method?: string; headers?: Record<string, string> } | undefined;
      if (!request?.url) return;
      if (request.method === "POST" && request.url.endsWith("/prompt")) {
        const operationId = Object.entries(request.headers ?? {}).find(([k]) => k.toLowerCase() === "idempotency-key")?.[1] ?? "";
        promptRequests.push({ operationId, url: request.url });
      }
      if (request.method === "GET" && request.url.includes("/request-evidence/")) evidenceRequests.push(request.url);
    });
    browser.on("Network.responseReceived", params => {
      const response = params.response as { url?: string; status?: number; mimeType?: string } | undefined;
      if (response?.url?.startsWith("https://example.invalid/")) remoteResponses.push(response.url);
      if (response?.url?.startsWith(desk.origin + prefix + "/api/workstreams/") && response.url.includes("/artifacts/")) {
        const parsed = new URL(response.url);
        artifactResponses.push({ path: parsed.pathname + parsed.search, status: response.status ?? 0, mime: response.mimeType ?? "" });
      }
    });
    const yes = async (expression: string, description: string) => eventually(async () => await browser.evaluate<boolean>(expression) ? true : undefined, description, 45_000);
    const pairing = () => yes(managedFixture ? "!!document.querySelector('#managed-signin')" : "!!document.querySelector('#pairing-form')", "real host sign-in page");
    const sessionStatus = () => browser.evaluate<number>(`fetch(${JSON.stringify(sessionUrl)}).then(r=>r.status)`);
    const pair = async () => {
      await pairing();
      let credential: string;
      if ("issueCredential" in desk) {
        // Test-only alternate host has a distinct one-time HMAC credential
        // and signed HttpOnly session. The common App has no login bypass.
        credential = desk.issueCredential();
        await browser.evaluate("document.querySelector('#managed-credential').focus()");
        await browser.call("Input.insertText", { text: credential });
        await browser.evaluate("document.querySelector('#managed-signin button').click()");
      } else {
        const grant = await ownerRequest(fixture.ownerSocket, "pair") as { code: string; url: string };
        assert.equal(grant.url, url); credential = grant.code;
        await browser.evaluate("document.querySelector('#pairing-code').focus()");
        await browser.call("Input.insertText", { text: credential });
        await browser.evaluate("document.querySelector('#pairing-form button').click()");
      }
      await yes("!!document.querySelector('.desk-main') && !!document.querySelector('#prompt-box')", "actual authenticated built Desk");
      assert.equal(await browser.evaluate("location.href"), url);
      assert.equal(await sessionStatus(), 200);
      assert.equal(await browser.evaluate("document.cookie"), "");
      assert.equal(await browser.evaluate(`Object.values(localStorage).concat(Object.values(sessionStorage)).some(value=>value.includes(${JSON.stringify(credential)}))`), false);
      assert.equal(await browser.evaluate("document.querySelector('#root').dataset.installationId"), installationId);
      if ("issueCredential" in desk) {
        const session = await browser.evaluate<{ sessionId: string }>(`fetch(${JSON.stringify(sessionUrl)}).then(r=>r.json())`);
        assert.match(session.sessionId, /^[a-f0-9]{64}$/); activeSessionId = session.sessionId;
      } else {
        const sessions = await ownerRequest(fixture.ownerSocket, "sessions") as { installationId: string; sessionId: string }[];
        assert.equal(sessions.length, 1); assert.equal(sessions[0].installationId, installationId); activeSessionId = sessions[0].sessionId;
      }
    };
    const type = async (text: string) => {
      await browser.evaluate("document.querySelector('#prompt-box').focus()");
      await browser.call("Input.insertText", { text });
      await yes(`document.querySelector('#prompt-box').value === ${JSON.stringify(text)}`, "exact typed draft");
    };
    const send = async () => {
      await yes("!!document.querySelector('.send-button:not(:disabled)')", "enabled Send");
      await browser.evaluate("document.querySelector('.send-button').click()");
    };
    const answer = (marker: string) => yes(`Array.from(document.querySelectorAll('.message-agent')).some(row=>row.textContent.includes(${JSON.stringify(marker)}) && row.querySelector('.message-reply'))`, "retained answer with reply target");
    const selectReply = async (marker: string) => {
      await browser.evaluate(`Array.from(document.querySelectorAll('.message-agent')).find(row=>row.textContent.includes(${JSON.stringify(marker)}) && row.querySelector('.message-reply')).querySelector('.message-reply').click()`);
      await yes("!!document.querySelector('.reply-draft')", "actual reply composer");
    };
    const selected = async () => eventually(async () => (await browser.evaluate<string | null>(`localStorage.getItem(${JSON.stringify(selectionKey)})`)) || undefined, "selected Workstream identity");
    const storageKey = (id: string) => `desk-draft:${installationId}:${id}:reply`;
    const draftKey = (id: string) => `desk-draft:${installationId}:${id}`;
    const savedReply = (id: string) => browser.evaluate<SavedReply | null>(`JSON.parse(localStorage.getItem(${JSON.stringify(storageKey(id))}) || 'null')`);
    const evidence = (id: string, operationId: string, targetId: string) => browser.evaluate<{ operationId: string; admission: string }>(
      `fetch(${JSON.stringify(prefix + "/api/workstreams/" + encodeURIComponent(id) + "/request-evidence/" + encodeURIComponent(operationId) + "?replyTarget=" + encodeURIComponent(targetId))}).then(r=>r.json())`, 30_000);
    const pause = async (pattern: string, stage: "Request" | "Response") => {
      let requestId: string | undefined;
      const remove = browser.on("Fetch.requestPaused", params => { if (typeof params.requestId === "string") requestId = params.requestId; });
      await browser.call("Fetch.enable", { patterns: [{ urlPattern: pattern, requestStage: stage }] });
      return { wait: () => eventually(async () => requestId, "paused actual browser request"), close: async () => { remove(); await browser.call("Fetch.disable"); } };
    };
    const seedUnknown = async (id: string, op: string, target: string, text: string) => {
      const record: SavedReply = { targetId: target, operation: { id: op, fingerprint: JSON.stringify([text, [], null, target]), text, replyTargetId: target, fileCount: 0 } };
      await browser.evaluate(`localStorage.setItem(${JSON.stringify(storageKey(id))},${JSON.stringify(JSON.stringify(record))});localStorage.setItem(${JSON.stringify(draftKey(id))},${JSON.stringify(text)});localStorage.setItem(${JSON.stringify(selectionKey)},${JSON.stringify(id)})`);
    };
    const providerUserCount = async (marker: string) => {
      const sessions = JSON.parse(await readFile(fixture.providerStore, "utf8")) as Array<[string, { history: Array<{ role: string; text: string }> }]>;
      return sessions.flatMap(([, session]) => session.history).filter(turn => turn.role === "user" && turn.text.includes(marker)).length;
    };

    await browser.call("Page.navigate", { url }); await pairing(); assert.equal(await sessionStatus(), 401); await pair();
    const first = "DESK_FIXTURE_ARTIFACT browser-first " + width;
    await type(first + " ![remote tracker](https://example.invalid/pixel.png)"); await send(); await answer(first);
    const workstreamId = await selected();
    await yes("Array.from(document.querySelectorAll('.image-fallback')).some(node=>node.getAttribute('aria-label')==='remote tracker')", "blocked tracker fallback");
    assert.equal(await browser.evaluate("window.__deskCsp.some(event=>event.directive==='img-src' && event.blocked.startsWith('https://example.invalid/'))"), true);
    assert.deepEqual(remoteResponses, []);
    try {
      // The reader intentionally does not chase a growing answer. Bring the
      // real lazy preview into the scroll viewport as a reader would; do not
      // force eager loading or bypass the authenticated image URL.
      await yes("Array.from(document.querySelectorAll('.desk-artifact-image img')).some(img=>img.alt==='fixture-image.png')", "retained private artifact card");
      await browser.evaluate("Array.from(document.querySelectorAll('.desk-artifact-image img')).find(img=>img.alt==='fixture-image.png').closest('.desk-artifact').scrollIntoView({block:'center',inline:'nearest'})");
      await yes("(()=>{const card=Array.from(document.querySelectorAll('.desk-artifact-image img')).find(img=>img.alt==='fixture-image.png')?.closest('.desk-artifact');const scroll=document.querySelector('.chat-scroll');if(!card||!scroll)return false;const r=card.getBoundingClientRect(),v=scroll.getBoundingClientRect();return r.bottom>v.top&&r.top<v.bottom&&r.bottom>0&&r.top<innerHeight})()", "private artifact card brought into visible chat viewport");
      await yes("Array.from(document.querySelectorAll('.desk-artifact-image img')).some(img=>img.alt==='fixture-image.png' && img.naturalWidth>0)", "authorized local artifact image rendered");
    } catch (cause) {
      // Diagnostics only on failure: report the authorized fixture inventory and
      // rendered card/image state, never browser credentials or prompt text.
      const state = await browser.evaluate(`({cards:Array.from(document.querySelectorAll('.desk-artifact')).map(card=>card.textContent),images:Array.from(document.querySelectorAll('.desk-artifact img')).map(img=>({name:img.alt,complete:img.complete,width:img.naturalWidth,rect:img.getBoundingClientRect().toJSON()})),scroll:document.querySelector('.chat-scroll')?.getBoundingClientRect().toJSON(),csp:window.__deskCsp.filter(event=>event.directive==='img-src')})`).catch(() => null);
      const inventory = await browser.evaluate(`fetch(${JSON.stringify(prefix + "/api/workstreams/" + encodeURIComponent(workstreamId) + "/artifacts")}).then(async r=>({status:r.status,artifacts:(await r.json()).artifacts?.map(a=>({name:a.name,mime:a.mimeType,size:a.size,availability:a.availability}))}))`, 30_000).catch(() => null);
      throw new Error("Private artifact preview not rendered: " + JSON.stringify({ state, inventory, responses: artifactResponses }), { cause });
    }
    const previewUrl = await browser.evaluate<string>("Array.from(document.querySelectorAll('.desk-artifact-image img')).find(img=>img.alt==='fixture-image.png').src");
    assert.equal(new URL(previewUrl).origin, desk.origin);
    assert.ok(new URL(previewUrl).pathname.startsWith(prefix + "/api/workstreams/"));
    assert.equal(new URL(previewUrl).search, "?preview=1");
    const previewProof = await browser.evaluate<{ status: number; mime: string; bytes: number[] }>(`fetch(${JSON.stringify(previewUrl)},{cache:'no-store',redirect:'error'}).then(async r=>({status:r.status,mime:r.headers.get('content-type'),bytes:Array.from(new Uint8Array(await r.arrayBuffer()))}))`, 30_000);
    assert.equal(previewProof.status, 200); assert.equal(previewProof.mime.split(";")[0], "image/png");
    const previewBytes = Buffer.from(previewProof.bytes);
    assert.equal(previewBytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    const downloadDir = join(fixture.root, "downloads"); await mkdir(downloadDir);
    await browser.call("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDir });
    await browser.evaluate("document.querySelector('.desk-artifact-image').click()");
    const downloaded = await eventually(async () => await readFile(join(downloadDir, "fixture-image.png")), "verified attachment download");
    assert.deepEqual(downloaded, previewBytes); // the actual authorized download is the same image bytes

    // Lose the actual admission response after the independent fake native Run
    // has started. The browser retains the exact submitted reply evidence.
    await selectReply(first);
    const firstTarget = (await savedReply(workstreamId))!.targetId;
    const heldText = "WAIT_FOR_RELEASE browser-reply " + width;
    await type(heldText);
    const pendingResponse = await pause("*/api/workstreams/*/prompt", "Response");
    await send(); await pendingResponse.wait();
    await eventually(async () => await readFile(fixture.started, "utf8") === "started" ? true : undefined, "independent native Run started");
    const held = await savedReply(workstreamId);
    assert.ok(held?.operation); assert.equal(held.operation.replyTargetId, firstTarget); assert.equal(held.operation.text, heldText);
    assert.equal(promptRequests.filter(p => p.operationId === held.operation.id).length, 1);
    const port = desk.port;
    await browser.call("Page.navigate", { url: "about:blank" }); await pendingResponse.close();
    await desk.close(); desk = await start(port);
    await browser.call("Page.navigate", { url });
    if (managedFixture) await pair();
    else { await yes("!!document.querySelector('.desk-main') && !!document.querySelector('#prompt-box')", "remembered local Desk after restart"); assert.equal(await sessionStatus(), 200); }
    assert.deepEqual(await evidence(workstreamId, held.operation.id, firstTarget), { operationId: held.operation.id, admission: "accepted" });
    await eventually(async () => (await savedReply(workstreamId))?.operation ? undefined : true, "exact accepted reply retires saved operation after restart");
    await writeFile(fixture.release, "continue"); await answer(heldText);
    assert.equal(await providerUserCount(heldText), 1);
    assert.equal(promptRequests.filter(p => p.operationId === held.operation.id).length, 1);
    await selectReply(heldText); const differentTarget = (await savedReply(workstreamId))!.targetId;
    assert.notEqual(differentTarget, firstTarget);

    // Same real operation ID but another real target is not evidence. Prove
    // that even cold Send cannot create the early-send replay slot.
    const uncertainText = "browser explicitly new reply " + width;
    await seedUnknown(workstreamId, held.operation.id, differentTarget, uncertainText);
    const cold = await pause(desk.origin + prefix + "/api/workstreams?includeArchived=false", "Response");
    await browser.call("Page.reload"); const coldRequest = await cold.wait();
    await yes(`document.querySelector('#prompt-box')?.value===${JSON.stringify(uncertainText)}`, "hydrated cold reply draft");
    const beforeUnknown = promptRequests.length; await send();
    assert.equal(await browser.evaluate("!!document.querySelector('.pending-send-notice')"), false);
    assert.equal(promptRequests.length, beforeUnknown);
    await browser.call("Fetch.continueRequest", { requestId: coldRequest }); await cold.close();
    await yes("!!document.querySelector('.reply-outcome-warning')", "uncertain reply warning after actual history readback");
    assert.deepEqual(await evidence(workstreamId, held.operation.id, differentTarget), { operationId: held.operation.id, admission: "unknown" });
    assert.equal((await savedReply(workstreamId))?.operation.id, held.operation.id);
    // Removing the quote must not bypass the held operation.
    await browser.evaluate("document.querySelector('[aria-label=\"Remove reply\"]').click()"); await send();
    assert.equal(promptRequests.length, beforeUnknown);
    const absent = randomUUID();
    await seedUnknown(workstreamId, absent, differentTarget, uncertainText); await browser.call("Page.reload");
    await yes("!!document.querySelector('.reply-outcome-warning')", "missing retained receipt warning");
    assert.deepEqual(await evidence(workstreamId, absent, differentTarget), { operationId: absent, admission: "unknown" });
    assert.equal((await savedReply(workstreamId))?.operation.id, absent);
    await yes("Array.from(document.querySelectorAll('button')).some(b=>b.textContent==='Send again as new request' && !b.disabled)", "explicit owner new-request action");
    const removeDialogListener = browser.on("Page.javascriptDialogOpening", () => { void browser.call("Page.handleJavaScriptDialog", { accept: true }); });
    await browser.evaluate("Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Send again as new request').click()");
    removeDialogListener(); await answer(uncertainText);
    assert.equal(promptRequests.length, beforeUnknown + 1);
    assert.match(promptRequests.at(-1)!.operationId, /^[a-f0-9-]{36}$/);
    assert.notEqual(promptRequests.at(-1)!.operationId, absent); assert.notEqual(promptRequests.at(-1)!.operationId, held.operation.id);
    assert.equal(await providerUserCount(uncertainText), 1);
    assert.ok(evidenceRequests.some(request => request.includes("/request-evidence/" + held.operation.id)));
    assert.ok(evidenceRequests.some(request => request.includes("/request-evidence/" + absent)));

    // Revoke while an actual accepted Run is still waiting independently.
    await unlink(fixture.started); await unlink(fixture.release);
    const revokedRun = "WAIT_FOR_RELEASE browser-revoked " + width;
    await type(revokedRun); await send();
    await eventually(async () => await readFile(fixture.started, "utf8") === "started" ? true : undefined, "Run before owner revocation");
    assert.ok(activeSessionId);
    if ("revoke" in desk) desk.revoke(activeSessionId);
    else await ownerRequest(fixture.ownerSocket, "revoke", activeSessionId);
    assert.equal(await sessionStatus(), 401);
    await pairing(); await writeFile(fixture.release, "continue"); await pair(); await answer(revokedRun);
    assert.equal(await providerUserCount(revokedRun), 1);

    // The already-qualified Send path creates implicitly. Also exercise the
    // explicitly named Workstream controls once on the actual local browser.
    if (!managedFixture && width === 1280) {
      const openWorkstreams = async () => {
        await browser.evaluate("document.querySelector('.workstream-switcher-trigger').click()");
        await yes("!!document.querySelector('.workstream-switcher-list')", "Workstream selector");
      };
      await openWorkstreams();
      await browser.evaluate("document.querySelector('.workstream-switcher-add').click()");
      await yes("!!document.querySelector('[aria-label=\"Name this Workstream\"] input')", "explicit Workstream name dialog");
      await browser.evaluate("document.querySelector('[aria-label=\"Name this Workstream\"] input').focus()");
      await browser.call("Input.insertText",{text:"Browser control check"});
      await browser.evaluate("document.querySelector('[aria-label=\"Name this Workstream\"] button[type=submit]').click()");
      await yes("document.querySelector('.workstream-switcher-name')?.textContent==='Browser control check'", "explicitly named Workstream selected");
      const createdId=await eventually(async()=>{const id=await selected();return id!==workstreamId?id:undefined}, "new selected Workstream identity");
      await openWorkstreams();
      await browser.evaluate("document.querySelector('[aria-label=\"Actions for Browser control check\"]').click()");
      await yes("!!document.querySelector('.workstream-row-actions')", "Workstream actions");
      await browser.evaluate("Array.from(document.querySelectorAll('.workstream-row-actions button')).find(b=>b.textContent==='Rename').click()");
      await yes("!!document.querySelector('[aria-label=\"Rename Workstream\"] input')", "rename Workstream dialog");
      await browser.evaluate("document.querySelector('[aria-label=\"Rename Workstream\"] input').select()");
      await browser.call("Input.insertText",{text:"Browser control renamed"});
      await browser.evaluate("document.querySelector('[aria-label=\"Rename Workstream\"] button[type=submit]').click()");
      await yes("document.querySelector('.workstream-switcher-name')?.textContent==='Browser control renamed'", "renamed Workstream selected");
      const titles=await browser.evaluate<Array<{id:string;title:string}>>(`fetch(${JSON.stringify(prefix+"/api/workstreams")}).then(r=>r.json()).then(d=>d.workstreams)`);
      assert.ok(titles.some(item=>item.id===createdId && item.title==="Browser control renamed"));
      assert.ok(titles.some(item=>item.id===workstreamId));
    }

    // A failed sign-out request never reports success; retry uses actual host
    // authority and returns to pairing, without exposing the session cookie.
    await browser.evaluate("document.querySelector('[aria-label=\"Open settings\"]').click()");
    await yes("Array.from(document.querySelectorAll('.settings-link')).some(b=>b.textContent.includes('Settings'))", "local Settings link");
    await browser.evaluate("Array.from(document.querySelectorAll('.settings-link')).find(b=>b.textContent.includes('Settings')).click()");
    const signout = "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Sign out'))";
    await yes(`!!(${signout})`, "local Sign out action");
    const refused = await pause("*/api/auth/sign-out", "Request");
    await browser.evaluate(`(${signout}).click()`); const requestId = await refused.wait();
    await yes("Array.from(document.querySelectorAll('button')).some(b=>b.textContent.includes('Signing out') && b.disabled)", "one in-flight sign-out");
    await browser.call("Fetch.failRequest", { requestId, errorReason: "Failed" }); await refused.close();
    await yes("Array.from(document.querySelectorAll('[role=alert]')).some(p=>p.textContent.includes('Sign-out could not be confirmed'))", "truthful failed sign-out");
    assert.equal(await sessionStatus(), 200); await browser.evaluate(`(${signout}).click()`); await pairing();
    assert.equal(await sessionStatus(), 401);
    if (!managedFixture) assert.deepEqual(await ownerRequest(fixture.ownerSocket, "sessions"), []);
    console.log(`PASS: built Desk ${managedFixture ? "pretend managed" : "local"} ${basePath} ${width}: real authenticated Core Send/reply; restart, exact receipt and no replay; unknown/cold/explicit fresh request; CSP/private artifact; open-Run revocation and sign-out`);
  } finally {
    cdp?.close(); if (chrome) await closeChrome(chrome); await fixture.close();
  }
}

await qualifyBuiltDesk("/", 390);
await qualifyBuiltDesk("/preview/local", 1280);
await qualifyBuiltDesk("/managed/desk", 1280, true);
