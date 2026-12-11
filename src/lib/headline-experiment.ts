// Historical cohort labels remain only for explicit QA query previews.
// The public route uses the fixed headline and no longer assigns sf_v cookies.
export const HEADLINE_COOKIE = "sf_v";
export const HEADLINE_VARIANTS = ["a", "b", "c", "d"] as const;
export type HeadlineVariant = (typeof HEADLINE_VARIANTS)[number];

export const HEADLINE_VARIANT_TEXT: Record<HeadlineVariant, string> = {
  a: "Approve one post. Publish to the accounts you choose.",
  b: "Approve one post. Publish to the accounts you choose.",
  c: "Approve one post. Publish to the accounts you choose.",
  d: "Approve one post. Publish to the accounts you choose.",
};

export const HEADLINE_SUPPORTING_PROMISE =
  "Use Claude, Codex, ChatGPT Actions, OpenClaw, Hermes, or your own AI agent.";

const OWNER_MESSAGE_H1 =
  'Approve one post.<br><em>Publish to the accounts you choose.</em>';

const VARIANT_H1: Record<HeadlineVariant, string> = {
  a: OWNER_MESSAGE_H1,
  b: OWNER_MESSAGE_H1,
  c: OWNER_MESSAGE_H1,
  d: OWNER_MESSAGE_H1,
};

const H1_PATTERN = /<h1 id="hero-h1"[^>]*>[\s\S]*?<\/h1>/;

export function isHeadlineVariant(value: unknown): value is HeadlineVariant {
  return value === "a" || value === "b" || value === "c" || value === "d";
}

/** Even 4-way assignment. `rng` is injectable for deterministic tests. */
export function assignHeadlineVariant(
  rng: () => number = Math.random,
): HeadlineVariant {
  const r = rng();
  if (r < 0.25) return "a";
  if (r < 0.5) return "b";
  if (r < 0.75) return "c";
  return "d";
}

/**
 * Preserve the server-authoritative cohort marker while forcing the fixed
 * owner-approved headline for every historical cohort. Fails safe if the H1
 * marker is missing.
 */
export function renderHeadlineVariant(
  html: string,
  variant: HeadlineVariant,
): string {
  const marker = `<script>window.__SF_VARIANT=${JSON.stringify(
    variant,
  )};</script>`;
  let out = html.includes("</head>")
    ? html.replace("</head>", `${marker}</head>`)
    : marker + html;

  out = out.replace(
    H1_PATTERN,
    `<h1 id="hero-h1" data-variant="${variant}">${VARIANT_H1[variant]}</h1>`,
  );
  return out;
}
