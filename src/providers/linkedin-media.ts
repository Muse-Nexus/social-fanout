import { createWriteStream, openAsBlob } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fetchSafePublicUrl } from "../lib/ssrf.js";
import { LINKEDIN_MAX_VIDEO_BYTES } from "./publishing-capabilities.js";

const LINKEDIN_MIN_VIDEO_BYTES = 75_000;
const LINKEDIN_VIDEO_PREPARATION_MS = 300_000;
const LINKEDIN_VIDEOS_API = "https://api.linkedin.com/rest/videos";

type LinkedInVideoInput = {
  ownerUrn: string;
  url: string;
  headers: Record<string, string>;
  fetchImpl: typeof fetch;
  mediaFetchImpl?: typeof fetch;
};

type UploadPart = {
  uploadUrl: string;
  firstByte: number;
  endByte: number;
};

type VideoUpload = {
  video: string;
  uploadToken: string;
  parts: UploadPart[];
};

export function assertLinkedInUploadUrl(raw: string, kind: "image" | "video"): void {
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
        [".linkedin.com", ".licdn.com"].some((suffix) => url.hostname.endsWith(suffix))) {
      return;
    }
  } catch {
    // The provider response must contain an absolute signed HTTPS URL.
  }
  throw new Error(`LinkedIn returned an invalid ${kind} upload destination.`);
}

function readVideoUpload(value: unknown, fileSize: number): VideoUpload {
  const upload = value as { video?: unknown; uploadToken?: unknown; uploadInstructions?: unknown } | null;
  if (typeof upload?.video !== "string" || !/^urn:li:video:[a-z\d_-]+$/i.test(upload.video) ||
      (upload.uploadToken !== undefined && typeof upload.uploadToken !== "string") ||
      !Array.isArray(upload.uploadInstructions) || !upload.uploadInstructions.length) {
    throw new Error("LinkedIn returned invalid video upload instructions.");
  }

  const instructions = upload.uploadInstructions;
  let nextByte = 0;
  const parts = instructions.map((part, index) => {
    const { firstByte, lastByte, uploadUrl } = part ?? {};
    if (typeof uploadUrl !== "string" || !Number.isSafeInteger(firstByte) ||
        !Number.isSafeInteger(lastByte) || firstByte !== nextByte ||
        firstByte >= fileSize || lastByte < firstByte ||
        (lastByte >= fileSize && index !== instructions.length - 1)) {
      throw new Error("LinkedIn returned invalid video upload ranges.");
    }
    assertLinkedInUploadUrl(uploadUrl, "video");
    // The provider can return the full chunk boundary for the final short part.
    nextByte = Math.min(fileSize - 1, lastByte) + 1;
    return { uploadUrl, firstByte, endByte: nextByte };
  });
  if (nextByte !== fileSize) {
    throw new Error("LinkedIn upload ranges do not cover the video.");
  }
  return { video: upload.video, uploadToken: upload.uploadToken ?? "", parts };
}

function videoApiAction(
  input: LinkedInVideoInput,
  action: "initializeUpload" | "finalizeUpload",
  data: object,
  signal: AbortSignal,
): Promise<Response> {
  return input.fetchImpl(`${LINKEDIN_VIDEOS_API}?action=${action}`, {
    method: "POST",
    headers: { ...input.headers, "Content-Type": "application/json" },
    body: JSON.stringify(data),
    redirect: "error",
    signal,
  });
}

async function waitForLinkedInVideo(
  input: LinkedInVideoInput,
  video: string,
  signal: AbortSignal,
): Promise<void> {
  let delayMs = 1_000;
  while (!signal.aborted) {
    const response = await input.fetchImpl(`${LINKEDIN_VIDEOS_API}/${encodeURIComponent(video)}`, {
      headers: input.headers,
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`LinkedIn video readiness check failed (${response.status}).`);
    }
    const state = await response.json().catch(() => null) as { id?: unknown; owner?: unknown; status?: unknown } | null;
    if (state?.id !== video || state.owner !== input.ownerUrn) {
      throw new Error("LinkedIn could not verify the selected author's video.");
    }
    if (state.status === "AVAILABLE") return;
    if (state.status !== "PROCESSING" && state.status !== "WAITING_UPLOAD") {
      throw new Error("LinkedIn video is unavailable for publication.");
    }
    await sleep(delayMs, undefined, { signal });
    delayMs = Math.min(10_000, delayMs * 2);
  }
  signal.throwIfAborted();
}

/** Prepare one hosted MP4 for the selected author before any public post call. */
export async function uploadLinkedInVideo(input: LinkedInVideoInput): Promise<string> {
  const signal = AbortSignal.timeout(LINKEDIN_VIDEO_PREPARATION_MS);
  const directory = await mkdtemp(join(tmpdir(), "socialfanout-linkedin-video-"));
  try {
    const source = await fetchSafePublicUrl(input.url, {
      fetchImpl: input.mediaFetchImpl,
      maxBytes: LINKEDIN_MAX_VIDEO_BYTES,
      signal,
    });
    if (!source.ok || !source.body) {
      await source.body?.cancel();
      throw new Error("LinkedIn video could not be downloaded.");
    }
    const mime = source.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (mime && !["video/mp4", "application/octet-stream"].includes(mime)) {
      await source.body.cancel();
      throw new Error("LinkedIn video requires an MP4 file.");
    }

    // A file-backed Blob keeps the native Content-Length exact without loading the
    // whole video into RAM. Each signed PUT receives only its assigned bytes.
    const file = join(directory, "video");
    await pipeline(source.body, createWriteStream(file, { mode: 0o600 }), { signal });
    const video = await openAsBlob(file);
    if (video.size < LINKEDIN_MIN_VIDEO_BYTES || video.size > LINKEDIN_MAX_VIDEO_BYTES) {
      throw new Error("LinkedIn video must be between 75 KB and 500 MB.");
    }

    const initialized = await videoApiAction(input, "initializeUpload", {
      initializeUploadRequest: {
        owner: input.ownerUrn,
        fileSizeBytes: video.size,
        uploadCaptions: false,
        uploadThumbnail: false,
      },
    }, signal);
    if (!initialized.ok) {
      await initialized.body?.cancel();
      throw new Error(`LinkedIn video upload could not be initialized (${initialized.status}).`);
    }
    const payload = await initialized.json().catch(() => null) as { value?: unknown } | null;
    const upload = readVideoUpload(payload?.value, video.size);
    const uploadedPartIds: string[] = [];
    for (const part of upload.parts) {
      const response = await input.fetchImpl(part.uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: video.slice(part.firstByte, part.endByte),
        redirect: "error",
        signal,
      });
      await response.body?.cancel();
      const tag = response.headers.get("etag");
      const partId = tag?.match(/^(?:"([^"]+)"|([^\s"]+))$/);
      if (!response.ok || !partId) {
        throw new Error("LinkedIn did not confirm a video upload part.");
      }
      uploadedPartIds.push((partId[1] ?? partId[2])!);
    }
    await rm(file, { force: true });

    const finalized = await videoApiAction(input, "finalizeUpload", {
      finalizeUploadRequest: {
        video: upload.video,
        uploadToken: upload.uploadToken,
        uploadedPartIds,
      },
    }, signal);
    await finalized.body?.cancel();
    if (!finalized.ok) {
      throw new Error(`LinkedIn could not finalize the video (${finalized.status}).`);
    }
    await waitForLinkedInVideo(input, upload.video, signal);
    return upload.video;
  } catch (error) {
    if (signal.aborted) {
      throw new Error("LinkedIn video did not become ready within the preparation window. No post was sent.");
    }
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
