import { randomUUID } from "node:crypto";
import type { MeetRupertClient } from "../../src/client/api";
import type { AttachmentContentType } from "../../src/lib/constants";
import { extensionFor } from "../../src/lib/magic";

/**
 * An in-memory stand-in for MeetRupertClient.
 *
 * Models the platform's actual media behaviour rather than just returning
 * success: presign hands out a key and remembers the size it signed, the PUT
 * refuses a body whose length differs from that size (as S3 does, because
 * ContentLength is inside the signature), and reads are scoped to one org so a
 * cross-tenant attempt genuinely misses.
 */
export interface FakeClient {
  client: MeetRupertClient;
  /** Stored objects, keyed by full storage key. */
  storage: Map<string, Buffer>;
  documents: Map<string, { title: string; content: unknown; isDraft: boolean }>;
  calls: { presign: number; put: number; post: number; putDoc: number };
  /** Plant an object as if another workspace owned it. */
  seedForeign(orgId: string, id: string, bytes: Buffer): string;
  /** Plant a document and return its id. */
  seedDocument(title: string, content: unknown): string;
}

export function makeFakeClient(orgId: string): FakeClient {
  const storage = new Map<string, Buffer>();
  const documents = new Map<
    string,
    { title: string; content: unknown; isDraft: boolean }
  >();
  const calls = { presign: 0, put: 0, post: 0, putDoc: 0 };
  const signed = new Map<
    string,
    { key: string; size: number; contentType: string }
  >();

  const client = {
    resolveOrgId: async () => orgId,

    presignImage: async (
      org: string,
      contentType: AttachmentContentType,
      size: number,
    ) => {
      calls.presign++;
      const key = `orgs/${org}/images/${randomUUID()}.${extensionFor(contentType)}`;
      const uploadUrl = `https://storage.test/${encodeURIComponent(key)}`;
      signed.set(uploadUrl, { key, size, contentType });
      return { uploadUrl, key };
    },

    putToPresignedUrl: async (
      uploadUrl: string,
      bytes: Buffer,
      contentType: AttachmentContentType,
    ) => {
      calls.put++;
      const entry = signed.get(uploadUrl);
      if (!entry) throw new Error("Uploading to storage failed: unknown upload URL");

      // The real signature covers ContentLength, so a truncated or padded body is
      // rejected outright. Reproduce that rather than silently accepting it.
      if (bytes.length !== entry.size) {
        throw new Error(
          `Uploading to storage failed: HTTP 403 — SignatureDoesNotMatch ` +
            `(signed for ${entry.size} bytes, received ${bytes.length}).`,
        );
      }
      if (contentType !== entry.contentType) {
        throw new Error(
          "Uploading to storage failed: HTTP 403 — content type mismatch",
        );
      }

      storage.set(entry.key, Buffer.from(bytes));
    },

    getMediaToken: async () => "test-media-token",

    buildMediaUrl: async (org: string, key: string) =>
      `https://api.test/organisations/${org}/documents/images/${key}?t=test-media-token`,

    // Scoped to this org's prefix, exactly as the platform's serveImageHandler is.
    imageExists: async (org: string, key: string) => {
      if (!key.startsWith(`orgs/${org}/images/`)) return false;
      return storage.has(key);
    },

    fetchImage: async (org: string, key: string) => {
      if (!key.startsWith(`orgs/${org}/images/`) || !storage.has(key)) {
        throw new Error(
          `Downloading image ${key} failed: HTTP 403 — no such image in this workspace.`,
        );
      }
      return new Response(new Uint8Array(storage.get(key)!));
    },

    get: async (path: string) => {
      const match = /\/documents\/([0-9a-f-]+)$/.exec(path);
      if (!match) throw new Error(`fake client: unexpected GET ${path}`);
      const document = documents.get(match[1]);
      if (!document) throw new Error(`GET ${path} failed: Document not found`);
      return { id: match[1], ...document, categories: [] };
    },

    post: async (_path: string, body: unknown) => {
      calls.post++;
      const payload = body as { title: string; content: unknown; isDraft: boolean };
      const id = randomUUID();
      documents.set(id, payload);
      return { id, ...payload, categories: [] };
    },

    put: async (path: string, body: unknown) => {
      calls.putDoc++;
      const match = /\/documents\/([0-9a-f-]+)$/.exec(path);
      if (!match) throw new Error(`fake client: unexpected PUT ${path}`);
      const payload = body as { title: string; content: unknown; isDraft: boolean };
      documents.set(match[1], payload);
      return { id: match[1], ...payload, categories: [] };
    },
  } as unknown as MeetRupertClient;

  return {
    client,
    storage,
    documents,
    calls,
    seedForeign(foreignOrgId: string, id: string, bytes: Buffer) {
      const key = `orgs/${foreignOrgId}/images/${id}`;
      storage.set(key, Buffer.from(bytes));
      return key;
    },
    seedDocument(title: string, content: unknown) {
      const id = randomUUID();
      documents.set(id, { title, content, isDraft: true });
      return id;
    },
  };
}
