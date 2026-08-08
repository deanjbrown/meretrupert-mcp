import { z } from "zod";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";
import type { MeetRupertClient } from "../client/api";
import { documentIdSchema } from "../lib/schemas";
import { fetchFromUrl, readFromPath } from "../lib/attachmentSource";
import {
  idToKey,
  isValidAttachmentId,
  keyToId,
  keyToRef,
} from "../lib/attachmentRefs";
import { collectImageNodes } from "../lib/tiptap";
import { attachmentMaxBytes, imageKeyPrefix } from "../lib/constants";
import { noteCreated, formatOrphanNote } from "../lib/attachmentRegistry";
import { DocumentDetailSchema, type DocumentDetail } from "../types/api";

// ── create_attachment ──────────────────────────────────────────────────

const createAttachmentInput = z
  .object({
    path: z
      .string()
      .optional()
      .describe(
        "Absolute path to an image file on a filesystem this SERVER can read. The server opens and reads the file itself — do not read the file yourself and do not pass its contents. Must be inside an operator-configured allowlist (MEETRUPERT_ATTACHMENT_DIRS); if none is configured, path is refused and you should use source_url instead.",
      ),
    source_url: z
      .string()
      .optional()
      .describe(
        "An https:// URL the server fetches itself. HTTP is refused, redirects are not followed, and private/loopback/link-local/cloud-metadata addresses are blocked.",
      ),
    caption: z
      .string()
      .optional()
      .describe(
        "Alt text / caption for the image, used in the returned markdownRef. Worth setting: it is what a reader sees if the image fails to load.",
      ),
  })
  .describe(
    "Provide exactly one of path or source_url. There is no parameter for image data — that is deliberate, see the tool description.",
  );

export const createAttachmentDefinition = {
  name: "create_attachment",
  description:
    "Upload an image so it can be embedded in a Meet Rupert document. " +
    "PASS A FILE PATH OR AN HTTPS URL — NOT THE IMAGE DATA. The server reads the " +
    "bytes itself; there is no base64 or inline-content parameter and you must not " +
    "attempt to supply one. This is because a large payload placed in a tool-call " +
    "argument gets silently truncated in transit (an 18,880-byte payload arrived as " +
    "7,312 bytes in testing, corrupting the file with no error raised), which rules " +
    "out essentially every real screenshot. Letting the server read the file makes " +
    "the returned contentLength and sha256 facts about the file itself, so you can " +
    "verify them against the source. " +
    "Accepts image/png, image/jpeg, image/webp and image/gif only, up to 10 MB — the " +
    "type is determined from the file's magic bytes, not its extension. SVG and " +
    "non-image files (PDF, .docx, plain text) cannot be attached: the platform has no " +
    "storage for them. " +
    "Returns an attachmentId and a ready-to-use markdownRef like " +
    "`![caption](attachment://<id>)` — put that in the `content` of create_document " +
    "or update_document to place the image.",
  inputSchema: createAttachmentInput,
};

export async function createAttachmentHandler(
  input: z.infer<typeof createAttachmentInput>,
  client: MeetRupertClient,
): Promise<string> {
  const sources = [input.path, input.source_url].filter(
    (value) => value !== undefined,
  );
  if (sources.length === 0) {
    throw new Error(
      "Provide exactly one source: path (an absolute path the server can read) " +
        "or source_url (an https:// URL the server fetches). Image data cannot be " +
        "passed inline — see this tool's description.",
    );
  }
  if (sources.length > 1) {
    throw new Error(
      "Provide exactly one of path or source_url, not both.",
    );
  }

  const orgId = await client.resolveOrgId();

  const source = input.path !== undefined
    ? await readFromPath(input.path)
    : await fetchFromUrl(input.source_url!);

  // Log metadata only. Never the bytes — not here, and not in any error above:
  // an attachment's contents must not be reachable from stderr or a stack trace.
  console.error(
    `[meet-rupert-mcp] attachment read: ${source.filename} ` +
      `(${source.contentType}, ${source.contentLength} bytes, sha256 ${source.sha256})`,
  );

  const { uploadUrl, key } = await client.presignImage(
    orgId,
    source.contentType,
    source.contentLength,
  );

  await client.putToPresignedUrl(uploadUrl, source.bytes, source.contentType);

  const attachmentId = keyToId(orgId, key);
  if (!attachmentId) {
    // The platform builds the key, so this means its format changed under us.
    throw new Error(
      `Upload succeeded but the storage key "${key}" is not in the expected ` +
        `form ${imageKeyPrefix(orgId)}<uuid>.<ext>. The image is stored but ` +
        `cannot be referenced — this is a platform/server version mismatch.`,
    );
  }

  noteCreated(attachmentId, source.filename, source.contentLength);

  const caption = input.caption ?? source.filename;
  const result = {
    attachmentId,
    filename: source.filename,
    contentType: source.contentType,
    contentLength: source.contentLength,
    sha256: source.sha256,
    markdownRef: `![${caption}](${keyToRef(attachmentId)})`,
  };

  return [
    JSON.stringify(result, null, 2),
    "",
    "Verify contentLength and sha256 against the source file if integrity matters.",
    "Place the image by putting markdownRef on its own line in the `content` of",
    "create_document or update_document.",
    formatOrphanNote(),
  ]
    .filter((line) => line !== null)
    .join("\n");
}

// ── list_attachments ───────────────────────────────────────────────────

const listAttachmentsInput = z.object({ documentId: documentIdSchema });

export const listAttachmentsDefinition = {
  name: "list_attachments",
  description:
    "List the images embedded in a Meet Rupert document, with each one's " +
    "attachmentId, alt text and whether it still resolves in storage. Use this to " +
    "find the id of an image you want to download or remove, or to check a document " +
    "for broken images.",
  inputSchema: listAttachmentsInput,
};

export async function listAttachmentsHandler(
  input: z.infer<typeof listAttachmentsInput>,
  client: MeetRupertClient,
): Promise<string> {
  const orgId = await client.resolveOrgId();
  const document = await client.get<DocumentDetail>(
    `/organisations/${orgId}/documents/${input.documentId}`,
    { schema: DocumentDetailSchema },
  );

  const images = collectImageNodes(document.content);
  if (images.length === 0) {
    return `Document "${document.title}" contains no images.`;
  }

  const rows = await Promise.all(
    images.map(async (image, index) => {
      const id = keyToId(orgId, image.src);
      const lines = [`[${index + 1}] ${image.alt || "(no alt text)"}`];

      if (!id) {
        // An external URL, or a key from another workspace. Reported rather than
        // hidden: it is a real property of the document.
        lines.push(`    src: ${image.src}`);
        lines.push(`    note: not an attachment in this workspace (external or foreign src)`);
        return lines.join("\n");
      }

      lines.push(`    attachmentId: ${id}`);
      lines.push(`    ref: ${keyToRef(id)}`);
      try {
        lines.push(
          `    status: ${(await client.imageExists(orgId, image.src)) ? "stored" : "MISSING from storage (broken image)"}`,
        );
      } catch (err: unknown) {
        lines.push(
          `    status: could not verify (${err instanceof Error ? err.message : String(err)})`,
        );
      }
      return lines.join("\n");
    }),
  );

  return `${images.length} image(s) in "${document.title}":\n\n${rows.join("\n\n")}`;
}

// ── download_attachment ────────────────────────────────────────────────

const downloadAttachmentInput = z.object({
  attachmentId: z
    .string()
    .describe(
      "The attachment's id, as returned by create_attachment or list_attachments (looks like `3f8a1c92-….png`).",
    ),
  destPath: z
    .string()
    .optional()
    .describe(
      "Absolute path to write the image to. Must be inside the server's configured allowlist (MEETRUPERT_ATTACHMENT_DIRS). Omit this and pass signedUrl:true instead if you only need a link.",
    ),
  signedUrl: z
    .boolean()
    .optional()
    .describe(
      "If true, return a short-lived URL instead of writing a file. The URL expires in minutes and is scoped to this workspace.",
    ),
});

export const downloadAttachmentDefinition = {
  name: "download_attachment",
  description:
    "Download a stored attachment, either by writing it to a file path the server " +
    "can reach (destPath) or by returning a short-lived signed URL (signedUrl:true). " +
    "Returns the byte length and sha256 of what was written so you can verify it " +
    "against the original. Image bytes are never returned inline — that is the same " +
    "truncation hazard create_attachment exists to avoid, and a path plus a checksum " +
    "is what verifying integrity actually needs.",
  inputSchema: downloadAttachmentInput,
};

export async function downloadAttachmentHandler(
  input: z.infer<typeof downloadAttachmentInput>,
  client: MeetRupertClient,
): Promise<string> {
  if (!isValidAttachmentId(input.attachmentId)) {
    throw new Error(
      `"${input.attachmentId}" is not a valid attachment id. Ids look like ` +
        `"3f8a1c92-5b7e-4d21-9f6a-0c4e2b8d7a13.png" — get one from ` +
        `list_attachments or create_attachment.`,
    );
  }

  const orgId = await client.resolveOrgId();
  const key = idToKey(orgId, input.attachmentId);

  if (input.signedUrl === true) {
    if (!(await client.imageExists(orgId, key))) {
      throw new Error(
        `No attachment "${input.attachmentId}" in this workspace. It may never ` +
          `have existed, or it may belong to a different workspace.`,
      );
    }
    const url = await client.buildMediaUrl(orgId, key);
    return [
      `Signed URL for ${input.attachmentId} (expires in minutes):`,
      url,
      "",
      "Treat this URL as a credential — it grants read access without a login.",
    ].join("\n");
  }

  if (!input.destPath) {
    throw new Error(
      "Provide destPath (an absolute path to write to) or signedUrl:true.",
    );
  }
  if (!isAbsolute(input.destPath)) {
    throw new Error(
      `Refusing to write to "${input.destPath}": destPath must be absolute.`,
    );
  }

  // Validate the destination *directory* against the same allowlist that guards
  // reads, so a download cannot be used to plant a file anywhere on the host.
  await assertWritableDir(input.destPath);

  const response = await client.fetchImage(orgId, key);
  const bytes = Buffer.from(await response.arrayBuffer());

  const max = attachmentMaxBytes();
  if (bytes.length > max) {
    throw new Error(
      `Refusing to write ${input.attachmentId}: the stored object is ` +
        `${bytes.length} bytes, over the configured ${max}-byte limit.`,
    );
  }

  await writeFile(input.destPath, bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  console.error(
    `[meet-rupert-mcp] attachment written: ${basename(input.destPath)} ` +
      `(${bytes.length} bytes, sha256 ${sha256})`,
  );

  return JSON.stringify(
    {
      attachmentId: input.attachmentId,
      path: input.destPath,
      contentLength: bytes.length,
      sha256,
    },
    null,
    2,
  );
}

/**
 * Reuse the read allowlist for the write destination. `readFromPath` resolves
 * symlinks and checks containment; running it against the target directory gives
 * the same guarantees without duplicating the logic — we only need the check, so
 * a directory (which readFromPath refuses as "not a regular file") reaching that
 * specific error means containment passed.
 */
async function assertWritableDir(destPath: string): Promise<void> {
  const dir = dirname(destPath);
  try {
    await readFromPath(dir);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("not a regular file")) return; // contained, as expected
    throw new Error(
      `Refusing to write to "${destPath}": ${message.replace(/^Refusing "[^"]*": /, "")}`,
    );
  }
  // A path whose parent is somehow a regular file cannot be written into.
  throw new Error(
    `Refusing to write to "${destPath}": its parent is not a directory.`,
  );
}

// ── delete_attachment ──────────────────────────────────────────────────

const deleteAttachmentInput = z.object({
  attachmentId: z
    .string()
    .describe("The attachment's id, from list_attachments or create_attachment."),
  documentId: documentIdSchema.describe(
    "The document to remove the reference from (get it from list_attachments or search_documents).",
  ),
});

export const deleteAttachmentDefinition = {
  name: "delete_attachment",
  description:
    "Remove an image from a document by deleting its reference from the document " +
    "body. IMPORTANT: this does NOT delete the stored image itself — the Meet Rupert " +
    "platform exposes no endpoint for that, so the object remains in storage and " +
    "stays reachable by anyone holding a signed URL. Treat this as 'unlink from " +
    "document', not 'delete'. Genuine deletion needs a platform change; do not tell " +
    "a user their file has been erased.",
  inputSchema: deleteAttachmentInput,
};

export async function deleteAttachmentHandler(
  input: z.infer<typeof deleteAttachmentInput>,
  client: MeetRupertClient,
): Promise<string> {
  if (!isValidAttachmentId(input.attachmentId)) {
    throw new Error(
      `"${input.attachmentId}" is not a valid attachment id. Get one from ` +
        `list_attachments.`,
    );
  }

  const orgId = await client.resolveOrgId();
  const key = idToKey(orgId, input.attachmentId);

  const current = await client.get<DocumentDetail>(
    `/organisations/${orgId}/documents/${input.documentId}`,
    { schema: DocumentDetailSchema },
  );

  const before = collectImageNodes(current.content);
  if (!before.some((image) => image.src === key)) {
    throw new Error(
      `Document "${current.title}" does not reference attachment ` +
        `"${input.attachmentId}". Nothing was changed. Use list_attachments to see ` +
        `what it does reference.`,
    );
  }

  const content = stripImageNodes(current.content, key);

  const updated = await client.put<DocumentDetail>(
    `/organisations/${orgId}/documents/${input.documentId}`,
    {
      title: current.title,
      content,
      categoryIds: (current.categories ?? []).map((c) => c.id),
      isDraft: current.isDraft,
    },
    { schema: DocumentDetailSchema },
  );

  const remaining = collectImageNodes(updated.content).length;
  return [
    `Removed the reference to ${input.attachmentId} from "${updated.title}".`,
    `${remaining} image(s) remain in the document.`,
    "",
    "NOTE: the stored image itself was NOT deleted. The Meet Rupert platform has no",
    "delete endpoint for stored images, so the object remains in storage and anyone",
    "holding a signed URL can still read it. Removing it for real requires a",
    "platform change.",
  ].join("\n");
}

/** Recursively drop every `image` node whose src matches `key`. */
function stripImageNodes(content: unknown, key: string): unknown {
  const prune = (node: unknown): unknown => {
    if (!node || typeof node !== "object") return node;
    const n = node as { type?: string; attrs?: { src?: unknown }; content?: unknown[] };
    if (!Array.isArray(n.content)) return node;

    const kept = n.content
      .filter((child) => {
        const c = child as { type?: string; attrs?: { src?: unknown } };
        return !(c?.type === "image" && c.attrs?.src === key);
      })
      .map(prune);

    return { ...n, content: kept };
  };

  return prune(content);
}
