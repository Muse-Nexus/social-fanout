import { createBlueskyProvider } from "../src/providers/bluesky.js";
import { createLiveBlueskyPublishAdapter } from "../src/providers/bluesky-live.js";

const handle = process.env.BLUESKY_HANDLE!;
const appPassword = process.env.BLUESKY_APP_PASSWORD!;
// Optional image URL to attach (atproto blob upload + embed). Comma-separate
// for multiple (up to 4).
const image = process.env.BLUESKY_TEST_IMAGE;
const text =
  process.env.BLUESKY_TEST_TEXT ??
  "🚀 Social Publisher API — live test post. Building the native connector stack. #buildinpublic";

if (!handle || !appPassword) {
  console.error("Missing BLUESKY_HANDLE or BLUESKY_APP_PASSWORD in .env");
  process.exit(1);
}

const provider = createBlueskyProvider({
  publishAdapter: createLiveBlueskyPublishAdapter(),
  resolveCredentials: async () => ({
    identifier: handle,
    appPassword
  })
});

const mediaUrls = image
  ? image.split(",").map((u) => u.trim()).filter(Boolean)
  : undefined;

console.log("Testing Bluesky live publish...", mediaUrls ? `(with ${mediaUrls.length} image)` : "(text only)");
const result = await provider.publishPost({
  platform: "bluesky",
  text,
  connectionId: "test",
  ...(mediaUrls ? { mediaUrls } : {})
});

console.log("✅ Published!", result);
