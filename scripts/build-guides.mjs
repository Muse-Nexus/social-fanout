#!/usr/bin/env node
// Builds the /guides pages from the facts below. Run after changing a fact:
//   node scripts/build-guides.mjs
// Every network and tool statement here restates public/docs/api.md,
// public/docs/connectors.md or public/llms.txt. Change those first.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "public", "guides");
const SITE = "https://socialfanout.com";
const REVIEWED = "December 9, 2026";
const BRAND = "<a class=\"trust-brand sf-brand\" href=\"/\" aria-label=\"Social Fanout home\"><svg class=\"sf-brand-lockup\" viewBox=\"0 0 234 48\" width=\"195\" height=\"40\" aria-hidden=\"true\" focusable=\"false\"><use href=\"/assets/social-fanout-identity.svg#lockup\"/></svg></a>";
const KIT = "https://github.com/Muse-Nexus/socialfanout-agent-kit";

const NETWORKS = {
  bluesky: {
    name: "Bluesky",
    platform: "bluesky",
    account: "Bluesky account",
    media: "Text, up to ten public image URLs, or one public HTTPS MP4 URL up to 300 MB. Images may be up to 2 MB each.",
    notes: [
      "Explicit <code>http://</code> and <code>https://</code> URLs in your text become clickable links on Bluesky.",
      "Social Fanout does not fetch link previews, resolve mentions or add alt text on Bluesky.",
    ],
  },
  threads: {
    name: "Threads",
    platform: "threads",
    account: "Threads account",
    media: "Text, one image or video URL, or a carousel of 2 to 20 image or video URLs.",
    notes: [
      "Threads publishing is approved and live for eligible accounts.",
    ],
  },
  "facebook-pages": {
    name: "Facebook Pages",
    short: "a Facebook Page",
    platform: "facebook",
    account: "Facebook Page",
    media: "Text, up to 20 public image URLs in post order, or one video URL. Pages and photos must meet Meta's requirements.",
    notes: [
      "If the connection holds more than one Page, choose the Page explicitly. List the Pages with <code>GET /v1/connections/{connectionId}/targets</code> and send the one you want as <code>pageId</code>. A <code>pageId</code> that does not match a Page on the connection is rejected.",
      "Facebook Page publishing is approved and live for eligible accounts.",
    ],
  },
  discord: {
    name: "Discord",
    platform: "discord",
    account: "Discord destination",
    media: "Text. Check your connection's capabilities before sending media.",
    notes: [
      "A Discord result may carry a placeholder ID. Read the job receipt and its notes, and look at the channel, before you treat a post as delivered.",
    ],
  },
  linkedin: {
    name: "LinkedIn",
    platform: "linkedin",
    account: "LinkedIn member profile",
    media: "Text, up to 20 public HTTPS image URLs in post order, or one public HTTPS MP4 URL (75 KB to 500 MB). Video cannot be mixed with other media.",
    notes: [
      "LinkedIn member publishing is available for eligible connected profiles. Expect to reconnect from time to time when LinkedIn does not issue refresh access.",
      "LinkedIn Page publishing is limited: it works for Pages administered by the connected member while broader Page access is under review.",
      "LinkedIn processes a video before the post is created, which can take several minutes. Keep the receipt when the outcome is unclear.",
    ],
  },
};

NETWORKS.instagram = {
  name: "Instagram",
  platform: "instagram",
  account: "Instagram account",
  media:
    "One image or one video URL (a video publishes as a Reel), or 2 to 20 URLs in one carousel, in the order sent. Images must be public HTTPS JPEGs. Instagram posts need media; text alone is not a post.",
  notes: [
    "Instagram connects through Meta's sign-in only; there is no password or token to paste.",
    "Instagram publishing is approved and live for eligible accounts.",
  ],
  example: "New batch is out today.",
  claudeAsk:
    'Post this photo to my Instagram account with the caption "New batch is out today.": https://example.com/photo.jpg',
  apiBody: {
    text: "New batch is out today.",
    mediaUrls: ["https://example.com/photo.jpg"],
    targets: ["instagram"],
  },
};
NETWORKS.tiktok = {
  name: "TikTok",
  platform: "tiktok",
  account: "TikTok account",
  media:
    "One video URL, or 1 to 35 JPEG or WebP image URLs as a photo post. The first image is the cover, and a photo post cannot mix in video.",
  notes: [
    "This guide uses draft mode: the video lands in your TikTok inbox, and you set its caption, privacy and disclosures in TikTok before it goes out.",
    "Public Direct Post, which skips the inbox, is unavailable until TikTok approves it. The <a href=\"/docs/api.md\">API reference</a> has the current status.",
    "A TikTok result of queued means TikTok received the upload. It is not proof the video is published.",
    "TikTok publishing is approved and live for eligible accounts.",
  ],
  single: true,
  noSchedule: true,
  apiIntro:
    '<p>Draft mode needs one connection, so send the single-destination shape. Find the connection ID with <code>GET /v1/connections</code>.</p>',
  apiBody: {
    accountId: "CONNECTION_ID",
    platform: "tiktok",
    text: "",
    mediaUrls: ["https://example.com/clip.mp4"],
    publishMode: "draft",
  },
};
NETWORKS.pinterest = {
  name: "Pinterest",
  platform: "pinterest",
  account: "Pinterest account",
  media:
    "One image URL, or one MP4, M4V or MOV video URL, saved to a public Board you choose. The title goes in <code>subject</code> (up to 100 characters) and the description in <code>text</code>.",
  notes: [
    "Pins publish immediately. Pinterest posts cannot be scheduled.",
    "The optional <code>link</code> sets where the Pin sends people. It must be an absolute http or https URL of at most 2,048 characters.",
    "Pinterest publishing is available with Standard access.",
  ],
  single: true,
  noSchedule: true,
  apiIntro:
    '<p>A Pin needs a Board. Find the connection ID with <code>GET /v1/connections</code>, then list its Boards with <code>GET /v1/connections/CONNECTION_ID/targets</code> and use one Board ID as <code>pageId</code>.</p>',
  apiBody: {
    accountId: "CONNECTION_ID",
    platform: "pinterest",
    pageId: "BOARD_ID",
    subject: "Pin title",
    text: "Pin description",
    mediaUrls: ["https://example.com/pin.jpg"],
    link: "https://example.com/post",
  },
};
NETWORKS.x = {
  name: "X",
  platform: "twitter",
  account: "X account",
  media: "Text. This guide covers text posts; check your connection's capabilities before sending media.",
  notes: [
    "Each API key includes 100 text-only X posts per UTC month.",
    "An X post that contains a link uses one prepaid Link Pack credit. A Link Pack is $10 for 40 linked posts. These counts are separate from your plan's limits.",
    "Check the job receipt and the post on X before retrying an unclear X result.",
  ],
  example: "Shipped a small fix today.",
};

const example = (network) => network.example ?? `Shipped a small fix today. Notes: https://example.com/notes`;
const apiBody = (n) =>
  JSON.stringify({ ...(n.apiBody ?? { text: example(n), targets: [n.platform] }), dryRun: true });

const AGENTS = {
  claude: {
    name: "Claude",
    networks: ["bluesky", "threads", "facebook-pages", "discord", "instagram", "x"],
    lede: (n) =>
      `Connect Claude to Social Fanout once, and Claude can post to ${n.short ?? n.name} when you ask. It checks the post first, shows you exactly what will go out, and publishes only after you say yes.`,
    steps: (n) => [
      {
        title: "Connect Claude to Social Fanout",
        body: `<p>Add <code>${SITE}/mcp</code> to Claude as a custom connector. In Claude Code the command is:</p>
<pre><code>claude mcp add --transport http social-fanout ${SITE}/mcp</code></pre>
<p>Claude sends you to a Social Fanout sign-in page. Choose one API key that you own and approve the connection. Do not paste an API key or a social password into the chat; the connector never needs one.</p>`,
      },
      {
        title: `Connect your ${n.account}`,
        body: `<p>In the <a href="/dashboard/setup">Social Fanout dashboard</a>, under the same key, choose ${n.name} and finish its sign-in and permission screens. The account then appears under that key's connected accounts.</p>`,
      },
      {
        title: "Ask Claude to post",
        body: `<p>Say what you want in plain words, for example:</p>
<pre><code>${n.claudeAsk ?? `Post this to my ${n.name} account: "${example(n)}"`}</code></pre>
<p>Claude lists your connected accounts, then runs a dry run. A dry run checks the account and your plan without contacting ${n.name} and without using any of your allowance. Claude shows you the exact text and destination.</p>`,
      },
      {
        title: "Confirm, then check the receipt",
        body: `<p>When you confirm, Claude sends the same request again as a live post. The live request only works with the confirmation token from that dry run, so if the text, the destination, the media or the time changes, Claude has to run a new dry run first.</p>
<p>Claude reports the result for the account. An accepted request is not proof that the post is visible, so look at ${n.name}, or ask Claude for the job status, before you post again.</p>`,
      },
    ],
    limits: () => [
      "The connector publishes to one account per request. For several accounts, Claude sends one request for each and reports each result separately.",
      "You can ask Claude to schedule a post, and to cancel a scheduled post before it goes out.",
      "You can revoke Claude's access at any time under Authorized assistants in the dashboard.",
    ],
  },
  n8n: {
    name: "n8n",
    networks: ["bluesky", "threads", "facebook-pages", "discord", "linkedin", "x"],
    lede: (n) =>
      `One HTTP Request node in n8n can post to ${n.short ?? n.name} through Social Fanout. You do not build ${/^[AEIOUX]/.test(n.name) ? "an" : "a"} ${n.name} credential in n8n; the node carries one Social Fanout key and the post.`,
    steps: (n) => [
      {
        title: `Connect your ${n.account}`,
        body: `<p>Open <a href="/dashboard/setup">Social Fanout setup</a> and choose ${n.name} if it’s marked “Ready to connect”. Sign in or create an account. Your first publishing key is created automatically. Use <strong>Copy key</strong> to save it securely before leaving the page. If you already have a key, select it. Then finish connecting ${n.name}.</p>`,
      },
      {
        title: "Import the workflow",
        body: `<p>The <a href="${KIT}/tree/main/n8n">Social Fanout agent kit</a> has three n8n workflows: a manual starter, an RSS feed to social, and a rotating queue of evergreen posts. Import one into n8n. Each ends in a single HTTP Request node.</p>`,
      },
      {
        title: "Add your key as a credential",
        body: `<p>Open the HTTP Request node and create a <strong>Header Auth</strong> credential with the name <code>x-api-key</code> and your Social Fanout key as the value. The key stays in n8n's credential store, not in the workflow file.</p>`,
      },
      {
        title: `Point it at ${n.name} and run a dry run`,
        body: `<p>Set the targets to <code>["${n.platform}"]</code>. The workflows ship with <code>dryRun</code> set to true, so the first run sends this and posts nothing:</p>
<pre><code>POST ${SITE}/v1/publish
{ "text": "${example(n)}", "targets": ["${n.platform}"], "dryRun": true }</code></pre>
<p>A dry run checks the account and your plan without contacting ${n.name} and without using any of your allowance.</p>`,
      },
      {
        title: "Go live and read each result",
        body: `<p>Set <code>dryRun</code> to false. The response has one result per target and a summary. The top-level <code>ok</code> is true only when every target succeeded, so branch on each result, not on the HTTP status alone.</p>`,
      },
    ],
    limits: () => [
      `If you run n8n yourself, you can also use our <a href="https://www.npmjs.com/package/n8n-nodes-socialfanout">Social Fanout community node</a>. Follow the <a href="${KIT}/tree/main/n8n-node">installation guide</a> to choose a version and preview your first post. The HTTP Request workflows above work without it.`,
      "Add more names to targets to post the same text to several networks in one request, up to 20.",
      "If one target fails, resend only that target. Resending the whole request posts again to the targets that already succeeded.",
      "The RSS workflow was run on n8n 2.50.8 with a scheduled trigger: one new feed item produced exactly one request.",
    ],
  },
  api: {
    name: "the REST API",
    title: "the API",
    networks: ["bluesky", "threads", "facebook-pages", "discord", "linkedin", "instagram", "tiktok", "pinterest", "x"],
    lede: (n) =>
      `One HTTPS request posts to ${n.short ?? n.name} from a script, a server or an agent that can run a command. Social Fanout holds the ${n.name} sign-in; your code holds one API key.`,
    steps: (n) => [
      {
        title: `Connect your ${n.account}`,
        body: `<p>Open <a href="/dashboard/setup">Social Fanout setup</a> and choose ${n.name} if it’s marked “Ready to connect”. Sign in or create an account. Your first publishing key is created automatically. Use <strong>Copy key</strong> to save it securely before leaving the page. If you already have a key, select it. Then finish connecting ${n.name}.</p>`,
      },
      {
        title: "Send a dry run",
        body: `${n.apiIntro ?? ""}<pre><code>curl ${SITE}/v1/publish \\
  -H "x-api-key: $SOCIALFANOUT_API_KEY" \\
  -H "content-type: application/json" \\
  -d '${apiBody(n)}'</code></pre>
<p>A dry run checks the account and your plan without contacting ${n.name} and without using any of your allowance.</p>`,
      },
      {
        title: "Send it live",
        body: n.single
          ? `<p>Send the same request with <code>"dryRun": false</code>. The response is one publishing job with its status and job ID.</p>`
          : `<p>Send the same request with <code>"dryRun": false</code>. The response has one result per target, each with its own status and job ID, and a summary of how many were requested, succeeded and failed.</p>`,
      },
      {
        title: "Check the job before you retry",
        body: `<pre><code>curl ${SITE}/v1/jobs/JOB_ID -H "x-api-key: $SOCIALFANOUT_API_KEY"</code></pre>
<p>An accepted request is not proof that the post is visible. A timeout does not prove that nothing was posted. Read the job, or look at ${n.name}, before sending again.</p>`,
      },
    ],
    limits: (n) => [
      ...(n.single
        ? ["This guide sends to one destination per request. The other API guides show how to send one post to several networks at once."]
        : [
            "Add more names to targets to post the same text to several networks in one request, up to 20.",
            "If one target fails, resend only that target. Resending the whole request posts again to the targets that already succeeded.",
          ]),
      ...(n.noSchedule ? [] : ['Add <code>"scheduledAt"</code> with an ISO time to publish later.']),
    ],
  },
};

const esc = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function shell({ path, title, description, h1, eyebrow, lede, body, jsonLd }) {
  const url = `${SITE}${path}`;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${esc(title)}</title>
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'self'; img-src 'self' data:; style-src 'self' https://fonts.googleapis.com; script-src 'self'; connect-src 'self'; font-src 'self' data: https://fonts.gstatic.com; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    />
    <meta name="description" content="${esc(description)}" />
    <meta name="robots" content="index,follow,max-snippet:-1" />
    <link rel="canonical" href="${url}" />
    <link rel="icon" href="/favicon.svg?v=relay-20261102" type="image/svg+xml" />
    <link rel="icon" href="/favicon.ico?v=relay-20261102" sizes="16x16 32x32 48x48" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png?v=relay-20261102" sizes="180x180" />
    <link rel="manifest" href="/site.webmanifest?v=relay-20261102" />
    <meta name="theme-color" content="#000000" />
    <meta property="og:type" content="article" />
    <meta property="og:site_name" content="socialfanout.com" />
    <meta property="og:title" content="${esc(h1)}" />
    <meta property="og:description" content="${esc(description)}" />
    <meta property="og:url" content="${url}" />
    <meta property="og:image" content="${SITE}/og/social-publishing-api.png?v=relay-20261102" />
    <link rel="stylesheet" href="/trust-pages.css" />
    <link rel="stylesheet" href="/guides.css" />
    <link rel="stylesheet" href="/brand-identity.css" />
    <link href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&amp;family=Inter:wght@400;500;600&amp;family=JetBrains+Mono:wght@400;500&amp;display=swap" rel="stylesheet" />
    <link rel="stylesheet" href="/inked-pages.css?v=20261104" />
    <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
  </head>
  <body class="trust-page guide-page inked sf-editorial sf-guide">
    <a class="editorial-skip" href="#editorial-main">Skip to content</a>
    <nav class="editorial-nav" aria-label="Primary navigation"><a class="sf-brand" href="/" aria-label="Social Fanout home"><svg class="sf-brand-lockup" viewBox="0 0 234 48" width="195" height="40" aria-hidden="true" focusable="false"><use href="/assets/social-fanout-identity.svg#lockup"/></svg></a><div class="nav-links"><a href="/quickstart">Quickstart</a><a href="/agents">For agents</a><a href="/compare">Compare</a><a href="/changelog">Changelog</a><a href="/login">Sign in</a><a href="/start" class="nav-cta">Start free trial</a></div></nav>

    <main id="editorial-main" class="trust-main">
      <p class="trust-eyebrow">${eyebrow}</p>
      <h1>${h1}</h1>
      <p class="trust-lede">${lede}</p>
      <p class="trust-updated">Last reviewed: ${REVIEWED}</p>
${body}
    </main>

    <footer class="editorial-footer"><a class="sf-brand" href="/" aria-label="Social Fanout home"><svg class="sf-brand-lockup" viewBox="0 0 234 48" width="195" height="40" aria-hidden="true" focusable="false"><use href="/assets/social-fanout-identity.svg#lockup"/></svg></a><div class="editorial-footer-links"><a href="/quickstart">Docs</a><a href="/compare">Comparisons</a><a href="/status">Status</a><a href="/security">Security</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="mailto:hello@socialfanout.com">Contact</a></div><p>© 2026 Muse Nexus · Made in Hawai‘i.</p></footer>
  </body>
</html>
`;
}

const section = (title, inner) => `      <section class="trust-section">
        <h2>${title}</h2>
${inner
  .split("\n")
  .map((line) => (line ? `        ${line}` : line))
  .join("\n")}
      </section>
`;

const PRICE =
  '<p>Social Fanout has a 7-day trial with full access and no card. After that, Builder is $5.99 a month and covers publishing. Dry runs never use your allowance. See <a href="/#pricing">pricing</a>.</p>';

const pages = [];
for (const [agentId, agent] of Object.entries(AGENTS)) {
  for (const networkId of agent.networks) {
    const n = NETWORKS[networkId];
    const slug = `${agentId}-${networkId}`;
    const from = agent.title ?? agent.name;
    const h1 = `Post to ${n.name} from ${from}`;
    const steps = agent.steps(n);
    const body =
      steps.map((step, i) => section(`${i + 1}. ${step.title}`, step.body)).join("\n") +
      "\n" +
      section(
        `What ${n.name} accepts`,
        `<p>${n.media}</p>\n<ul>\n${n.notes.map((x) => `  <li>${x}</li>`).join("\n")}\n</ul>\n<p>A dry run checks the account, the routing and your plan. It does not check your media against ${n.name}'s rules, so a post can still be refused when it goes live. Whether a post goes out still depends on ${n.name}'s own rules, your account's permissions and the network being up.</p>`,
      ) +
      "\n" +
      section("Good to know", `<ul>\n${agent.limits(n).map((x) => `  <li>${x}</li>`).join("\n")}\n</ul>`) +
      "\n" +
      section("What it costs", PRICE) +
      "\n" +
      section(
        "Related guides",
        `<ul>\n${Object.entries(AGENTS)
          .filter(([id, a]) => id !== agentId && a.networks.includes(networkId))
          .map(([id, a]) => `  <li><a href="/guides/${id}-${networkId}">Post to ${n.name} from ${a.title ?? a.name}</a></li>`)
          .join("\n")}\n${agent.networks
          .filter((id) => id !== networkId)
          .map((id) => `  <li><a href="/guides/${agentId}-${id}">Post to ${NETWORKS[id].name} from ${from}</a></li>`)
          .join("\n")}\n  <li><a href="/guides/">All guides</a></li>\n</ul>`,
      );
    const description = `How to post to ${n.short ?? n.name} from ${agent.name} with Social Fanout: connect once, run a dry run, then publish and check the receipt.`;
    pages.push({
      slug,
      agentId,
      networkId,
      h1,
      description,
      html: shell({
        path: `/guides/${slug}`,
        title: `${h1} | Social Fanout`,
        description,
        h1,
        eyebrow: `Guide · ${agent.name === "the REST API" ? "REST API" : agent.name} · ${n.name}`,
        lede: agent.lede(n),
        body,
        jsonLd: {
          "@context": "https://schema.org",
          "@type": "HowTo",
          name: h1,
          description,
          step: steps.map((step, i) => ({ "@type": "HowToStep", position: i + 1, name: step.title })),
        },
      }),
    });
  }
}

const indexBody = Object.entries(AGENTS)
  .map(([agentId, agent]) =>
    section(
      `From ${agent.title ?? agent.name}`,
      `<ul>\n${pages
        .filter((p) => p.agentId === agentId)
        .map((p) => `  <li><a href="/guides/${p.slug}">${p.h1}</a></li>`)
        .join("\n")}\n</ul>`,
    ),
  )
  .join("\n");

mkdirSync(OUT, { recursive: true });
for (const page of pages) writeFileSync(join(OUT, `${page.slug}.html`), page.html);
writeFileSync(
  join(OUT, "index.html"),
  shell({
    path: "/guides/",
    title: "Guides: post to social networks from Claude, n8n and the API | Social Fanout",
    description:
      "Step-by-step guides for posting to Bluesky, Threads, Facebook Pages, Discord and LinkedIn from Claude, n8n or one API request.",
    h1: "Guides",
    eyebrow: "Step by step · dry run first",
    lede: "Each guide covers one tool and one network: how to connect, how to check a post before it goes out, and what that network accepts.",
    body: indexBody,
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: "Social Fanout guides",
      url: `${SITE}/guides/`,
    },
  }),
);
console.log(`wrote ${pages.length + 1} pages to public/guides`);
console.log(pages.map((p) => `${SITE}/guides/${p.slug}`).join("\n"));
