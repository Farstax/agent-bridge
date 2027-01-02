import { describe, expect, it } from "vitest";
import { renderLocalPairingPage } from "../src/desk/localAuthPage.js";

describe("native standalone Desk pairing page", () => {
  it("renders a password form with an exact configured same-origin route and nonce-only script", () => {
    const { html, csp } = renderLocalPairingPage("/another/desk");
    expect(html).toContain('data-auth-href="/another/desk/api/auth/pair"');
    expect(html).toContain('data-return-href="/another/desk"');
    expect(html).toContain('<input id="pairing-code" type="password"');
    expect(html).toContain('method="post"');
    expect(html).not.toContain('name="code"');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("form-action 'none'");
    const nonce = csp.match(/script-src 'nonce-([^']+)'/)?.[1];
    expect(nonce).toBeTruthy();
    expect(html).toContain('nonce="' + nonce + '"');
    expect(renderLocalPairingPage("/another/desk").csp).not.toBe(csp);
  });
  it("supports a root base and safely escapes attributes", () => {
    expect(renderLocalPairingPage("/").html).toContain('data-auth-href="/api/auth/pair"');
    const html = renderLocalPairingPage('/x"><script>').html;
    expect(html).toContain("&#34;&gt;&lt;script&gt;");
    expect(html).not.toContain('/x"><script>');
  });
});
