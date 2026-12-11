import { describe, expect, it } from "vitest";
import { renderOAuthPopupPage } from "../src/lib/oauth-popup.js";

function execute(
  returnTo: string,
  options: { ok?: boolean; opener?: boolean; name?: string; standalone?: boolean } = {},
) {
  const html = renderOAuthPopupPage({
    ok: options.ok ?? true,
    provider: "instagram",
    connectionId: "synthetic",
    returnTo,
    standalone: options.standalone ?? false,
    ...(options.ok === false ? { message: "Denied" } : {}),
  });
  const script = html.slice(html.indexOf("<script>") + 8, html.indexOf("</script>"));
  const calls: string[] = [];
  const elements: Record<string, { textContent: string; hidden: boolean }> = {
    hint: { textContent: "", hidden: false },
    "chain-actions": { textContent: "", hidden: true },
  };
  new Function("window", "document", "localStorage", "setTimeout", script)(
    {
      opener: options.opener ? { postMessage() { calls.push("notify"); } } : null,
      name: options.name ?? "",
      location: {
        origin: "https://socialfanout.com",
        replace(url: string) { calls.push(`redirect ${url.split("?")[0]}`); },
      },
      close() { calls.push("close"); },
    },
    { getElementById: (id: string) => elements[id] },
    { setItem() { calls.push("stored"); } },
    (fn: () => void) => fn(),
  );
  return { calls, html, elements };
}

describe("OAuth popup completion", () => {
  it("closes a popup the provider isolated from the dashboard instead of loading a second dashboard", () => {
    // Facebook and Instagram clear window.opener and window.name.
    expect(execute("/dashboard?oauthPopup=1").calls).toEqual(["stored", "close"]);
  });

  it("still recognizes popups by opener or window name", () => {
    expect(execute("/dashboard", { opener: true }).calls).toEqual(["stored", "notify", "close"]);
    expect(execute("/dashboard", { name: "oauth_twitter" }).calls).toEqual(["stored", "close"]);
  });

  it("redirects a normal tab back to its return path", () => {
    expect(execute("/dashboard").calls).toEqual(["stored", "redirect /dashboard"]);
  });

  it("continues a multi-step setup server-side in the same window after a success", () => {
    const page = execute("/dashboard?oauthPopup=1&oauthChain=1");
    expect(page.calls).toEqual(["stored", "redirect /v1/oauth/chain/next"]);
    expect(page.html).toContain("Continuing to the next connection");
  });

  it("stops on a failed step and offers to continue or close", () => {
    const page = execute("/dashboard?oauthPopup=1&oauthChain=1", { ok: false });
    expect(page.calls).toEqual(["stored"]);
    expect(page.elements["chain-actions"]?.hidden).toBe(false);
    expect(page.html).toContain('href="/v1/oauth/chain/next"');
  });

  it("retains the exact setup ID in results and next-step navigation", () => {
    const id = "chain_" + "a".repeat(32);
    const page = execute(`/dashboard?oauthPopup=1&oauthChain=1&oauthChainId=${id}`);
    expect(page.html).toContain(`"chainId":"${id}"`);
    expect(page.html).toContain(`/v1/oauth/chain/next?chainId=${id}`);
    const denied = execute(`/dashboard?oauthPopup=1&oauthChain=1&oauthChainId=${id}`, { ok: false });
    expect(denied.html).toContain(`href="/v1/oauth/chain/next?chainId=${id}"`);
  });

  it("leaves delegated handoffs in place", () => {
    expect(execute("/dashboard?oauthPopup=1&oauthChain=1", { standalone: true }).calls).toEqual(["stored"]);
  });
});
