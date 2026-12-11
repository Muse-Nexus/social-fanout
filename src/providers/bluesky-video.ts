import { createWriteStream, openAsBlob } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { CID } from "multiformats/cid";
import { isVideoMediaUrl } from "../lib/media-url.js";
import { PublishOutcomeUnknown } from "../lib/publish-outcome-unknown.js";
import { assertSafePublicUrl, fetchSafePublicUrl } from "../lib/ssrf.js";
import type { BlueskyClient } from "./bluesky-client.js";

const VIDEO_SERVICE = "https://video.bsky.app";
const MAX_VIDEO_BYTES = 300_000_000;
const VIDEO_DEADLINE_MS = 300_000;
const VIDEO_STATUS_READS = 20;
const MAX_VIDEO_SERVICE_RESPONSE_BYTES = 65_536;

type VideoBlob = { $type: "blob"; ref: { $link: string }; mimeType: "video/mp4"; size: number };
type VideoJob = { jobId: string; blob?: VideoBlob };
type VideoEmbed = { $type: "app.bsky.embed.video"; video: VideoBlob };

export function blueskyVideoUrl(mediaUrls: string[] | undefined): string | undefined {
  const video = mediaUrls?.find(isVideoMediaUrl);
  if (!video) return undefined;
  const url = assertSafePublicUrl(video);
  if (mediaUrls?.length !== 1 || !/\.mp4$/i.test(url.pathname)) {
    throw new Error("Bluesky accepts one MP4 URL as a video post. Remove any other media.");
  }
  return video;
}

/** Upload to Bluesky's video service and wait for the blob stored on the PDS. */
export async function buildBlueskyVideoEmbed(
  client: Pick<BlueskyClient, "createVideoUploadAuthorization">,
  mediaUrl: string,
  fetchImpl?: typeof fetch,
): Promise<VideoEmbed> {
  const signal = AbortSignal.timeout(VIDEO_DEADLINE_MS);
  try {
    const { job, did } = await uploadVideo(client, mediaUrl, signal, fetchImpl);
    let current = job;
    let intervalMs = 1_000;
    for (let attempt = 0; !current.blob && attempt < VIDEO_STATUS_READS; attempt += 1) {
      await delay(intervalMs, undefined, { signal });
      const url = new URL("/xrpc/app.bsky.video.getJobStatus", VIDEO_SERVICE);
      url.searchParams.set("jobId", job.jobId);
      const response = await fetchSafePublicUrl(url.toString(), {
        fetchImpl, signal, maxRedirects: 0, deadlineMs: 10_000,
        maxBytes: MAX_VIDEO_SERVICE_RESPONSE_BYTES,
      });
      current = await readVideoJob(response, did, job.jobId);
      intervalMs = Math.min(intervalMs * 2, 10_000);
    }
    signal.throwIfAborted();
    if (current.blob) return { $type: "app.bsky.embed.video", video: current.blob };
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  throw new Error("Bluesky video processing did not finish. No post was sent.");
}

async function uploadVideo(
  client: Pick<BlueskyClient, "createVideoUploadAuthorization">,
  mediaUrl: string,
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<{ job: VideoJob; did: string }> {
  const directory = await mkdtemp(join(tmpdir(), "sf-bluesky-video-"));
  try {
    const path = join(directory, "video.mp4");
    const response = await fetchSafePublicUrl(mediaUrl, {
      fetchImpl, signal, maxBytes: MAX_VIDEO_BYTES,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error("Bluesky could not read the video URL.");
    }
    const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (mimeType && mimeType !== "video/mp4" && mimeType !== "application/octet-stream") {
      await response.body.cancel();
      throw new Error("Bluesky video URLs must return an MP4 file.");
    }
    // A file-backed Blob keeps the video out of the Node heap and supplies a
    // Content-Length even when the original response was chunked.
    await pipeline(response.body, createWriteStream(path, { mode: 0o600, flags: "wx" }), { signal });
    const file = await openAsBlob(path, { type: "video/mp4" });
    if (!file.size) throw new Error("Bluesky video file is empty.");

    const { did, token } = await client.createVideoUploadAuthorization(signal);
    const url = new URL("/xrpc/app.bsky.video.uploadVideo", VIDEO_SERVICE);
    url.searchParams.set("did", did);
    url.searchParams.set("name", "video.mp4");
    const uploaded = await fetchSafePublicUrl(url.toString(), {
      fetchImpl, signal, method: "POST", maxRedirects: 0,
      maxBytes: MAX_VIDEO_SERVICE_RESPONSE_BYTES,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "video/mp4",
        "content-length": String(file.size),
      },
      body: file,
    });
    return { job: await readVideoJob(uploaded, did), did };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function readVideoJob(response: Response, did: string, jobId?: string): Promise<VideoJob> {
  const body = asRecord(await response.json().catch(() => undefined));
  // Upload responses can be flat; status responses use the lexicon wrapper.
  const job = asRecord(body?.jobStatus) ?? body;
  const previous = job?.error === "already_exists";
  if (job?.error === "unconfirmed_email") {
    throw new Error("Verify the email on your Bluesky account before uploading video.");
  }
  if (response.status === 429) {
    throw new Error("Bluesky's video upload limit was reached. No post was sent.");
  }
  if (!response.ok && !(response.status === 409 && previous)) {
    throw new Error("Bluesky's video service could not process the video. No post was sent.");
  }
  if (!job || job.did !== did || typeof job.jobId !== "string" ||
    !/^[^\s\u0000-\u001f\u007f]{1,1024}$/u.test(job.jobId) || (jobId !== undefined && job.jobId !== jobId) ||
    typeof job.state !== "string" || !job.state) {
    throw new Error("Bluesky returned an invalid video processing receipt.");
  }
  if (!previous && (job.state === "JOB_STATE_FAILED" || job.error)) {
    throw new Error("Bluesky could not process the MP4 file. No post was sent.");
  }
  const blob = job.blob === undefined ? undefined : parseVideoBlob(job.blob);
  return { jobId: job.jobId, ...(blob ? { blob } : {}) };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function parseVideoBlob(value: unknown): VideoBlob {
  const blob = asRecord(value);
  const link = asRecord(blob?.ref)?.$link;
  const size = blob?.size;
  if (blob?.$type === "blob" && blob.mimeType === "video/mp4" && typeof link === "string" &&
    typeof size === "number" && Number.isSafeInteger(size) && size > 0 && size <= MAX_VIDEO_BYTES) {
    try {
      CID.parse(link);
      return { $type: "blob", ref: { $link: link }, mimeType: "video/mp4", size };
    } catch { /* Report malformed provider data without returning its contents. */ }
  }
  throw new Error("Bluesky returned an invalid processed video blob.");
}

export async function postBlueskyVideo(
  client: Pick<BlueskyClient, "post">,
  record: Record<string, unknown>,
): Promise<{ uri: string }> {
  try {
    return await client.post(record);
  } catch (error) {
    const status = error instanceof Error ? (error as { status?: unknown }).status : undefined;
    if (status === 429) {
      throw new Error("Bluesky declined the video post because a publishing limit was reached.");
    }
    if (typeof status === "number" && status >= 400 && status < 500 && status !== 408) throw error;
    throw new PublishOutcomeUnknown(
      "Bluesky video publication could not be confirmed. Check Posts and the native account before attempting another post.",
    );
  }
}
