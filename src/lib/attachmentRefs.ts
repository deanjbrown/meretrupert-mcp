/**
 * The `attachment://` indirection.
 *
 * `create_attachment` hands back `![caption](attachment://<id>)`, and the
 * document tools rewrite that to the bare storage key the platform stores in a
 * Tiptap `image` node's `src`. Two reasons for the indirection rather than
 * handing the caller a raw key:
 *
 *   - It keeps org-scoped storage paths out of the tool surface. The caller
 *     never sees or supplies an org id, so it cannot name another workspace's
 *     object even by accident.
 *   - It gives one place to verify every reference before a save, so an id that
 *     is unknown, deleted, or from another workspace fails loudly instead of
 *     being written as a broken image.
 *
 * The id is `<uuid>.<ext>` — the filename portion of the storage key. That makes
 * id → key resolution pure, so refs emitted by `read_document` stay valid across
 * a server restart with no state to keep.
 */

import {
  ATTACHMENT_ALLOWED_TYPES,
  ATTACHMENT_REF_SCHEME,
  imageKeyPrefix,
} from "./constants";
import { extensionFor } from "./magic";

/** Extensions a valid id may end in, derived from the accepted content types. */
const VALID_EXTENSIONS = new Set(
  ATTACHMENT_ALLOWED_TYPES.map((type) => extensionFor(type)),
);

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** Matches a well-formed id: `<uuid>.<ext>`. */
const ID_RE = new RegExp(`^(${UUID})\\.([a-z0-9]+)$`, "i");

/**
 * Matches every `attachment://…` occurrence, well-formed or not, so a malformed
 * id is reported rather than left in the content as literal text. The id run
 * stops at whitespace or the characters that close a Markdown link.
 */
const REF_RE = /attachment:\/\/([^\s)\]"'<>]*)/g;

export function isValidAttachmentId(id: string): boolean {
  const match = ID_RE.exec(id);
  return match !== null && VALID_EXTENSIONS.has(match[2].toLowerCase());
}

/** `<uuid>.<ext>` → `orgs/<orgId>/images/<uuid>.<ext>`. */
export function idToKey(orgId: string, id: string): string {
  return `${imageKeyPrefix(orgId)}${id}`;
}

/**
 * `orgs/<orgId>/images/<uuid>.<ext>` → `<uuid>.<ext>`, or null if the src is not
 * a storage key for this org (an external URL, or another org's key).
 */
export function keyToId(orgId: string, key: string): string | null {
  const prefix = imageKeyPrefix(orgId);
  if (!key.startsWith(prefix)) return null;
  const id = key.slice(prefix.length);
  return isValidAttachmentId(id) ? id : null;
}

/** Every distinct id referenced in a Markdown string, in first-seen order. */
export function parseRefs(markdown: string): string[] {
  const seen = new Set<string>();
  for (const match of markdown.matchAll(REF_RE)) {
    seen.add(match[1]);
  }
  return [...seen];
}

export interface ResolveOptions {
  /**
   * Whether a key exists and is readable by this workspace. Injected so the
   * document tools can pass `client.imageExists` and tests can pass a stub.
   */
  verify: (key: string) => Promise<boolean>;
}

/**
 * Rewrite every `attachment://<id>` in `markdown` to its storage key, verifying
 * each id first.
 *
 * Throws if any reference is malformed or does not resolve, naming every
 * offending id. Nothing is rewritten in that case: a document is either saved
 * with all of its images intact or not saved at all. Silently dropping an image
 * or writing a dangling reference are both worse than failing here — the caller
 * can see and fix an error, but neither of those announces itself.
 */
export async function resolveRefs(
  markdown: string,
  orgId: string,
  options: ResolveOptions,
): Promise<string> {
  const ids = parseRefs(markdown);
  if (ids.length === 0) return markdown;

  const malformed: string[] = [];
  const wellFormed: string[] = [];
  for (const id of ids) {
    (isValidAttachmentId(id) ? wellFormed : malformed).push(id);
  }

  // Verify concurrently — a document with a dozen screenshots would otherwise
  // pay a round trip each. All share one cached media token.
  const missing: string[] = [];
  const failures: string[] = [];
  const checks = await Promise.allSettled(
    wellFormed.map(async (id) => ({
      id,
      exists: await options.verify(idToKey(orgId, id)),
    })),
  );

  for (const [index, result] of checks.entries()) {
    if (result.status === "rejected") {
      const reason =
        result.reason instanceof Error
          ? result.reason.message
          : String(result.reason);
      failures.push(`${wellFormed[index]} (${reason})`);
    } else if (!result.value.exists) {
      missing.push(result.value.id);
    }
  }

  if (malformed.length > 0 || missing.length > 0 || failures.length > 0) {
    throw new Error(buildResolutionError({ malformed, missing, failures }));
  }

  return markdown.replace(REF_RE, (_match, id: string) =>
    idToKey(orgId, String(id)),
  );
}

function buildResolutionError(problems: {
  malformed: string[];
  missing: string[];
  failures: string[];
}): string {
  const parts: string[] = [
    "Refusing to save: the content references attachments that could not be resolved.",
  ];

  if (problems.malformed.length > 0) {
    parts.push(
      `Not a valid attachment id: ${quote(problems.malformed)}. An id looks ` +
        `like "3f8a1c92-5b7e-4d21-9f6a-0c4e2b8d7a13.png" and comes from ` +
        `create_attachment's attachmentId field — use its markdownRef verbatim.`,
    );
  }

  if (problems.missing.length > 0) {
    parts.push(
      `Unknown or expired in this workspace: ${quote(problems.missing)}. Either ` +
        `the attachment was never uploaded, or it belongs to a different ` +
        `workspace. Call create_attachment and use the markdownRef it returns.`,
    );
  }

  if (problems.failures.length > 0) {
    parts.push(`Could not be verified: ${problems.failures.join("; ")}.`);
  }

  parts.push(
    "No document was written — nothing was saved with a broken image reference.",
  );
  return parts.join(" ");
}

function quote(ids: string[]): string {
  return ids.map((id) => `"${id}"`).join(", ");
}

/**
 * Rewrite storage keys back to `attachment://` refs. Used by `read_document` so
 * a document can be read, edited and written back without its images being lost
 * — the keys the caller gets are round-trippable through resolveRefs.
 */
export function keyToRef(id: string): string {
  return `${ATTACHMENT_REF_SCHEME}${id}`;
}
