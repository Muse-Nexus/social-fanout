/** Only a PostHog public project ingest token may cross this boundary. */
export function publicHeatmapConfig(env: NodeJS.ProcessEnv): { enabled: false } | { enabled: true; token: string; region: "us" | "eu" } {
  const token = env.POSTHOG_PUBLIC_PROJECT_TOKEN ?? "";
  const region = env.POSTHOG_PUBLIC_REGION;
  if (env.POSTHOG_PUBLIC_HEATMAPS_ENABLED !== "true" || !/^phc_[a-zA-Z0-9]{20,100}$/.test(token) || (region !== "us" && region !== "eu")) {
    return { enabled: false };
  }
  return { enabled: true, token, region };
}
