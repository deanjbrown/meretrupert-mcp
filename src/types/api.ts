import { z } from "zod";

// Zod schemas are the source of truth for every API response shape, with TS
// types derived via z.infer. All object schemas use .passthrough() so extra
// fields the platform adds later never take a tool offline. These mirror the
// shapes the platform returns, kept intentionally lenient (nullable/optional)
// to tolerate drift.

// ── Auth ────────────────────────────────────────────────────────────
export const LoginUserSchema = z
  .object({
    userId: z.string(),
    email: z.string().optional(),
    firstName: z.string().optional(),
    lastName: z.string().optional(),
    roleName: z.string().optional(),
    organisationId: z.string().nullable().optional(),
  })
  .passthrough();
export type LoginUser = z.infer<typeof LoginUserSchema>;

export const LoginResponseSchema = z
  .object({
    accessToken: z.string(),
    user: LoginUserSchema,
  })
  .passthrough();
export type LoginResponse = z.infer<typeof LoginResponseSchema>;

// ── Documents ───────────────────────────────────────────────────────
const AuthorSchema = z
  .object({
    id: z.string(),
    firstName: z.string(),
    lastName: z.string(),
  })
  .passthrough();

const CategoryRefSchema = z
  .object({ id: z.string(), name: z.string() })
  .passthrough();

export const DocumentListItemSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    isDraft: z.boolean(),
    categories: z.array(CategoryRefSchema).optional(),
    author: AuthorSchema.optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
  })
  .passthrough();
export type DocumentListItem = z.infer<typeof DocumentListItemSchema>;

export const PaginationMetaSchema = z
  .object({
    page: z.number(),
    pageSize: z.number(),
    totalItems: z.number(),
    totalPages: z.number(),
  })
  .passthrough();

export const DocumentListResponseSchema = z
  .object({
    data: z.array(DocumentListItemSchema),
    meta: PaginationMetaSchema,
  })
  .passthrough();
export type DocumentListResponse = z.infer<typeof DocumentListResponseSchema>;

export const DocumentDetailSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    content: z.unknown().nullable(),
    isDraft: z.boolean(),
    categories: z.array(CategoryRefSchema).optional(),
    author: AuthorSchema.optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
  })
  .passthrough();
export type DocumentDetail = z.infer<typeof DocumentDetailSchema>;

// ── Attachments (document images) ────────────────────────────────────
// The platform has no attachment entity — images are presigned S3 uploads
// referenced from Tiptap `image` node srcs by their bare storage key. These two
// shapes are the whole of its media surface.

export const PresignUploadResponseSchema = z
  .object({
    uploadUrl: z.string().url(),
    /** `orgs/<orgId>/images/<uuid>.<ext>` — persisted verbatim as an image src. */
    key: z.string(),
  })
  .passthrough();
export type PresignUploadResponse = z.infer<typeof PresignUploadResponseSchema>;

export const MediaTokenResponseSchema = z
  .object({
    token: z.string(),
    /** Seconds; the platform currently issues 900. */
    expiresIn: z.number(),
  })
  .passthrough();
export type MediaTokenResponse = z.infer<typeof MediaTokenResponseSchema>;

// ── Categories ──────────────────────────────────────────────────────
export const CategoryWithCountSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    documentCount: z.number().optional(),
  })
  .passthrough();
export const CategoryListSchema = z.array(CategoryWithCountSchema);
export type CategoryWithCount = z.infer<typeof CategoryWithCountSchema>;

// ── Chat ────────────────────────────────────────────────────────────
export const ChatThreadSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    userId: z.string().optional(),
    organisationId: z.string().optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
  })
  .passthrough();
export type ChatThread = z.infer<typeof ChatThreadSchema>;

export const ChatThreadListSchema = z
  .object({
    data: z.array(ChatThreadSchema),
    nextCursor: z.string().nullable(),
  })
  .passthrough();
export type ChatThreadList = z.infer<typeof ChatThreadListSchema>;

// ── RAG sources (shared by the SSE stream) ──────────────────────────
export const SearchSourceSchema = z
  .object({
    documentId: z.string(),
    title: z.string(),
    headingContext: z.string().nullable(),
  })
  .passthrough();
export type SearchSource = z.infer<typeof SearchSourceSchema>;
