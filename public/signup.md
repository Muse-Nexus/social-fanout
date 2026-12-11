# Social Fanout Signup

Canonical HTML: https://socialfanout.com/signup

Start your 7-day trial at https://socialfanout.com/start, then connect
destinations in Publishing setup. The trial needs no checkout or card. Paid
plans use Stripe checkout to upgrade the exact customer-owned key selected
before payment; a completed Checkout Session never mints another key.

The 7-day trial gives full access: every available publishing destination, plus comments and messages where they are available (Facebook Pages and Instagram today), up to 300 destination publishes during the trial. When it ends, posting pauses until a plan is chosen. Keys and connected accounts are kept; nothing is deleted.

- Builder: $5.99/month. Every available publishing destination, 3,000 destination publishes a month, the dashboard, REST API, and MCP for AI agents.
- Pro: $7.99/month. Everything in Builder, plus comments and replies, plus messages (Facebook Pages and Instagram today). Pro can also add one automatic first comment, up to 2,000 characters, to a post sent only to one Facebook Page, after you connect Facebook Comments for that Page. It works on a text post published right away, or on an uploaded JPEG or PNG image published right away or scheduled to go live within 3 days of upload. If the comment can't be sent, your post stays up.

Explicit Builder and Pro links show the selected paid plan before account
creation: Builder displays $5.99/month and Pro displays $7.99/month. After the
visitor creates the required account, the saved paid intent returns to the
focused signup page for one deliberate payment click.

The first Continue action records `signup_checkout_click` before account-first
authentication. The post-authentication return does not record the same click
twice; the billing route separately records `checkout_started` only after it
creates a Stripe Checkout Session.

Paid checkout is account-first. If a visitor is not signed in, Social Fanout
preserves the chosen plan and promotion, sends them through account creation or
login, and returns them to the focused signup page. Before redirecting to
Stripe, a signed-in customer upgrades an unpaid key they already own instead of
getting a new one: a single unpaid key is used automatically, several unpaid
keys show a choice of name, key prefix, and creation date, and a new key is
created only when the account has none. A key whose earlier subscription was
canceled can be chosen too, so a returning customer re-subscribes the key that
holds their connections. If the account already has a paid plan, the page does
not open Stripe and points to Manage billing in the dashboard instead, so no one
is billed twice. An upgraded existing key keeps its secret, connected accounts,
and history; the return page confirms that key by name and prefix and never
shows its secret. The signed Stripe webhook
upgrades that exact key even if the browser never returns; the return page calls
the same idempotent confirmation path. A cached plaintext key is reused only
for the same signed-in dashboard user. On return, the server must confirm the
Checkout Session and exact key id before connection actions appear. The browser
reveals a cached secret only when its session, key id, and owner all match.
Without that cached secret, the confirmed key remains selected for signed-in
dashboard use. Connection and publishing guidance depends on current billing
status, not the historical payment receipt: active/trialing or a future
past-due grace period permits setup; inactive or unknown access directs the user
to check billing first. A grace period shows its exact expiry and a payment
reminder. REST, MCP, and GPT Actions need the user's
saved secret; it cannot be retrieved from the server. Failed confirmation shows
an explicit retry action rather than a success screen or a loading key. If the
key is already on another subscription, the page says so, confirms nothing on
the key changed, and points to the dashboard; if the checkout left a second
subscription open, it points to support. Neither shows a retry.

OAuth setup starts the owner-confirmed Social Fanout handoff for that same key.
Bluesky App Password and Discord webhook buttons open the dashboard's
Publishing setup without automatically opening a credential form or connecting.
Email verification and password recovery preserve the chosen
checkout or OAuth handoff destination; returning from authentication does not
automatically create a Checkout Session.

## Plan behavior

- API-key limits are plan scoped.
- The 7-day trial allows up to 300 destination publishes; Builder and Pro allow 3,000 destination publishes a month. After the trial, posting pauses until a plan is chosen.
- Comments, replies, and messages are included in Pro and in the 7-day trial.
- Each destination counts separately when its provider accepts the publish request. Dry runs, scheduling alone, and requests rejected before provider acceptance do not use your allowance. An accepted request still counts if delivery fails later; acceptance does not prove a post is live. Check unclear outcomes before retrying. Connecting accounts does not count as a publish. If Facebook and Instagram both accept the same update, that counts as two publishes.
- Plan-wide counters still apply to X. Each API key includes 100 text-only X posts per UTC month; X posts containing links use prepaid Link Packs (40 for $10).
- Signed-in checkout attaches the paid key to the dashboard user.
- The dashboard selects the paid key after checkout when possible.
- Dashboard-created keys inherit paid metadata when a paid key is selected.

## Provider availability

Paid access does not override social provider review. Publishing still depends on connected accounts, OAuth scopes, account permissions, provider approval, and live provider health.
