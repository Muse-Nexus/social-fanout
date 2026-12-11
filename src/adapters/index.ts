import type { SocialPublisherAdapter } from "./types.js";
import type { AppEnv } from "../lib/env.js";

export function createSocialPublisherAdapter(env: AppEnv): SocialPublisherAdapter {
  throw new Error("createSocialPublisherAdapter is deprecated. Use native providers directly via ProviderRegistry.");
}
