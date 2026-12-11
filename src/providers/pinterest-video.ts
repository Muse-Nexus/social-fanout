import { createWriteStream, openAsBlob } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";
import { fetchSafePublicUrl, MAX_REMOTE_MEDIA_BYTES } from "../lib/ssrf.js";

const VIDEO_MIME_TYPES: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  mov: "video/quicktime",
};
const SIGNED_UPLOAD_HOST = /^pinterest-media-upload\.s3(?:-accelerate|\.[a-z0-9-]+)?\.amazonaws\.com$/;

export function pinterestVideoExtension(url: string): string | undefined {
  return /\.(mp4|m4v|mov)$/i.exec(url.split(/[?#]/u, 1)[0] ?? "")?.[1]?.toLowerCase();
}

type VideoRegistration = { media_id?: unknown; upload_url?: unknown; upload_parameters?: unknown };

function readRegistration(value: VideoRegistration): { mediaId: string; uploadUrl: string; form: FormData } {
  const { media_id: mediaId, upload_url: rawUrl, upload_parameters: parameters } = value;
  if (typeof mediaId !== "string" || !/^\d{1,100}$/.test(mediaId) || typeof rawUrl !== "string" ||
      !parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
    throw new Error("Pinterest returned incomplete video upload details");
  }
  const uploadUrl = new URL(rawUrl);
  if (uploadUrl.protocol !== "https:" || !SIGNED_UPLOAD_HOST.test(uploadUrl.hostname) || uploadUrl.port ||
      uploadUrl.username || uploadUrl.password || uploadUrl.pathname !== "/" || uploadUrl.search || uploadUrl.hash) {
    throw new Error("Pinterest returned an unexpected video upload destination");
  }
  const fields = Object.entries(parameters);
  if (!fields.length || fields.length > 32) throw new Error("Pinterest returned invalid video upload fields");
  const form = new FormData();
  for (const [name, value] of fields) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(name) || name.toLowerCase() === "file" ||
        typeof value !== "string" || value.length > 16_384) {
      throw new Error("Pinterest returned invalid video upload fields");
    }
    form.set(name, value);
  }
  return { mediaId, uploadUrl: uploadUrl.href, form };
}

export async function uploadPinterestVideo(input: {
  mediaUrl: string;
  extension: string;
  mediaEndpoint: URL;
  accessToken: string;
  fetchImpl: typeof fetch;
  downloadFetch?: typeof fetch;
  wait?: (ms: number) => Promise<unknown>;
}): Promise<string> {
  const type = VIDEO_MIME_TYPES[input.extension];
  if (!type) throw new Error("Pinterest video Pins require MP4, M4V, or MOV media");
  const directory = await mkdtemp(join(tmpdir(), "socialfanout-pin-video-"));
  const name = `video.${input.extension}`;
  const path = join(directory, name);
  const auth = { Authorization: `Bearer ${input.accessToken}`, Accept: "application/json" };
  const requestOptions = { redirect: "error" as const };
  try {
    const source = await fetchSafePublicUrl(input.mediaUrl, {
      fetchImpl: input.downloadFetch,
      maxBytes: MAX_REMOTE_MEDIA_BYTES,
    });
    const responseType = source.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (!source.ok || !source.body || (responseType && responseType !== "application/octet-stream" && !Object.values(VIDEO_MIME_TYPES).includes(responseType))) {
      await source.body?.cancel();
      throw new Error("Pinterest could not read an MP4, M4V, or MOV video from that URL");
    }
    await pipeline(
      Readable.fromWeb(source.body as unknown as NodeReadableStream<Uint8Array>),
      createWriteStream(path, { flags: "wx", mode: 0o600 }),
    );
    const file = await openAsBlob(path, { type });
    if (!file.size) throw new Error("Pinterest video URL returned an empty file");

    const registration = await input.fetchImpl(input.mediaEndpoint, {
      ...requestOptions, method: "POST", signal: AbortSignal.timeout(20_000),
      headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ media_type: "video" }),
    });
    if (!registration.ok) {
      await registration.body?.cancel();
      throw new Error(`Pinterest video registration failed: ${registration.status}`);
    }
    const payload = (await registration.json().catch(() => null)) as VideoRegistration | null;
    if (!payload || typeof payload !== "object") throw new Error("Pinterest returned incomplete video upload details");
    const { mediaId, uploadUrl, form } = readRegistration(payload);
    form.set("file", file, name);
    // Pinterest's AWS endpoint authenticates the multipart fields. Sending the
    // Pinterest bearer token to storage would expose it to a different host.
    const uploaded = await input.fetchImpl(uploadUrl, {
      ...requestOptions, method: "POST", signal: AbortSignal.timeout(300_000), body: form,
    });
    await uploaded.body?.cancel();
    if (!uploaded.ok) throw new Error(`Pinterest video upload failed: ${uploaded.status}`);

    const statusUrl = new URL(`${input.mediaEndpoint.pathname}/${mediaId}`, input.mediaEndpoint);
    const wait = input.wait ?? sleep;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const status = await input.fetchImpl(statusUrl, {
        ...requestOptions, headers: auth, signal: AbortSignal.timeout(15_000),
      });
      if (!status.ok) {
        await status.body?.cancel();
        throw new Error(`Pinterest video status lookup failed: ${status.status}`);
      }
      const result = (await status.json().catch(() => null)) as { status?: unknown } | null;
      if (result?.status === "succeeded") return mediaId;
      if (result?.status === "failed") throw new Error("Pinterest rejected the uploaded video");
      if (result?.status !== "registered" && result?.status !== "processing") throw new Error("Pinterest returned an unknown video status");
      if (attempt < 11) await wait(Math.min(5_000 * (attempt + 1), 15_000));
    }
    throw new Error("Pinterest video did not become ready to publish");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
