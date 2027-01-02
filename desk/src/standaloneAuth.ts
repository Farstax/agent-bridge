export type StandaloneDeskPage = { installationId: string; apiBaseHref: string };

function isLocalBase(path: unknown): path is string {
  return typeof path === "string" && /^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(path);
}

/** The authenticated host supplies these inert attributes. There is no preview fallback. */
export function parseStandaloneDeskPage(
  attributes: { installationId?: string; apiBase?: string },
  pathname: string,
): StandaloneDeskPage | null {
  const { installationId, apiBase } = attributes;
  if (!installationId || !/^[A-Za-z0-9_-]{1,128}$/.test(installationId) ||
      !isLocalBase(apiBase) || pathname !== apiBase) return null;
  return { installationId, apiBaseHref: apiBase };
}

/** Server authority decides sign-out; stale or ambiguous success is never invented. */
export async function confirmStandaloneSignOut(apiPrefix: string): Promise<void> {
  // The caller has normalized a validated root to the internal empty prefix.
  if (apiPrefix === "" || (apiPrefix !== "/" && isLocalBase(apiPrefix))) {
    try {
      const response = await fetch(`${apiPrefix}/api/auth/sign-out`, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: { "Content-Type": "application/json", "X-Desk-Request": "1" },
        body: "{}",
      });
      if (!response.redirected && response.status === 401) return;
      if (!response.redirected && response.status === 200) {
        const body: unknown = await response.json().catch(() => null);
        if (body && typeof body === "object" && "signedOut" in body && body.signedOut === true) return;
      }
    } catch { /* No response or a transport error is not sign-out confirmation. */ }
  }
  throw new Error("Sign-out could not be confirmed. Try again.");
}
