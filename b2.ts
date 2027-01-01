/**
 * Talks to Backblaze B2 through its S3-compatible API. Server only: this is the one file that reads
 * the B2 credentials, and nothing here is ever sent to a browser except short-lived upload links.
 *
 * Every stored copy gets its own random key, so B2's own versioning never decides which copy
 * someone sees. Deleting always names the exact version; without that, B2 only hides the file.
 */
import { AwsClient } from "aws4fetch";

/** Added as Secrets in the Cloudflare dashboard (see backblaze-setup.md). */
export interface B2Env {
  B2_ENDPOINT?: string;
  B2_REGION?: string;
  B2_BUCKET?: string;
  B2_KEY_ID?: string;
  B2_APPLICATION_KEY?: string;
}

export interface StoredObject {
  key: string;
  versionId: string;
  size: number;
  etag: string;
  modified: string;
  /** A "hidden" marker, which has no contents. */
  marker: boolean;
}

export class B2Error extends Error {
  constructor(readonly status: number, readonly code: string, action: string) {
    super(`Backblaze ${action} failed: ${status} ${code}`);
  }
}

/** Real values only: the XXXXXXXX placeholders from .dev.vars.example count as missing. */
const filled = (value?: string): string => {
  const text = value?.trim() ?? "";
  return /^X+$/i.test(text) ? "" : text;
};

function readConfig(env: B2Env) {
  const endpoint = filled(env.B2_ENDPOINT).replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  const region = filled(env.B2_REGION);
  const bucket = filled(env.B2_BUCKET);
  const accessKeyId = filled(env.B2_KEY_ID);
  const secretAccessKey = filled(env.B2_APPLICATION_KEY);
  // The key is only ever used with Backblaze's own servers, whatever the setting says.
  if (!/^s3\.[a-z0-9-]+\.backblazeb2\.com$/.test(endpoint)) return null;
  if (!region || !/^[a-z0-9-]{6,63}$/i.test(bucket) || !accessKeyId || !secretAccessKey) return null;
  return { endpoint, region, bucket, accessKeyId, secretAccessKey };
}

export const isB2Ready = (env: B2Env): boolean => readConfig(env) !== null;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (text: string): string => text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (all, decimal, hex, name) =>
  name ? ENTITIES[name] ?? all : String.fromCodePoint(decimal ? Number(decimal) : parseInt(hex, 16)));
const blocks = (xml: string, tag: string): string[] =>
  [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((match) => match[1]);
const value = (xml: string, tag: string): string => decode(blocks(xml, tag)[0] ?? "");

const ENCRYPT = { "x-amz-server-side-encryption": "AES256" }; // Encrypted by Backblaze, with its own keys.
const MAX_TRIES = 3;
/** Sending one file or part is cut off after this long, so nothing can turn up in the bucket later than that. */
export const MAX_SENDING_TIME = 10 * 60_000;

export class B2 {
  private config: NonNullable<ReturnType<typeof readConfig>>;
  private signer: AwsClient;

  constructor(env: B2Env) {
    const config = readConfig(env);
    if (!config) throw new Error("Backblaze B2 isn't set up");
    this.config = config;
    const { accessKeyId, secretAccessKey, region } = config;
    this.signer = new AwsClient({ accessKeyId, secretAccessKey, region, service: "s3" });
  }

  private url(key: string, query: Record<string, string> = {}): string {
    const url = new URL(`https://${this.config.endpoint}/${this.config.bucket}/${key}`);
    for (const [name, text] of Object.entries(query)) url.searchParams.set(name, text);
    return url.href;
  }

  /** A short request. Safe to repeat, so brief Backblaze problems are retried. */
  private async call(action: string, method: string, key: string, query: Record<string, string> = {},
    options: { body?: string; headers?: Record<string, string> } = {}): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      let problem: unknown;
      try {
        const request = await this.signer.sign(this.url(key, query), { method, ...options });
        const response = await fetch(request, { signal: AbortSignal.timeout(20_000) });
        const text = await response.text();
        // "Complete" can fail after answering 200, so look inside as well.
        if (response.ok && !text.includes("<Error>")) return text;
        problem = new B2Error(response.ok ? 500 : response.status, value(text, "Code") || "no details", action);
      } catch (error) {
        problem = error;
      }
      const temporary = !(problem instanceof B2Error) || problem.status >= 500 || [408, 429].includes(problem.status);
      if (!temporary || attempt >= MAX_TRIES) throw problem;
      await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** attempt * (0.5 + Math.random())));
    }
  }

  /** Sends one whole object. Fails unless exactly `size` bytes arrive. Not retried: the data can't be re-read. */
  async put(key: string, body: ReadableStream | Uint8Array | null, size: number, type: string,
    query: Record<string, string> = {}): Promise<void> {
    const headers = { "Content-Type": type, ...("partNumber" in query ? {} : ENCRYPT) };
    const signed = await this.signer.sign(this.url(key, query), { method: "PUT", headers });
    let stream: ReadableStream | Uint8Array | string = body ?? "";
    let copying: Promise<void> | undefined;
    if (body instanceof ReadableStream) {
      const fixed = new (globalThis as any).FixedLengthStream(size);
      copying = body.pipeTo(fixed.writable);
      copying.catch(() => {}); // The same failure also reaches the request below.
      stream = fixed.readable;
    }
    const response = await fetch(signed.url, {
      method: "PUT", headers: signed.headers, body: stream as BodyInit, signal: AbortSignal.timeout(MAX_SENDING_TIME),
    });
    const text = await response.text();
    if (!response.ok) throw new B2Error(response.status, value(text, "Code") || "no details", "upload");
    await copying;
  }

  putPart(key: string, uploadId: string, part: number, body: ReadableStream | null, size: number): Promise<void> {
    return this.put(key, body, size, "application/octet-stream", { partNumber: String(part), uploadId });
  }

  get(key: string, versionId: string, headers: Headers): Promise<Response> {
    const wanted: Record<string, string> = {};
    for (const name of ["Range", "If-Range"]) {
      const text = headers.get(name);
      if (text) wanted[name] = text;
    }
    return this.signer.sign(this.url(key, { versionId }), { headers: wanted }).then((request) => fetch(request));
  }

  async startMultipart(key: string, type: string): Promise<string> {
    const xml = await this.call("start upload", "POST", key, { uploads: "" }, { headers: { "Content-Type": type, ...ENCRYPT } });
    const uploadId = value(xml, "UploadId");
    if (!uploadId) throw new B2Error(500, "no upload ID", "start upload");
    return uploadId;
  }

  /**
   * A link that lets a browser send one part of one upload straight to B2. It stops working after
   * `seconds`, and the exact size is part of the signature.
   */
  async partLink(key: string, uploadId: string, part: number, size: number, seconds: number): Promise<string> {
    const url = this.url(key, { partNumber: String(part), uploadId, "X-Amz-Expires": String(seconds) });
    const request = await this.signer.sign(url, {
      method: "PUT",
      headers: { "Content-Length": String(size) },
      aws: { signQuery: true, allHeaders: true },
    });
    return request.url;
  }

  /** The parts B2 really has, whatever the browser says it sent. */
  async parts(key: string, uploadId: string): Promise<{ part: number; size: number; etag: string }[]> {
    const found: { part: number; size: number; etag: string }[] = [];
    let marker = "";
    do {
      const xml = await this.call("list parts", "GET", key, { uploadId, ...(marker && { "part-number-marker": marker }) });
      for (const item of blocks(xml, "Part")) {
        found.push({ part: Number(value(item, "PartNumber")), size: Number(value(item, "Size")), etag: value(item, "ETag") });
      }
      marker = value(xml, "IsTruncated") === "true" ? value(xml, "NextPartNumberMarker") : "";
    } while (marker);
    return found;
  }

  async finishMultipart(key: string, uploadId: string, parts: { part: number; etag: string }[]): Promise<void> {
    const list = parts.map(({ part, etag }) =>
      `<Part><PartNumber>${part}</PartNumber><ETag>${etag.replace(/[^\w"-]/g, "")}</ETag></Part>`).join("");
    await this.call("finish upload", "POST", key, { uploadId }, {
      body: `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${list}</CompleteMultipartUpload>`,
      headers: { "Content-Type": "application/xml" },
    });
  }

  /** Throws away an unfinished upload. Fine if it's already gone. */
  async abortMultipart(key: string, uploadId: string): Promise<void> {
    await this.call("cancel upload", "DELETE", key, { uploadId }).catch(ignoreMissing);
  }

  async listMultipart(prefix: string, after?: { key: string; uploadId: string }) {
    const xml = await this.call("list unfinished uploads", "GET", "", {
      uploads: "", prefix, ...(after && { "key-marker": after.key }), ...(after?.uploadId && { "upload-id-marker": after.uploadId }),
    });
    return {
      uploads: blocks(xml, "Upload").map((item) => ({
        key: value(item, "Key"), uploadId: value(item, "UploadId"), started: value(item, "Initiated"),
      })),
      next: value(xml, "IsTruncated") === "true"
        ? { key: value(xml, "NextKeyMarker"), uploadId: value(xml, "NextUploadIdMarker") } : undefined,
    };
  }

  /** Up to 1,000 stored versions whose keys start with `prefix`, in key order, hidden markers included. */
  async list(prefix: string, after?: { key: string; versionId: string }) {
    const xml = await this.call("list files", "GET", "", {
      versions: "", prefix, "max-keys": "1000",
      ...(after && { "key-marker": after.key }), ...(after?.versionId && { "version-id-marker": after.versionId }),
    });
    const read = (tag: string, marker: boolean): StoredObject[] => blocks(xml, tag).map((item) => ({
      key: value(item, "Key"), versionId: value(item, "VersionId"), size: Number(value(item, "Size") || 0),
      etag: value(item, "ETag").replace(/"/g, ""), modified: value(item, "LastModified"), marker,
    }));
    return {
      objects: [...read("Version", false), ...read("DeleteMarker", true)],
      next: value(xml, "IsTruncated") === "true"
        ? { key: value(xml, "NextKeyMarker"), versionId: value(xml, "NextVersionIdMarker") } : undefined,
    };
  }

  /** Everything stored under exactly this key. */
  async versions(key: string): Promise<StoredObject[]> {
    return (await this.list(key)).objects.filter((object) => object.key === key);
  }

  /** Permanently deletes one version, then checks that it's really gone. */
  async deleteVersion(key: string, versionId: string): Promise<void> {
    if (!key || !versionId) throw new Error("Refusing to delete without an exact version");
    await this.call("delete", "DELETE", key, { versionId }).catch(ignoreMissing);
    if ((await this.versions(key)).some((object) => object.versionId === versionId)) {
      throw new B2Error(500, "still there", "delete");
    }
  }
}

function ignoreMissing(error: unknown): string {
  if (error instanceof B2Error && error.status === 404) return "";
  throw error;
}
