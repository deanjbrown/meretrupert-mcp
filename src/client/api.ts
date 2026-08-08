import axios, { type AxiosInstance, type AxiosRequestConfig } from "axios";
import type { ZodTypeAny } from "zod";
import { AuthManager } from "./auth";
import { TOKEN_EXPIRY_SKEW_MS, type AttachmentContentType } from "../lib/constants";
import {
  MediaTokenResponseSchema,
  PresignUploadResponseSchema,
  type MediaTokenResponse,
  type PresignUploadResponse,
} from "../types/api";

export interface RequestOptions {
  /**
   * Optional zod schema to validate the response against. On failure a warning
   * is logged to stderr and the unvalidated payload is returned as-is — we
   * prefer surfacing upstream drift over crashing the tool.
   */
  schema?: ZodTypeAny;
}

function validateResponse<T>(
  data: unknown,
  schema: ZodTypeAny | undefined,
  context: string,
): T {
  if (!schema) return data as T;
  const result = schema.safeParse(data);
  if (result.success) return result.data as T;
  const issues = result.error.issues
    .slice(0, 5)
    .map((i) => `  - ${i.path.join(".") || "<root>"}: ${i.message}`)
    .join("\n");
  const more =
    result.error.issues.length > 5
      ? `\n  ... and ${result.error.issues.length - 5} more`
      : "";
  console.error(
    `[meet-rupert-mcp] schema validation failed for ${context} ` +
      `(${result.error.issues.length} issue(s)):\n${issues}${more}\n` +
      `[meet-rupert-mcp] continuing with unvalidated upstream payload`,
  );
  return data as T;
}

interface MediaTokenEntry {
  token: string;
  /** Epoch ms after which the token should be treated as expired. */
  expiresAt: number;
}

export class MeetRupertClient {
  private readonly auth: AuthManager;
  private readonly http: AxiosInstance;

  /** Cached media token, keyed by org (see getMediaToken). */
  private mediaTokens = new Map<string, MediaTokenEntry>();

  constructor(auth: AuthManager) {
    this.auth = auth;
    this.http = axios.create({
      baseURL: auth.getBaseUrl(),
      headers: { "Content-Type": "application/json" },
    });
  }

  resolveOrgId(override?: string): Promise<string> {
    return this.auth.resolveOrgId(override);
  }

  /**
   * Issue an axios request, transparently re-authenticating and retrying once
   * on a 401 (the access token expired between calls).
   */
  private async request<T>(
    config: AxiosRequestConfig,
    schema: ZodTypeAny | undefined,
    context: string,
  ): Promise<T> {
    const send = async () => {
      const headers = await this.auth.getHeaders();
      return this.http.request<unknown>({
        ...config,
        headers: { ...config.headers, ...headers },
      });
    };

    try {
      const response = await send();
      return validateResponse<T>(response.data, schema, context);
    } catch (err: unknown) {
      if (axios.isAxiosError(err) && err.response?.status === 401) {
        this.auth.forceReauth();
        const response = await send();
        return validateResponse<T>(response.data, schema, context);
      }
      throw this.toError(err, context);
    }
  }

  private toError(err: unknown, context: string): Error {
    if (axios.isAxiosError(err) && err.response) {
      const body = err.response.data as { message?: string } | undefined;
      const detail = body?.message ?? `HTTP ${err.response.status}`;
      return new Error(`${context} failed: ${detail}`);
    }
    return new Error(
      `${context} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  async get<T = unknown>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>({ method: "GET", url: path }, options?.schema, `GET ${path}`);
  }

  async post<T = unknown>(
    path: string,
    body: unknown,
    options?: RequestOptions,
  ): Promise<T> {
    return this.request<T>(
      { method: "POST", url: path, data: body },
      options?.schema,
      `POST ${path}`,
    );
  }

  async put<T = unknown>(
    path: string,
    body: unknown,
    options?: RequestOptions,
  ): Promise<T> {
    return this.request<T>(
      { method: "PUT", url: path, data: body },
      options?.schema,
      `PUT ${path}`,
    );
  }

  /**
   * POST to a Server-Sent-Events endpoint and return the streaming Response for
   * the caller to consume (see lib/sse.ts). Uses native fetch because axios
   * buffers the whole body. Re-authenticates and retries once on a 401.
   */
  async postSse(path: string, body: unknown): Promise<Response> {
    const url = `${this.auth.getBaseUrl()}${path}`;

    const send = async (): Promise<Response> => {
      const headers = await this.auth.getHeaders();
      return fetch(url, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify(body),
      });
    };

    let response = await send();
    if (response.status === 401) {
      this.auth.forceReauth();
      response = await send();
    }

    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const data = (await response.json()) as { message?: string };
        if (data?.message) detail = data.message;
      } catch {
        // non-JSON error body; keep the status code
      }
      throw new Error(`POST ${path} failed: ${detail}`);
    }

    return response;
  }

  // ── Attachments (document images) ────────────────────────────────────
  //
  // The platform has no attachment entity. An image is a presigned S3 upload
  // whose bare storage key is stored in a Tiptap `image` node's `src`. So the
  // three calls below are the whole surface: ask for an upload URL, PUT to it,
  // and mint a short-lived token for reading images back.

  /**
   * Ask the platform for a presigned PUT. The returned `key` is the canonical
   * identity of the image — `orgs/<orgId>/images/<uuid>.<ext>`.
   *
   * `size` is signed into the URL as ContentLength, so the subsequent PUT must
   * send exactly this many bytes or S3 rejects it. That is what makes a
   * truncated upload fail loudly instead of storing a corrupt object.
   */
  async presignImage(
    orgId: string,
    contentType: AttachmentContentType,
    size: number,
  ): Promise<PresignUploadResponse> {
    return this.post<PresignUploadResponse>(
      `/organisations/${orgId}/documents/images/presign`,
      { contentType, size },
      { schema: PresignUploadResponseSchema },
    );
  }

  /**
   * Upload bytes to a presigned URL.
   *
   * Deliberately bypasses {@link request}: the presigned URL carries its own
   * signature in the query string, and adding our `Authorization` header would
   * invalidate it. It is also absolute (S3 / MinIO), not relative to the API
   * base. Uses fetch rather than axios so the body is streamed as-is with no
   * transform that could alter a single byte.
   */
  async putToPresignedUrl(
    uploadUrl: string,
    bytes: Buffer,
    contentType: AttachmentContentType,
  ): Promise<void> {
    let response: Response;
    try {
      response = await fetch(uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(bytes.length),
        },
        body: new Uint8Array(bytes),
      });
    } catch (err: unknown) {
      throw new Error(
        `Uploading to storage failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    if (!response.ok) {
      // S3 error bodies are XML and short. Include a clipped copy — it names the
      // cause (SignatureDoesNotMatch on a length mismatch, ExpiredToken, …) and
      // contains no attachment bytes.
      let detail = `HTTP ${response.status}`;
      try {
        const body = (await response.text()).replace(/\s+/g, " ").trim();
        if (body) detail += ` — ${body.slice(0, 300)}`;
      } catch {
        // keep the status alone
      }
      throw new Error(
        `Uploading to storage failed: ${detail}. A length or checksum mismatch ` +
          `here means the bytes read did not match the size the upload was ` +
          `signed for — the object was NOT stored.`,
      );
    }
  }

  /**
   * A short-lived token for reading images back, cached for its advertised
   * lifetime (the platform issues 900 s) less the same skew AuthManager applies
   * to the access token. Listing or verifying every image in a document would
   * otherwise mint one token per image and hit the 60/min rate limit.
   */
  async getMediaToken(orgId: string): Promise<string> {
    const cached = this.mediaTokens.get(orgId);
    if (cached && Date.now() < cached.expiresAt - TOKEN_EXPIRY_SKEW_MS) {
      return cached.token;
    }

    const data = await this.get<MediaTokenResponse>(
      `/organisations/${orgId}/documents/media-token`,
      { schema: MediaTokenResponseSchema },
    );

    this.mediaTokens.set(orgId, {
      token: data.token,
      expiresAt: Date.now() + data.expiresIn * 1000,
    });
    return data.token;
  }

  /**
   * Build the URL that serves a stored image. The platform validates the token's
   * org claim *and* that the key sits under `orgs/<orgId>/images/`, then 302s to
   * a presigned S3 GET — so this URL is also the authoritative existence and
   * tenancy check for a storage key.
   */
  async buildMediaUrl(orgId: string, key: string): Promise<string> {
    const token = await this.getMediaToken(orgId);
    const encodedKey = key.split("/").map(encodeURIComponent).join("/");
    return (
      `${this.auth.getBaseUrl()}/organisations/${orgId}/documents/images/` +
      `${encodedKey}?t=${encodeURIComponent(token)}`
    );
  }

  /**
   * Whether a storage key resolves to a stored object this org may read.
   *
   * Asks for a single byte rather than the whole object: presigning a GET does
   * not check existence, so the request has to reach storage to distinguish a
   * real key from a plausible-looking one. A 403 covers both "another org's key"
   * (refused by the platform's prefix check) and "no such object".
   */
  async imageExists(orgId: string, key: string): Promise<boolean> {
    const url = await this.buildMediaUrl(orgId, key);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: { Range: "bytes=0-0" },
        redirect: "follow",
      });
    } catch (err: unknown) {
      throw new Error(
        `Could not verify image ${key}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    if (response.status === 200 || response.status === 206) {
      await response.body?.cancel();
      return true;
    }
    if (response.status === 403 || response.status === 404) return false;

    throw new Error(
      `Could not verify image ${key}: unexpected HTTP ${response.status}.`,
    );
  }

  /** Fetch a stored image's bytes, for download_attachment. */
  async fetchImage(orgId: string, key: string): Promise<Response> {
    const url = await this.buildMediaUrl(orgId, key);
    const response = await fetch(url, { method: "GET", redirect: "follow" });
    if (!response.ok) {
      throw new Error(
        `Downloading image ${key} failed: HTTP ${response.status}` +
          (response.status === 403 || response.status === 404
            ? " — no such image in this workspace."
            : "."),
      );
    }
    return response;
  }
}
