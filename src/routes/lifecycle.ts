import express, { Router, type Response } from "express";
import type { LifecycleEmailStore } from "../lib/lifecycle-email-store.js";
import { verifyUnsubscribeToken } from "../lib/lifecycle-unsubscribe.js";

export type LifecycleRouterOptions = {
  lifecycleEmailStore?: LifecycleEmailStore;
  /** LIFECYCLE_EMAIL_SECRET. Without it no reminder was ever sent. */
  lifecycleSecret?: string;
};

export const UNSUBSCRIBE_PATH = "/v1/lifecycle/unsubscribe";

/**
 * Public, signed-link unsubscribe for lifecycle email. No login or cookie is
 * needed: the HMAC token identifies the account.
 *
 * - GET (and HEAD) only checks the token and shows a page with one
 *   "Unsubscribe" button. It never writes: link scanners and anti-spam
 *   software fetch email links and List-Unsubscribe URLs on their own, so a
 *   GET must not opt anyone out (RFC 8058 section 1).
 * - POST records the opt-out. The page's button posts `source=page`; mail
 *   clients send the RFC 8058 one-click body `List-Unsubscribe=One-Click`
 *   from the List-Unsubscribe-Post header. The token stays in the query
 *   string either way.
 */
export function createLifecycleRouter(options: LifecycleRouterOptions): Router {
  const router = Router();
  const formBody = express.urlencoded({ extended: false, limit: "4kb" });

  router.get(UNSUBSCRIBE_PATH, (request, response) => {
    noStore(response);
    const token = request.query.token;
    if (!verifyUnsubscribeToken(token, options.lifecycleSecret)) {
      response.status(400).type("html").send(invalidPage());
      return;
    }
    if (!options.lifecycleEmailStore) {
      response.status(503).type("html").send(unavailablePage());
      return;
    }
    response
      .status(200)
      .type("html")
      .send(
        page(
          "Unsubscribe from trial reminders?",
          "You'll stop getting trial and upgrade reminders from Social Fanout. Emails you trigger yourself, like a new API key, still arrive.",
          `<form method="post" action="${escapeHtml(
            `${UNSUBSCRIBE_PATH}?token=${encodeURIComponent(String(token))}`,
          )}" style="margin:0 0 20px;">
      <input type="hidden" name="source" value="page" />
      <button type="submit" style="background:#ff6f61;color:#18201f;border:0;border-radius:8px;padding:11px 19px;font-size:15px;font-weight:700;cursor:pointer;">Unsubscribe</button>
    </form>`,
        ),
      );
  });

  router.post(UNSUBSCRIBE_PATH, formBody, async (request, response) => {
    noStore(response);
    const fromPage =
      typeof request.body === "object" &&
      request.body !== null &&
      (request.body as Record<string, unknown>).source === "page";
    const result = await optOut(request.query.token, fromPage ? "link" : "one_click");
    if (fromPage) {
      if (result === "ok") {
        response.status(200).type("html").send(page(
          "You're unsubscribed",
          "You won't get trial or upgrade reminders from Social Fanout. Emails you trigger yourself, like a new API key, still arrive.",
        ));
      } else if (result === "invalid") {
        response.status(400).type("html").send(invalidPage());
      } else {
        response.status(503).type("html").send(unavailablePage());
      }
      return;
    }
    if (result === "ok") {
      response.status(200).type("text").send("Unsubscribed.");
      return;
    }
    response
      .status(result === "invalid" ? 400 : 503)
      .type("text")
      .send(result === "invalid" ? "Invalid unsubscribe link." : "Try again later.");
  });

  async function optOut(
    token: unknown,
    source: "link" | "one_click",
  ): Promise<"ok" | "invalid" | "unavailable"> {
    const subject = verifyUnsubscribeToken(token, options.lifecycleSecret);
    if (!subject) return "invalid";
    if (!options.lifecycleEmailStore) return "unavailable";
    try {
      await options.lifecycleEmailStore.optOut({
        userId: subject.userId,
        source,
        ...(subject.apiKeyId ? { apiKeyId: subject.apiKeyId } : {}),
      });
      return "ok";
    } catch {
      return "unavailable";
    }
  }

  return router;
}

function invalidPage(): string {
  return page(
    "This link didn't work",
    "The unsubscribe link is incomplete or has been changed. Write to hello@socialfanout.com and we'll unsubscribe you.",
  );
}

function unavailablePage(): string {
  return page(
    "Please try again",
    "We couldn't record that just now. Try the link again in a minute, or write to hello@socialfanout.com and we'll unsubscribe you.",
  );
}

function noStore(response: Response): void {
  response.set("Cache-Control", "no-store");
  response.set("X-Robots-Tag", "noindex, nofollow");
  // The token is in this URL; don't pass it on through a Referer header.
  response.set("Referrer-Policy", "no-referrer");
}

/** `extraHtml` is trusted markup built above; title and body are escaped. */
function page(title: string, body: string, extraHtml = ""): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>${escapeHtml(title)} · Social Fanout</title>
</head>
<body style="margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#18201f;color:#f7f2ec;">
  <main style="max-width:520px;margin:12vh auto 0;padding:32px 24px;">
    <h1 style="font-size:24px;margin:0 0 12px;">${escapeHtml(title)}</h1>
    <p style="color:#d8d2ca;font-size:15px;line-height:1.6;margin:0 0 20px;">${escapeHtml(body)}</p>
    ${extraHtml}
    <p style="margin:0;"><a href="/dashboard" style="color:#75d8cf;">Open your dashboard</a></p>
  </main>
</body></html>`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
