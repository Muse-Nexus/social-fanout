/* A browser-side no-repeat fence, not a claim of provider exactly-once delivery.
 * Never automatically retries errors or unknown outcomes. Persist no post text,
 * media URLs, account labels, tokens, or API keys. */
(function (root) {
  "use strict";
  async function send({ scope, body, commandId, isCurrent, send: dispatch }) {
    if (!root.navigator?.locks || !root.crypto?.subtle) throw new Error("This browser cannot safely coordinate publishing. Use a current browser.");
    if (commandId !== undefined && (!body.firstComment || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(commandId))) throw new Error("Invalid first-comment command identity");
    const digest = await root.crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(commandId === undefined ? [scope, body] : [scope, body, commandId])));
    const id = "sf-ui-" + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return root.navigator.locks.request(id, async () => {
      if (!isCurrent()) return { message: "Publishing key changed. Not sent." };
      const key = "sf-publish-attempt:" + id;
      const previous = root.localStorage.getItem(key);
      if (previous) return repeated(previous, body);
      // Fail closed if browser storage is blocked/full; don't lose the fence.
      root.localStorage.setItem(key, "attempted");
      try {
        const response = await dispatch(id);
        const payload = await response.json().catch(() => null);
        if (commandId !== undefined && payload && typeof payload.parentOutcome === "string") return { payload };
        if (!response.ok || !payload?.ok) return { message: (payload?.error?.message || "Outcome is unconfirmed or rejected.") + " Check Posts before retrying. Nothing will be retried automatically." };
        if (payload.status === "scheduled") remember(key, { status: "scheduled", scheduledAt: payload.scheduledAt || body?.scheduledAt || null, jobId: payload.jobId || null });
        return { payload };
      } catch (_) {
        return { message: "Outcome unknown: connection interrupted. Check Posts and the native account. Do not resend blindly." };
      }
    });
  }
  // Only the outcome status, its time and the job receipt id are kept, so a
  // repeat can say "already scheduled" instead of a bare "already attempted".
  function remember(key, record) {
    try { root.localStorage.setItem(key, JSON.stringify(record)); } catch (_) { /* the "attempted" fence stays */ }
  }
  function when(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    try { return date.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }); }
    catch (_) { return date.toLocaleString(); }
  }
  function repeated(previous, body) {
    let record = null;
    try { record = JSON.parse(previous); } catch (_) { record = null; }
    if (record && record.status === "scheduled") {
      const time = when(record.scheduledAt);
      return { already: "scheduled", scheduledAt: record.scheduledAt || null, jobId: record.jobId || null, message: "Already scheduled" + (time ? " for " + time : "") + ". It was not sent again. You can see it in Posts." };
    }
    if (body && body.scheduledAt) {
      const time = when(body.scheduledAt);
      return { message: "This exact post was already sent to be scheduled" + (time ? " for " + time : "") + ". Check Posts to confirm it is scheduled; it was not sent again." };
    }
    return { message: "Already attempted this exact post. Check Posts and the native account before any manual retry; it was not sent again." };
  }
  root.SFPublishAttempts = { send };
})(globalThis);
