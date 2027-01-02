import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalDeskPreview, ownerRequest } from "../src/desk/localAuth.js";
import { localAuthPreviewPageHandlers } from "../src/desk/localAuthPage.js";

async function eventually<T>(probe: () => Promise<T | undefined>, description: string): Promise<T> {
  const until = Date.now() + 15_000;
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
interface CdpResponse { id: number; error?: unknown; result?: unknown }
interface EvaluationResult { exceptionDetails?: unknown; result: { value?: unknown } }
class Cdp {
  private id = 0;
  private pending = new Map<number, (message: CdpResponse) => void>();
  private constructor(private socket: WebSocket) {
    socket.addEventListener("message", event => {
      const message = JSON.parse(String(event.data)) as CdpResponse;
      this.pending.get(message.id)?.(message);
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
  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Chrome command timed out: " + method));
      }, 5000);
      this.pending.set(id, message => {
        clearTimeout(timer); this.pending.delete(id);
        if (message.error) reject(new Error("Chrome command failed: " + method));
        else resolve(message.result as T);
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate<T = unknown>(expression: string): Promise<T> {
    const response = await this.call<EvaluationResult>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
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
async function qualify(basePath: string, installationId: string) {
  const dir = await mkdtemp(join(tmpdir(), "desk-auth-browser-"));
  let preview: Awaited<ReturnType<typeof createLocalDeskPreview>> | undefined;
  let chrome: ChildProcess | undefined;
  let cdp: Cdp | undefined;
  let now = Date.now();
  const socketPath = join(dir, "owner.sock");
  try {
    preview = await createLocalDeskPreview({ installationId, basePath, port: 0, socketPath },
      { ...localAuthPreviewPageHandlers(basePath), now: () => now });
    const url = preview.origin + basePath;
    const prefix = basePath === "/" ? "" : basePath;
    const authSession = prefix + "/api/auth/session";
    const profile = join(dir, "chrome-profile");
    chrome = spawn(process.env.CHROME_BIN ?? "google-chrome", [
      "--headless=new", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
      "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
    ], { stdio: "ignore" });
    let launchFailed = false;
    chrome.on("error", () => { launchFailed = true; });
    const port = await eventually(async () => {
      if (launchFailed) throw new Error("Chrome failed to launch");
      const value = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0];
      return /^\d+$/.test(value) ? value : undefined;
    }, "Chrome debugging port");
    const endpoint = await eventually(async () => {
      const targets = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json() as { type: string; webSocketDebuggerUrl: string }[];
      return targets.find(target => target.type === "page")?.webSocketDebuggerUrl;
    }, "Chrome page");
    cdp = await Cdp.connect(endpoint);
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

    await pair();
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
