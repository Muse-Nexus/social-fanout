import { safeOAuthReturnTo } from "./oauth-return-to.js";
import type { Response } from "express";
import { BRAND } from "./brand.js";

export interface OAuthPopupResult {
  ok: boolean;
  provider?: string;
  connectionId?: string;
  /** Correlates one stored reconnect attempt; never a credential or full state. */
  oauthAttemptId?: string;
  /** Meta-only correlation receipt; separate to preserve older generic clients. */
  metaAttemptId?: string;
  message?: string;
  /** Delegated handoffs finish in-place instead of redirecting invitees into the owner's dashboard. */
  standalone?: boolean;
  /** Same-origin path to land on when the callback is NOT running in a popup. */
  returnTo?: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function providerLabel(provider: string | undefined): string {
  if (!provider) return "Account";
  const labels: Record<string, string> = {
    meta: "Facebook Pages",
    facebook: "Facebook",
    instagram: "Instagram",
    threads: "Threads",
    twitter: "X / Twitter",
    x: "X / Twitter",
    linkedin: "LinkedIn",
    youtube: "YouTube",
    google: "Google",
    tiktok: "TikTok",
    pinterest: "Pinterest",
    discord: "Discord",
    reddit: "Reddit",
    bluesky: "Bluesky",
    instagram_comments: "Instagram Comments",
    instagram_messages: "Instagram Messages",
    facebook_comments: "Facebook Comments",
    facebook_messages: "Facebook Messenger",
    tiktok_comments: "TikTok Comments",
    "linkedin-pages": "LinkedIn Pages",
  };
  return labels[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1);
}

/**
 * Markers the dashboard adds to a popup's return path. `oauthPopup=1` says the
 * callback is running in a popup; `oauthChain=1` says more setup steps follow
 * in the same window.
 */
export function oauthReturnMarkers(returnTo: string | undefined): {
  popup: boolean;
  chain: boolean;
  chainId?: string;
} {
  const url = new URL(safeOAuthReturnTo(returnTo) ?? "/dashboard", "https://callback.invalid");
  return {
    popup: url.searchParams.get("oauthPopup") === "1",
    chain: url.searchParams.get("oauthChain") === "1",
    chainId: isOAuthChainId(url.searchParams.get("oauthChainId")) ? url.searchParams.get("oauthChainId")! : undefined,
  };
}

/** Public correlation ID only, never a provider credential or authorization. */
export function isOAuthChainId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{22,64}$/.test(value);
}

function fallbackRedirect(result: OAuthPopupResult): string {
  const returnTo = result.returnTo;
  const safeReturn =
    safeOAuthReturnTo(returnTo) ?? "/dashboard";
  if (safeReturn === "/integrations/musa/return") {
    return `${safeReturn}?${result.ok ? "connected=1" : "oauth_error=not_completed"}`;
  }
  const sep = safeReturn.includes("?") ? "&" : "?";
  const params = new URLSearchParams();
  if (result.oauthAttemptId) params.set("oauthAttemptId", result.oauthAttemptId);
  if (result.metaAttemptId) params.set("metaAttemptId", result.metaAttemptId);
  if (result.ok) {
    params.set("connected", result.provider ?? "provider");
    if (result.connectionId) params.set("connectionId", result.connectionId);
  } else {
    params.set("oauth_error", result.message ?? "Connection failed");
    if (result.provider) params.set("provider", result.provider);
  }
  return `${safeReturn}${sep}${params.toString()}`;
}

export function renderOAuthPopupPage(result: OAuthPopupResult): string {
  const payload = {
    type: "social-publisher:oauth-result",
    ok: result.ok,
    provider: result.provider ?? "provider",
    connectionId: result.connectionId,
    oauthAttemptId: result.oauthAttemptId,
    metaAttemptId: result.metaAttemptId,
    chainId: oauthReturnMarkers(result.returnTo).chainId,
    message: result.message,
  };
  // <-escape so provider-supplied error text cannot break out of the
  // inline <script> block.
  const payloadJson = JSON.stringify(payload).replace(/</g, "\\u003c");
  const redirectJson = JSON.stringify(fallbackRedirect(result)).replace(
    /</g,
    "\\u003c",
  );
  const heading = result.ok
    ? `${providerLabel(result.provider)} connected`
    : "Connection failed";
  const detail = result.ok
    ? oauthReturnMarkers(result.returnTo).chain && !result.standalone
      ? "Continuing to the next connection…"
      : result.standalone
      ? "This account is connected. You can close this window."
      : "Finishing up…"
    : (result.message ?? "Something went wrong while connecting.");
  const standaloneJson = JSON.stringify(Boolean(result.standalone));
  const markers = oauthReturnMarkers(result.returnTo);
  // A multi-step setup continues server-side in this same window, so it never
  // depends on window.opener surviving a provider's opener isolation.
  const continueChain = !result.standalone && markers.chain;
  const chainNext = "/v1/oauth/chain/next" + (markers.chainId ? "?chainId=" + encodeURIComponent(markers.chainId) : "");


  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(heading)} — ${escapeHtml(BRAND.name)}</title>
<style>
*{box-sizing:border-box}body{font:400 15px/1.7 system-ui,-apple-system,sans-serif;background:#000000;color:#DFDEDC;min-height:100vh;margin:0;padding:24px;color-scheme:dark}main{max-width:520px;margin:12vh auto}h1{font-size:26px;font-weight:400;line-height:1.3;margin:0 0 16px;letter-spacing:-.02em}p{color:#A6A7A2;font-size:14px;overflow-wrap:anywhere}button,a{font:inherit}button{background:#00ACAC;color:#000000;border:1px solid #00ACAC;border-radius:100px;padding:12px 22px;min-height:44px;cursor:pointer}a{color:#DFDEDC;text-underline-offset:5px}button:hover{background:#DFDEDC;border-color:#DFDEDC}:where(a,button):focus-visible{outline:3px solid #00ACAC;outline-offset:4px}button:focus-visible{outline-color:#DFDEDC}.detail{overflow-wrap:anywhere}.inked-handoff-wordmark{display:flex;align-items:center;gap:9px;font-size:20px;font-weight:400;letter-spacing:.01em;margin-bottom:36px;color:#DFDEDC}.inked-handoff-wordmark svg{flex:none}[hidden]{display:none!important}@media(max-width:480px){main{margin:8vh auto}h1{font-size:23px}}@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
body{display:grid;place-items:center}main{text-align:center;width:100%;margin:0;padding:24px}.inked-handoff-wordmark{justify-content:center}
</style>
</head>
<body>
<main>
<div class="inked-handoff-wordmark" role="img" aria-label="Social Fanout"><svg viewBox="0 0 234 48" width="195" height="40" aria-hidden="true" focusable="false"><g fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 24h7c5 0 6-13 12-13h3M20 24h15M20 24c5 0 6 13 12 13h3"/><rect x="4" y="19" width="10" height="10" rx="2"/></g><g fill="currentColor"><circle cx="40" cy="11" r="3"/><circle cx="40" cy="24" r="3"/><circle cx="40" cy="37" r="3"/></g><g fill="currentColor"><path transform="translate(59.0000 33) scale(0.01318359375 -0.01318359375)" d="M950 299Q950 146 834.5 63.0Q719 -20 511 -20Q309 -20 199.5 46.5Q90 113 57 254L216 285Q239 198 311.0 157.5Q383 117 511 117Q648 117 711.5 159.0Q775 201 775 285Q775 349 731.0 389.0Q687 429 589 455L460 489Q305 529 239.5 567.5Q174 606 137.0 661.0Q100 716 100 796Q100 944 205.5 1021.5Q311 1099 513 1099Q692 1099 797.5 1036.0Q903 973 931 834L769 814Q754 886 688.5 924.5Q623 963 513 963Q391 963 333.0 926.0Q275 889 275 814Q275 768 299.0 738.0Q323 708 370.0 687.0Q417 666 568 629Q711 593 774.0 562.5Q837 532 873.5 495.0Q910 458 930.0 409.5Q950 361 950 299Z"/><path transform="translate(72.3813 33) scale(0.01318359375 -0.01318359375)" d="M1053 542Q1053 258 928.0 119.0Q803 -20 565 -20Q328 -20 207.0 124.5Q86 269 86 542Q86 1102 571 1102Q819 1102 936.0 965.5Q1053 829 1053 542ZM864 542Q864 766 797.5 867.5Q731 969 574 969Q416 969 345.5 865.5Q275 762 275 542Q275 328 344.5 220.5Q414 113 563 113Q725 113 794.5 217.0Q864 321 864 542Z"/><path transform="translate(87.2788 33) scale(0.01318359375 -0.01318359375)" d="M275 546Q275 330 343.0 226.0Q411 122 548 122Q644 122 708.5 174.0Q773 226 788 334L970 322Q949 166 837.0 73.0Q725 -20 553 -20Q326 -20 206.5 123.5Q87 267 87 542Q87 815 207.0 958.5Q327 1102 551 1102Q717 1102 826.5 1016.0Q936 930 964 779L779 765Q765 855 708.0 908.0Q651 961 546 961Q403 961 339.0 866.0Q275 771 275 546Z"/><path transform="translate(100.6602 33) scale(0.01318359375 -0.01318359375)" d="M137 1312V1484H317V1312ZM137 0V1082H317V0Z"/><path transform="translate(106.5400 33) scale(0.01318359375 -0.01318359375)" d="M414 -20Q251 -20 169.0 66.0Q87 152 87 302Q87 470 197.5 560.0Q308 650 554 656L797 660V719Q797 851 741.0 908.0Q685 965 565 965Q444 965 389.0 924.0Q334 883 323 793L135 810Q181 1102 569 1102Q773 1102 876.0 1008.5Q979 915 979 738V272Q979 192 1000.0 151.5Q1021 111 1080 111Q1106 111 1139 118V6Q1071 -10 1000 -10Q900 -10 854.5 42.5Q809 95 803 207H797Q728 83 636.5 31.5Q545 -20 414 -20ZM455 115Q554 115 631.0 160.0Q708 205 752.5 283.5Q797 362 797 445V534L600 530Q473 528 407.5 504.0Q342 480 307.0 430.0Q272 380 272 299Q272 211 319.5 163.0Q367 115 455 115Z"/><path transform="translate(121.4375 33) scale(0.01318359375 -0.01318359375)" d="M138 0V1484H318V0Z"/><path transform="translate(127.3174 33) scale(0.01318359375 -0.01318359375)" d=""/><path transform="translate(134.7002 33) scale(0.01318359375 -0.01318359375)" d="M361 951V0H181V951H29V1082H181V1204Q181 1352 246.0 1417.0Q311 1482 445 1482Q520 1482 572 1470V1333Q527 1341 492 1341Q423 1341 392.0 1306.0Q361 1271 361 1179V1082H572V951Z"/><path transform="translate(142.0830 33) scale(0.01318359375 -0.01318359375)" d="M414 -20Q251 -20 169.0 66.0Q87 152 87 302Q87 470 197.5 560.0Q308 650 554 656L797 660V719Q797 851 741.0 908.0Q685 965 565 965Q444 965 389.0 924.0Q334 883 323 793L135 810Q181 1102 569 1102Q773 1102 876.0 1008.5Q979 915 979 738V272Q979 192 1000.0 151.5Q1021 111 1080 111Q1106 111 1139 118V6Q1071 -10 1000 -10Q900 -10 854.5 42.5Q809 95 803 207H797Q728 83 636.5 31.5Q545 -20 414 -20ZM455 115Q554 115 631.0 160.0Q708 205 752.5 283.5Q797 362 797 445V534L600 530Q473 528 407.5 504.0Q342 480 307.0 430.0Q272 380 272 299Q272 211 319.5 163.0Q367 115 455 115Z"/><path transform="translate(156.9805 33) scale(0.01318359375 -0.01318359375)" d="M825 0V686Q825 793 804.0 852.0Q783 911 737.0 937.0Q691 963 602 963Q472 963 397.0 874.0Q322 785 322 627V0H142V851Q142 1040 136 1082H306Q307 1077 308.0 1055.0Q309 1033 310.5 1004.5Q312 976 314 897H317Q379 1009 460.5 1055.5Q542 1102 663 1102Q841 1102 923.5 1013.5Q1006 925 1006 721V0Z"/><path transform="translate(171.8779 33) scale(0.01318359375 -0.01318359375)" d="M1053 542Q1053 258 928.0 119.0Q803 -20 565 -20Q328 -20 207.0 124.5Q86 269 86 542Q86 1102 571 1102Q819 1102 936.0 965.5Q1053 829 1053 542ZM864 542Q864 766 797.5 867.5Q731 969 574 969Q416 969 345.5 865.5Q275 762 275 542Q275 328 344.5 220.5Q414 113 563 113Q725 113 794.5 217.0Q864 321 864 542Z"/><path transform="translate(186.7754 33) scale(0.01318359375 -0.01318359375)" d="M314 1082V396Q314 289 335.0 230.0Q356 171 402.0 145.0Q448 119 537 119Q667 119 742.0 208.0Q817 297 817 455V1082H997V231Q997 42 1003 0H833Q832 5 831.0 27.0Q830 49 828.5 77.5Q827 106 825 185H822Q760 73 678.5 26.5Q597 -20 476 -20Q298 -20 215.5 68.5Q133 157 133 361V1082Z"/><path transform="translate(201.6729 33) scale(0.01318359375 -0.01318359375)" d="M554 8Q465 -16 372 -16Q156 -16 156 229V951H31V1082H163L216 1324H336V1082H536V951H336V268Q336 190 361.5 158.5Q387 127 450 127Q486 127 554 141Z"/></g></svg></div>
<h1>${escapeHtml(heading)}</h1>
<p id="hint">${escapeHtml(detail)}</p>
${continueChain && !result.ok ? `<p id="chain-actions" hidden><a href="${escapeHtml(chainNext)}">Continue with the next connection</a> · <a href="#" onclick="window.close();return false;">Close this window</a></p>` : ""}
</main>
<script>
(function () {
  var result = ${payloadJson};
  var redirectTo = ${redirectJson};
  var standalone = ${standaloneJson};
  if (new URL(redirectTo, window.location.origin).pathname === "/integrations/musa/return") {
    window.location.replace(redirectTo); return;
  }
  var markedPopup = ${JSON.stringify(markers.popup)};
  var continueChain = ${JSON.stringify(continueChain)};
  try {
    localStorage.setItem(
      "spa_oauth_result",
      JSON.stringify(Object.assign({}, result, { receivedAt: Date.now() }))
    );
  } catch (e) { /* best-effort cross-window notification */ }
  try {
    if (window.opener) window.opener.postMessage(result, window.location.origin);
  } catch (e) { /* opener may be isolated by browser COOP policy */ }
  if (standalone) return;
  if (continueChain) {
    if (result.ok) {
      window.location.replace(${JSON.stringify(chainNext)});
      return;
    }
    var next = document.getElementById("chain-actions");
    if (next) next.hidden = false;
    return;
  }
  // Providers like Facebook and Instagram isolate this window from the
  // dashboard (clearing window.opener and window.name), so the dashboard also
  // marks its popups in the return path, which survives the round trip.
  var isPopup = markedPopup;
  try {
    isPopup = isPopup || Boolean(window.opener) || /^oauth_/.test(window.name || "");
  } catch (e) { /* keep the return-path marker */ }
  if (!isPopup) {
    window.location.replace(redirectTo);
    return;
  }
  setTimeout(function () {
    try { window.close(); } catch (e) {}
  }, 150);
  setTimeout(function () {
    var hint = document.getElementById("hint");
    if (hint) hint.textContent = "You can close this window.";
  }, 800);
})();
</script>
</body>
</html>`;
}

/**
 * Respond to a browser OAuth callback with a small self-closing page instead
 * of redirecting the popup into the full dashboard. The page notifies the
 * opener via postMessage and localStorage, then closes itself; outside a
 * popup it redirects to the dashboard with the legacy query params.
 *
 * COOP must be unsafe-none on this response: the popup arrives from a
 * cross-origin provider, and any stricter policy severs window.opener and
 * blocks window.close().
 */
export function sendOAuthPopupResult(
  response: Response,
  result: OAuthPopupResult,
): void {
  response.setHeader("Cross-Origin-Opener-Policy", "unsafe-none");
  response.setHeader("Cache-Control", "no-store");
  response.status(200).type("html").send(renderOAuthPopupPage(result));
}

/**
 * Final page of a multi-step setup. Tells every open dashboard tab the setup
 * finished (each step already reported its own result), then closes itself.
 */
export function sendOAuthChainComplete(response: Response, chainId?: string): void {
  response.setHeader("Cross-Origin-Opener-Policy", "unsafe-none");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  );
  response.status(200).type("html").send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Setup finished — ${escapeHtml(BRAND.name)}</title>
<style>
*{box-sizing:border-box}body{font:400 15px/1.7 system-ui,-apple-system,sans-serif;background:#000000;color:#DFDEDC;min-height:100vh;margin:0;padding:24px;color-scheme:dark}main{max-width:520px;margin:12vh auto}h1{font-size:26px;font-weight:400;line-height:1.3;margin:0 0 16px;letter-spacing:-.02em}p{color:#A6A7A2;font-size:14px;overflow-wrap:anywhere}button,a{font:inherit}button{background:#00ACAC;color:#000000;border:1px solid #00ACAC;border-radius:100px;padding:12px 22px;min-height:44px;cursor:pointer}a{color:#DFDEDC;text-underline-offset:5px}button:hover{background:#DFDEDC;border-color:#DFDEDC}:where(a,button):focus-visible{outline:3px solid #00ACAC;outline-offset:4px}button:focus-visible{outline-color:#DFDEDC}.detail{overflow-wrap:anywhere}.inked-handoff-wordmark{display:flex;align-items:center;gap:9px;font-size:20px;font-weight:400;letter-spacing:.01em;margin-bottom:36px;color:#DFDEDC}.inked-handoff-wordmark svg{flex:none}[hidden]{display:none!important}@media(max-width:480px){main{margin:8vh auto}h1{font-size:23px}}@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
body{display:grid;place-items:center}main{text-align:center;width:100%;margin:0;padding:24px}.inked-handoff-wordmark{justify-content:center}
</style>
</head>
<body>
<main>
<div class="inked-handoff-wordmark" role="img" aria-label="Social Fanout"><svg viewBox="0 0 234 48" width="195" height="40" aria-hidden="true" focusable="false"><g fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 24h7c5 0 6-13 12-13h3M20 24h15M20 24c5 0 6 13 12 13h3"/><rect x="4" y="19" width="10" height="10" rx="2"/></g><g fill="currentColor"><circle cx="40" cy="11" r="3"/><circle cx="40" cy="24" r="3"/><circle cx="40" cy="37" r="3"/></g><g fill="currentColor"><path transform="translate(59.0000 33) scale(0.01318359375 -0.01318359375)" d="M950 299Q950 146 834.5 63.0Q719 -20 511 -20Q309 -20 199.5 46.5Q90 113 57 254L216 285Q239 198 311.0 157.5Q383 117 511 117Q648 117 711.5 159.0Q775 201 775 285Q775 349 731.0 389.0Q687 429 589 455L460 489Q305 529 239.5 567.5Q174 606 137.0 661.0Q100 716 100 796Q100 944 205.5 1021.5Q311 1099 513 1099Q692 1099 797.5 1036.0Q903 973 931 834L769 814Q754 886 688.5 924.5Q623 963 513 963Q391 963 333.0 926.0Q275 889 275 814Q275 768 299.0 738.0Q323 708 370.0 687.0Q417 666 568 629Q711 593 774.0 562.5Q837 532 873.5 495.0Q910 458 930.0 409.5Q950 361 950 299Z"/><path transform="translate(72.3813 33) scale(0.01318359375 -0.01318359375)" d="M1053 542Q1053 258 928.0 119.0Q803 -20 565 -20Q328 -20 207.0 124.5Q86 269 86 542Q86 1102 571 1102Q819 1102 936.0 965.5Q1053 829 1053 542ZM864 542Q864 766 797.5 867.5Q731 969 574 969Q416 969 345.5 865.5Q275 762 275 542Q275 328 344.5 220.5Q414 113 563 113Q725 113 794.5 217.0Q864 321 864 542Z"/><path transform="translate(87.2788 33) scale(0.01318359375 -0.01318359375)" d="M275 546Q275 330 343.0 226.0Q411 122 548 122Q644 122 708.5 174.0Q773 226 788 334L970 322Q949 166 837.0 73.0Q725 -20 553 -20Q326 -20 206.5 123.5Q87 267 87 542Q87 815 207.0 958.5Q327 1102 551 1102Q717 1102 826.5 1016.0Q936 930 964 779L779 765Q765 855 708.0 908.0Q651 961 546 961Q403 961 339.0 866.0Q275 771 275 546Z"/><path transform="translate(100.6602 33) scale(0.01318359375 -0.01318359375)" d="M137 1312V1484H317V1312ZM137 0V1082H317V0Z"/><path transform="translate(106.5400 33) scale(0.01318359375 -0.01318359375)" d="M414 -20Q251 -20 169.0 66.0Q87 152 87 302Q87 470 197.5 560.0Q308 650 554 656L797 660V719Q797 851 741.0 908.0Q685 965 565 965Q444 965 389.0 924.0Q334 883 323 793L135 810Q181 1102 569 1102Q773 1102 876.0 1008.5Q979 915 979 738V272Q979 192 1000.0 151.5Q1021 111 1080 111Q1106 111 1139 118V6Q1071 -10 1000 -10Q900 -10 854.5 42.5Q809 95 803 207H797Q728 83 636.5 31.5Q545 -20 414 -20ZM455 115Q554 115 631.0 160.0Q708 205 752.5 283.5Q797 362 797 445V534L600 530Q473 528 407.5 504.0Q342 480 307.0 430.0Q272 380 272 299Q272 211 319.5 163.0Q367 115 455 115Z"/><path transform="translate(121.4375 33) scale(0.01318359375 -0.01318359375)" d="M138 0V1484H318V0Z"/><path transform="translate(127.3174 33) scale(0.01318359375 -0.01318359375)" d=""/><path transform="translate(134.7002 33) scale(0.01318359375 -0.01318359375)" d="M361 951V0H181V951H29V1082H181V1204Q181 1352 246.0 1417.0Q311 1482 445 1482Q520 1482 572 1470V1333Q527 1341 492 1341Q423 1341 392.0 1306.0Q361 1271 361 1179V1082H572V951Z"/><path transform="translate(142.0830 33) scale(0.01318359375 -0.01318359375)" d="M414 -20Q251 -20 169.0 66.0Q87 152 87 302Q87 470 197.5 560.0Q308 650 554 656L797 660V719Q797 851 741.0 908.0Q685 965 565 965Q444 965 389.0 924.0Q334 883 323 793L135 810Q181 1102 569 1102Q773 1102 876.0 1008.5Q979 915 979 738V272Q979 192 1000.0 151.5Q1021 111 1080 111Q1106 111 1139 118V6Q1071 -10 1000 -10Q900 -10 854.5 42.5Q809 95 803 207H797Q728 83 636.5 31.5Q545 -20 414 -20ZM455 115Q554 115 631.0 160.0Q708 205 752.5 283.5Q797 362 797 445V534L600 530Q473 528 407.5 504.0Q342 480 307.0 430.0Q272 380 272 299Q272 211 319.5 163.0Q367 115 455 115Z"/><path transform="translate(156.9805 33) scale(0.01318359375 -0.01318359375)" d="M825 0V686Q825 793 804.0 852.0Q783 911 737.0 937.0Q691 963 602 963Q472 963 397.0 874.0Q322 785 322 627V0H142V851Q142 1040 136 1082H306Q307 1077 308.0 1055.0Q309 1033 310.5 1004.5Q312 976 314 897H317Q379 1009 460.5 1055.5Q542 1102 663 1102Q841 1102 923.5 1013.5Q1006 925 1006 721V0Z"/><path transform="translate(171.8779 33) scale(0.01318359375 -0.01318359375)" d="M1053 542Q1053 258 928.0 119.0Q803 -20 565 -20Q328 -20 207.0 124.5Q86 269 86 542Q86 1102 571 1102Q819 1102 936.0 965.5Q1053 829 1053 542ZM864 542Q864 766 797.5 867.5Q731 969 574 969Q416 969 345.5 865.5Q275 762 275 542Q275 328 344.5 220.5Q414 113 563 113Q725 113 794.5 217.0Q864 321 864 542Z"/><path transform="translate(186.7754 33) scale(0.01318359375 -0.01318359375)" d="M314 1082V396Q314 289 335.0 230.0Q356 171 402.0 145.0Q448 119 537 119Q667 119 742.0 208.0Q817 297 817 455V1082H997V231Q997 42 1003 0H833Q832 5 831.0 27.0Q830 49 828.5 77.5Q827 106 825 185H822Q760 73 678.5 26.5Q597 -20 476 -20Q298 -20 215.5 68.5Q133 157 133 361V1082Z"/><path transform="translate(201.6729 33) scale(0.01318359375 -0.01318359375)" d="M554 8Q465 -16 372 -16Q156 -16 156 229V951H31V1082H163L216 1324H336V1082H536V951H336V268Q336 190 361.5 158.5Q387 127 450 127Q486 127 554 141Z"/></g></svg></div>
<h1>Setup finished</h1>
<p id="hint">Setup steps finished. Checking your connections in the dashboard…</p>
</main>
<script>
(function () {
  try {
    localStorage.setItem("spa_oauth_chain", JSON.stringify({ type: "social-publisher:oauth-chain-complete", chainId: ${JSON.stringify(chainId)}, completedAt: Date.now() }));
  } catch (e) { /* best-effort cross-window notification */ }
  setTimeout(function () { try { window.close(); } catch (e) {} }, 150);
  setTimeout(function () {
    var hint = document.getElementById("hint");
    if (hint) hint.textContent = "Setup steps finished. Return to the dashboard to check your connections.";
  }, 800);
})();
</script>
</body>
</html>`);
}
