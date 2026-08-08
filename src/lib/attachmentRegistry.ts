/**
 * Tracking of attachments that have been uploaded but not yet referenced by a
 * saved document.
 *
 * This is a REPORT, not a garbage collector, and the distinction matters enough
 * to be explicit about: the Meet Rupert platform exposes no delete endpoint for
 * stored images, and the S3 credentials live only on the backend. Nothing in this
 * process can reclaim an orphaned object. What this module does is notice and say
 * so, so the waste is visible rather than silent.
 *
 * (Orphans are not unique to this server — the platform's own editor presigns an
 * upload before the user saves, and records nothing, so an abandoned edit leaks an
 * object the same way. A real fix belongs in the backend: an attachments table
 * with a document association, plus a sweep for rows nothing references.)
 *
 * State is per-process and deliberately not persisted. Reference resolution never
 * consults it — ids are `<uuid>.<ext>` and resolve to a storage key by pure
 * string construction — so losing this map on restart costs a warning and nothing
 * else. It can never cause a valid ref to stop resolving.
 */

import { attachmentOrphanTtlMs } from "./constants";

interface PendingAttachment {
  filename: string;
  contentLength: number;
  createdAt: number;
}

const pending = new Map<string, PendingAttachment>();

/** Record an upload as not-yet-referenced. Called by create_attachment. */
export function noteCreated(
  attachmentId: string,
  filename: string,
  contentLength: number,
): void {
  pending.set(attachmentId, {
    filename,
    contentLength,
    createdAt: Date.now(),
  });
}

/**
 * Clear ids that a save has just persisted. Called by create_document and
 * update_document with the ids their content referenced.
 */
export function noteReferenced(attachmentIds: Iterable<string>): void {
  for (const id of attachmentIds) pending.delete(id);
}

/** Attachments past the TTL with no saved document referencing them. */
export function listOrphans(): Array<{ attachmentId: string } & PendingAttachment> {
  const cutoff = Date.now() - attachmentOrphanTtlMs();
  const orphans: Array<{ attachmentId: string } & PendingAttachment> = [];
  for (const [attachmentId, entry] of pending) {
    if (entry.createdAt <= cutoff) orphans.push({ attachmentId, ...entry });
  }
  return orphans;
}

/**
 * A note for create_attachment's output when earlier uploads have gone stale,
 * plus a matching stderr warning. Returns null when there is nothing to report,
 * so the common case adds no noise.
 *
 * Reporting on the next call rather than from a timer keeps this free of a
 * background interval that would hold the stdio server open at shutdown.
 */
export function formatOrphanNote(): string | null {
  const orphans = listOrphans();
  if (orphans.length === 0) return null;

  const wasted = orphans.reduce((sum, o) => sum + o.contentLength, 0);
  for (const orphan of orphans) {
    console.error(
      `[meet-rupert-mcp] orphaned attachment: ${orphan.attachmentId} ` +
        `(${orphan.filename}, ${orphan.contentLength} bytes) has not been ` +
        `referenced by any saved document. It remains in storage and cannot be ` +
        `deleted via the API.`,
    );
  }

  return (
    `\nNote: ${orphans.length} earlier attachment(s) totalling ${wasted} bytes ` +
    `were uploaded but never referenced by a saved document. They remain in ` +
    `storage and cannot be deleted through the API.`
  );
}

/** Test seam — drops all tracked state. */
export function resetRegistry(): void {
  pending.clear();
}
