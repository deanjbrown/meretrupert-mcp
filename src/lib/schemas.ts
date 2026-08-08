import { z } from "zod";

/**
 * Shared zod input params reused across tools. Every field carries a
 * `.describe()` so the descriptions surface to the model.
 */

export const documentIdSchema = z
  .string()
  .uuid()
  .describe("The document's UUID (as returned by search_documents).");

export const categoryIdsSchema = z
  .array(z.string().uuid())
  .optional()
  .describe(
    "Optional list of category UUIDs (from list_categories). On create/update, tags the document. On ask tools, restricts retrieval to these categories.",
  );

export const pageSchema = z
  .number()
  .int()
  .min(1)
  .optional()
  .describe("Page number, starting at 1 (default 1).");

export const pageSizeSchema = z
  .number()
  .int()
  .min(1)
  .max(100)
  .optional()
  .describe("Results per page, 1–100 (default 20).");
