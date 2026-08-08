import { z } from "zod";
import type { MeetRupertClient } from "../client/api";
import { documentIdSchema, categoryIdsSchema, pageSchema, pageSizeSchema } from "../lib/schemas";
import { markdownToTiptap, tiptapToMarkdown } from "../lib/tiptap";
import { MAX_CONTENT_BYTES } from "../lib/constants";
import { parseRefs, resolveRefs } from "../lib/attachmentRefs";
import { noteReferenced } from "../lib/attachmentRegistry";
import {
  DocumentListResponseSchema,
  DocumentDetailSchema,
  CategoryListSchema,
  type DocumentDetail,
  type DocumentListItem,
  type CategoryWithCount,
} from "../types/api";

// ── search_documents ───────────────────────────────────────────────────

const searchDocumentsInput = z.object({
  query: z
    .string()
    .optional()
    .describe("Substring to match against document titles. Omit to list all documents."),
  page: pageSchema,
  pageSize: pageSizeSchema,
});

export const searchDocumentsDefinition = {
  name: "search_documents",
  description:
    "Search the Meet Rupert knowledgebase for documents by title. Returns a paginated list of matching documents with their UUIDs, titles, draft status, categories and last-updated dates. Use the returned id with read_document to fetch full content. This is a title/metadata search — to ask a natural-language question answered from document *content*, use ask_ai instead.",
  inputSchema: searchDocumentsInput,
};

function formatListItem(d: DocumentListItem, index: number): string {
  const lines = [`[${index + 1}] ${d.title}`, `    id: ${d.id}`];
  lines.push(`    status: ${d.isDraft ? "draft (not searchable by AI)" : "published"}`);
  if (d.categories && d.categories.length > 0) {
    lines.push(`    categories: ${d.categories.map((c) => c.name).join(", ")}`);
  }
  if (d.updatedAt) lines.push(`    updated: ${d.updatedAt}`);
  return lines.join("\n");
}

export async function searchDocumentsHandler(
  input: z.infer<typeof searchDocumentsInput>,
  client: MeetRupertClient,
): Promise<string> {
  const orgId = await client.resolveOrgId();
  const params = new URLSearchParams();
  if (input.query) params.set("search", input.query);
  if (input.page) params.set("page", String(input.page));
  if (input.pageSize) params.set("pageSize", String(input.pageSize));

  const qs = params.toString();
  const data = await client.get<z.infer<typeof DocumentListResponseSchema>>(
    `/organisations/${orgId}/documents${qs ? `?${qs}` : ""}`,
    { schema: DocumentListResponseSchema },
  );

  if (data.data.length === 0) {
    return input.query
      ? `No documents found matching "${input.query}".`
      : "No documents found.";
  }

  const header = `${data.meta.totalItems} document(s) total — page ${data.meta.page} of ${data.meta.totalPages}:`;
  return `${header}\n\n${data.data.map(formatListItem).join("\n\n")}`;
}

// ── read_document ──────────────────────────────────────────────────────

const readDocumentInput = z.object({ documentId: documentIdSchema });

export const readDocumentDefinition = {
  name: "read_document",
  description:
    "Read a single Meet Rupert document by its UUID. Returns the title, metadata, and the document body converted to Markdown for easy reading. Get the documentId from search_documents or from an ask_ai source reference. " +
    "Embedded images come back as `![alt](attachment://<id>)` references. Those are stable and can be passed straight back to update_document — keep them in the body to preserve the images, and use list_attachments or download_attachment if you need the files themselves.",
  inputSchema: readDocumentInput,
};

function formatDetail(d: DocumentDetail, orgId: string): string {
  const lines = [
    `Title: ${d.title}`,
    `ID: ${d.id}`,
    `Status: ${d.isDraft ? "draft (not searchable by AI)" : "published"}`,
  ];
  if (d.author) lines.push(`Author: ${d.author.firstName} ${d.author.lastName}`);
  if (d.categories && d.categories.length > 0) {
    lines.push(`Categories: ${d.categories.map((c) => c.name).join(", ")}`);
  }
  if (d.updatedAt) lines.push(`Updated: ${d.updatedAt}`);

  // Pass orgId so stored images render as `attachment://<id>` refs rather than
  // being dropped. That makes the returned Markdown safe to edit and hand back to
  // update_document — before this, a read/edit/write cycle silently destroyed
  // every image in the document.
  const body = tiptapToMarkdown(d.content, orgId);
  lines.push("", "── Content ──", "", body || "(empty document)");
  return lines.join("\n");
}

export async function readDocumentHandler(
  input: z.infer<typeof readDocumentInput>,
  client: MeetRupertClient,
): Promise<string> {
  const orgId = await client.resolveOrgId();
  const data = await client.get<DocumentDetail>(
    `/organisations/${orgId}/documents/${input.documentId}`,
    { schema: DocumentDetailSchema },
  );
  return formatDetail(data, orgId);
}

// ── create_document ────────────────────────────────────────────────────

const createDocumentInput = z.object({
  title: z.string().min(1).max(255).describe("The document title (1–255 characters)."),
  content: z
    .string()
    .describe(
      "The document body as Markdown (headings, lists, bold/italic, code blocks are supported). To include an image, call create_attachment first — passing it a file path or URL — and put the markdownRef it returns on its own line here. Never paste image data, base64 or a data: URI into this field; it will not render and large values are silently truncated in transit.",
    ),
  categoryIds: categoryIdsSchema,
  published: z
    .boolean()
    .optional()
    .describe(
      "If true, the document is published and becomes searchable by the AI. Defaults to false (saved as a draft for a human to review and publish).",
    ),
});

export const createDocumentDefinition = {
  name: "create_document",
  description:
    "Create a new document in the Meet Rupert knowledgebase. Provide the body as Markdown; it is converted to the platform's rich-text format. By default the document is saved as a DRAFT (not searchable by the AI) so a human can review it before publishing — pass published:true to make it live immediately. Returns the new document's id. " +
    "To embed images, upload each one with create_attachment (which takes a file path or an https:// URL — never image data) and place the markdownRef it returns in `content`. Every attachment:// reference is verified before saving: if one is unknown or belongs to another workspace the save fails naming the offending id, rather than storing a broken image.",
  inputSchema: createDocumentInput,
};

function assertContentSize(doc: unknown): void {
  if (JSON.stringify(doc).length > MAX_CONTENT_BYTES) {
    throw new Error("Document content is too large (max 1 MB after conversion).");
  }
}

/**
 * Turn `attachment://<id>` refs in caller-supplied Markdown into the storage keys
 * the platform persists, verifying every id first.
 *
 * Runs before conversion and before the size check, and throws rather than
 * returning partial output — so a document is never saved holding a reference to
 * an image that is missing, expired, or owned by another workspace. Ids that do
 * resolve are marked referenced, which retires them from the orphan report.
 */
async function resolveAttachmentRefs(
  markdown: string,
  orgId: string,
  client: MeetRupertClient,
): Promise<string> {
  const resolved = await resolveRefs(markdown, orgId, {
    verify: (key) => client.imageExists(orgId, key),
  });
  noteReferenced(parseRefs(markdown));
  return resolved;
}

export async function createDocumentHandler(
  input: z.infer<typeof createDocumentInput>,
  client: MeetRupertClient,
): Promise<string> {
  const orgId = await client.resolveOrgId();
  const markdown = await resolveAttachmentRefs(input.content, orgId, client);
  const content = markdownToTiptap(markdown);
  assertContentSize(content);

  const body = {
    title: input.title,
    content,
    categoryIds: input.categoryIds,
    isDraft: input.published !== true,
  };

  const data = await client.post<DocumentDetail>(
    `/organisations/${orgId}/documents`,
    body,
    { schema: DocumentDetailSchema },
  );

  const state = data.isDraft
    ? "as a DRAFT (not yet searchable by the AI — publish it in the UI or via update_document with published:true)"
    : "and PUBLISHED (now searchable by the AI)";
  return `Created document "${data.title}" ${state}.\nID: ${data.id}`;
}

// ── update_document ────────────────────────────────────────────────────

const updateDocumentInput = z.object({
  documentId: documentIdSchema,
  title: z.string().min(1).max(255).optional().describe("New title. Omit to keep the current title."),
  content: z
    .string()
    .optional()
    .describe(
      "New body as Markdown, replacing the existing content. Omit to keep the current content. (Read the document first if you intend to make a partial edit — this replaces the whole body.) read_document returns existing images as `![alt](attachment://<id>)` refs; keep those refs in the text you send back or the images will be removed from the document. To add a new image, call create_attachment and insert its markdownRef — never paste image data or base64 here.",
    ),
  categoryIds: categoryIdsSchema,
  published: z
    .boolean()
    .optional()
    .describe(
      "Set true to publish (make AI-searchable) or false to unpublish (draft). Omit to keep the document's current published/draft state.",
    ),
});

export const updateDocumentDefinition = {
  name: "update_document",
  description:
    "Edit an existing Meet Rupert document. Any field you omit is left unchanged — pass only what you want to change. `content` (Markdown) replaces the entire document body, so read_document first if you're making a partial edit. Each update snapshots a new version and re-indexes the document for AI search. Returns the updated document's id and state. " +
    "Because `content` replaces the whole body, any `attachment://` ref you drop from it removes that image from the document — preserve the refs read_document gave you. Add new images via create_attachment, never by pasting image data.",
  inputSchema: updateDocumentInput,
};

export async function updateDocumentHandler(
  input: z.infer<typeof updateDocumentInput>,
  client: MeetRupertClient,
): Promise<string> {
  const orgId = await client.resolveOrgId();

  // Fetch current state so omitted fields are preserved (the API's PUT replaces
  // the whole document, so we must send the full, merged shape).
  const current = await client.get<DocumentDetail>(
    `/organisations/${orgId}/documents/${input.documentId}`,
    { schema: DocumentDetailSchema },
  );

  const content =
    input.content !== undefined
      ? markdownToTiptap(
          await resolveAttachmentRefs(input.content, orgId, client),
        )
      : current.content;
  assertContentSize(content);

  const categoryIds =
    input.categoryIds ?? (current.categories ?? []).map((c) => c.id);

  const isDraft =
    input.published !== undefined ? input.published !== true : current.isDraft;

  const body = {
    title: input.title ?? current.title,
    content,
    categoryIds,
    isDraft,
  };

  const data = await client.put<DocumentDetail>(
    `/organisations/${orgId}/documents/${input.documentId}`,
    body,
    { schema: DocumentDetailSchema },
  );

  const state = data.isDraft ? "draft (not searchable by the AI)" : "published (searchable by the AI)";
  return `Updated document "${data.title}" — now ${state}.\nID: ${data.id}`;
}

// ── list_categories ────────────────────────────────────────────────────

const listCategoriesInput = z.object({});

export const listCategoriesDefinition = {
  name: "list_categories",
  description:
    "List the document categories in the knowledgebase, with their UUIDs and document counts. Use these ids for the categoryIds parameter when creating/updating documents or when scoping ask_ai retrieval.",
  inputSchema: listCategoriesInput,
};

export async function listCategoriesHandler(
  _input: z.infer<typeof listCategoriesInput>,
  client: MeetRupertClient,
): Promise<string> {
  const orgId = await client.resolveOrgId();
  const categories = await client.get<CategoryWithCount[]>(
    `/organisations/${orgId}/categories`,
    { schema: CategoryListSchema },
  );

  if (categories.length === 0) return "No categories defined.";

  return `${categories.length} categor(y/ies):\n\n${categories
    .map((c) => {
      const count = typeof c.documentCount === "number" ? ` (${c.documentCount} doc(s))` : "";
      return `- ${c.name}${count}\n  id: ${c.id}`;
    })
    .join("\n")}`;
}
