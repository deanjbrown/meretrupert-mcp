import { delimiter } from "node:path";

/**
 * Meet Rupert runs a single hosted API. The base URL is fixed but overridable
 * via MEETRUPERT_BASE_URL so the same server can point at a local backend or a
 * staging deployment during development.
 *
 * The URL must include the `/api` suffix — every document/search/chat path
 * below is relative to it.
 */
export const DEFAULT_BASE_URL = "https://app.meetrupert.com/api";

/** Wall-clock ceiling for a single tool invocation. */
export const TOOL_TIMEOUT_MS = 120_000;

/**
 * The platform's access token is short-lived (~15 min). We proactively
 * re-authenticate once the token is within this window of its `exp` claim,
 * rather than waiting for a 401 mid-request.
 */
export const TOKEN_EXPIRY_SKEW_MS = 60_000;

/** Serialized Tiptap content must stay under the platform's 1 MB cap. */
export const MAX_CONTENT_BYTES = 1 * 1024 * 1024;

// ── Attachments ─────────────────────────────────────────────────────

/**
 * The platform only stores images, and only these four types — its own
 * content-type allowlist rejects everything else. Anything else (PDF, docx,
 * SVG, plain text) has no destination on the backend, so we reject it here with
 * a clear message rather than let the presign call fail opaquely.
 */
export const ATTACHMENT_ALLOWED_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type AttachmentContentType = (typeof ATTACHMENT_ALLOWED_TYPES)[number];

/** Connect and per-read timeouts for `source_url` fetches. */
export const ATTACHMENT_CONNECT_TIMEOUT_MS = 5_000;
export const ATTACHMENT_READ_TIMEOUT_MS = 30_000;

/** The scheme `create_attachment` hands back and the document tools resolve. */
export const ATTACHMENT_REF_SCHEME = "attachment://";

/** Storage key prefix for an org's images, as persisted in Tiptap image srcs. */
export function imageKeyPrefix(orgId: string): string {
  return `orgs/${orgId}/images/`;
}

/**
 * The env-derived settings below are read lazily, on every call, rather than
 * captured into module-scope constants. Two reasons:
 *
 *   1. ESM hoists imports, so this module's body runs *before* index.ts calls
 *      loadDotenv(). A module-scope `process.env` read would silently miss
 *      every value in .env.
 *   2. Tests can set the variable and call the getter without module-cache
 *      juggling.
 */

/**
 * Size ceiling for a single attachment, enforced on every input path. Defaults
 * to the platform's own MAX_IMAGE_BYTES (10 MB) — raising this past the
 * backend's limit only moves the rejection later, so treat that as the cap.
 */
export function attachmentMaxBytes(): number {
  return readPositiveInt(
    process.env.MEETRUPERT_ATTACHMENT_MAX_BYTES,
    10 * 1024 * 1024,
  );
}

/**
 * Directories `create_attachment`'s `path` input may read from, as a
 * platform-delimited list (`;` on Windows, `:` elsewhere). Empty by default:
 * `path` reads fail closed until an operator opts in, so a misconfigured server
 * can never be talked into reading arbitrary files.
 */
export function attachmentAllowedDirs(): string[] {
  return (process.env.MEETRUPERT_ATTACHMENT_DIRS ?? "")
    .split(delimiter)
    .map((d) => d.trim())
    .filter((d) => d.length > 0);
}

/**
 * How long an attachment may sit unreferenced by any saved document before it
 * is reported as an orphan. Note this is a *report*, not a collection — the
 * platform exposes no delete endpoint, so nothing can actually be reclaimed
 * from this process. See the README's Attachments section.
 */
export function attachmentOrphanTtlMs(): number {
  return readPositiveInt(process.env.MEETRUPERT_ATTACHMENT_TTL_MS, 60 * 60 * 1000);
}

function readPositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
