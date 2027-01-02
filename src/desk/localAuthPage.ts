import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { LocalDeskAccess } from "./localAuth.js";

const escapeAttribute = (value: string) => value.replace(/[&<>"']/g, character =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&#34;", "'": "&#39;" })[character]!);
const prefix = (basePath: string) => basePath === "/" ? "" : basePath;

function page(title: string, body: string, script: string) {
  const nonce = randomBytes(24).toString("base64");
  return {
    html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title></head><body>${body}<script nonce="${nonce}">"use strict";
${script}
</script></body></html>`,
    csp: `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  };
}
function sendPage(res: ServerResponse, rendered: ReturnType<typeof page>): void {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": rendered.csp,
    "Cache-Control": "no-store",
  });
  res.end(rendered.html);
}

export function renderLocalPairingPage(basePath: string) {
  return page("Pair local Desk", `<main data-local-auth-status="unpaired">
<h1>Pair this browser</h1>
<p>Run the local Desk owner pairing command in a terminal, then enter the one-time code. The code expires in five minutes.</p>
<form id="pairing-form" method="post" data-auth-href="${escapeAttribute(prefix(basePath) + "/api/auth/pair")}" data-return-href="${escapeAttribute(basePath)}">
<label for="pairing-code">Pairing code</label>
<input id="pairing-code" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" required maxlength="64">
<button type="submit">Pair browser</button>
</form><p id="auth-message" role="status" aria-live="polite"></p>
<noscript>JavaScript is required for secure pairing.</noscript>
</main>`, `const form = document.getElementById("pairing-form");
const code = document.getElementById("pairing-code");
const message = document.getElementById("auth-message");
const button = form.querySelector("button");
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  button.disabled = true;
  message.textContent = "";
  try {
    const response = await fetch(form.dataset.authHref, {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Desk-Request": "1" },
      body: JSON.stringify({ code: code.value })
    });
    code.value = "";
    if (!response.ok) throw new Error("Pairing refused");
    location.replace(form.dataset.returnHref);
  } catch {
    code.value = "";
    message.textContent = "Pairing was refused. Request a new code and try again.";
    button.disabled = false;
  }
});`);
}

export function localPairingHandler(basePath: string) {
  return (_req: IncomingMessage, res: ServerResponse) => sendPage(res, renderLocalPairingPage(basePath));
}

// Only for the auth preview command. The actual standalone Desk will supply
// the shared authenticated UI handler, not extend this placeholder.
function renderAuthenticatedPreview(basePath: string) {
  return page("Local Desk authentication preview", `<main data-local-auth-status="paired">
<h1>Browser paired</h1>
<p>This authentication preview is not yet a conversation Desk.</p>
<button id="sign-out" data-auth-href="${escapeAttribute(prefix(basePath) + "/api/auth/sign-out")}" data-return-href="${escapeAttribute(basePath)}">Sign out</button>
<p id="auth-message" role="status" aria-live="polite"></p>
</main>`, `const button = document.getElementById("sign-out");
const message = document.getElementById("auth-message");
button.addEventListener("click", async () => {
  button.disabled = true;
  try {
    const response = await fetch(button.dataset.authHref, {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Desk-Request": "1" }, body: "{}"
    });
    if (!response.ok && response.status !== 401) throw new Error("Sign out refused");
    location.replace(button.dataset.returnHref);
  } catch {
    message.textContent = "Sign out failed. Please try again.";
    button.disabled = false;
  }
});`);
}
export function localAuthPreviewPageHandlers(basePath: string) {
  return {
    pairingHandler: localPairingHandler(basePath),
    authenticatedHandler(req: IncomingMessage, res: ServerResponse, access: LocalDeskAccess) {
      if (req.method === "GET" && req.url?.split("?")[0] === basePath && access.allows(req)) {
        sendPage(res, renderAuthenticatedPreview(basePath));
      } else {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Not found" }));
      }
    },
  };
}
