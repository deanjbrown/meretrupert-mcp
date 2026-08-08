import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAttachmentHandler,
  listAttachmentsHandler,
  downloadAttachmentHandler,
  deleteAttachmentHandler,
} from "../src/tools/attachments";
import {
  createDocumentHandler,
  updateDocumentHandler,
  readDocumentHandler,
} from "../src/tools/documents";
import { resetRegistry } from "../src/lib/attachmentRegistry";
import { markdownToTiptap } from "../src/lib/tiptap";
import { makeFakeClient, type FakeClient } from "./helpers/fakeClient";
import { docxBytes, fakeId, jpegBytes, pngBytes } from "./helpers/fixtures";

const ORG = "11111111-2222-3333-4444-555555555555";
const OTHER_ORG = "99999999-8888-7777-6666-555555555555";

let sandbox: string;
let allowed: string;
let fake: FakeClient;

beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "mr-tools-"));
  allowed = join(sandbox, "allowed");
  await mkdir(allowed);
  process.env.MEETRUPERT_ATTACHMENT_DIRS = allowed;
  delete process.env.MEETRUPERT_ATTACHMENT_MAX_BYTES;
  fake = makeFakeClient(ORG);
  resetRegistry();
  // create_attachment logs metadata to stderr; keep the test output readable.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.MEETRUPERT_ATTACHMENT_DIRS;
  delete process.env.MEETRUPERT_ATTACHMENT_MAX_BYTES;
  await rm(sandbox, { recursive: true, force: true });
});

/** Write a fixture into the allowlist and return its path. */
async function fixtureFile(name: string, bytes: Buffer): Promise<string> {
  const path = join(allowed, name);
  await writeFile(path, bytes);
  return path;
}

function parseResult(output: string): Record<string, string | number> {
  return JSON.parse(output.slice(0, output.indexOf("}") + 1));
}

describe("create_attachment", () => {
  it("uploads from a path and returns verifiable metadata", async () => {
    const bytes = pngBytes(4096);
    const path = await fixtureFile("shot.png", bytes);

    const output = await createAttachmentHandler({ path }, fake.client);
    const result = parseResult(output);

    expect(result.contentType).toBe("image/png");
    expect(result.contentLength).toBe(4096);
    expect(result.filename).toBe("shot.png");
    // The checksum must be of the file's real bytes, so the caller can compare it
    // against the source independently.
    expect(result.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(String(result.attachmentId)).toMatch(
      /^[0-9a-f-]{36}\.png$/,
    );
    expect(String(result.markdownRef)).toBe(
      `![shot.png](attachment://${result.attachmentId})`,
    );
    expect(fake.storage.size).toBe(1);
  });

  it("uses the caption in markdownRef when given", async () => {
    const path = await fixtureFile("shot.png", pngBytes());
    const output = await createAttachmentHandler(
      { path, caption: "Step 4 — poll fileset, 500" },
      fake.client,
    );
    expect(output).toContain("![Step 4 — poll fileset, 500](attachment://");
  });

  it("requires exactly one source", async () => {
    await expect(createAttachmentHandler({}, fake.client)).rejects.toThrow(
      /Provide exactly one source/,
    );
    await expect(
      createAttachmentHandler(
        { path: "/a.png", source_url: "https://e/a.png" },
        fake.client,
      ),
    ).rejects.toThrow(/exactly one of path or source_url, not both/);
  });

  it("tells the caller not to pass image data inline", async () => {
    // The whole point of the feature — the guidance has to be in the error too,
    // not only the tool description.
    await expect(createAttachmentHandler({}, fake.client)).rejects.toThrow(
      /Image data cannot be passed inline/,
    );
  });

  it("rejects a non-image before ever calling presign", async () => {
    const path = await fixtureFile("form.docx", docxBytes());

    await expect(createAttachmentHandler({ path }, fake.client)).rejects.toThrow(
      /ZIP container/,
    );
    expect(fake.calls.presign).toBe(0);
    expect(fake.calls.put).toBe(0);
  });

  it("rejects an extension/magic-byte mismatch before uploading", async () => {
    const path = await fixtureFile("screenshot.png", jpegBytes());

    await expect(createAttachmentHandler({ path }, fake.client)).rejects.toThrow(
      /magic bytes are image\/jpeg/,
    );
    expect(fake.calls.presign).toBe(0);
  });

  it("refuses a path outside the allowlist", async () => {
    const elsewhere = join(sandbox, "elsewhere.png");
    await writeFile(elsewhere, pngBytes());

    await expect(
      createAttachmentHandler({ path: elsewhere }, fake.client),
    ).rejects.toThrow(/outside every directory in MEETRUPERT_ATTACHMENT_DIRS/);
    expect(fake.storage.size).toBe(0);
  });

  it("never logs attachment bytes", async () => {
    const path = await fixtureFile("shot.png", pngBytes(256));
    await createAttachmentHandler({ path }, fake.client);

    const logged = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(logged).toContain("shot.png");
    expect(logged).toContain("256 bytes");
    expect(logged).toContain("sha256");
    // The PNG signature must not appear in any log line.
    expect(logged).not.toContain("\x89PNG");
    expect(logged).not.toMatch(/[\x00-\x08\x0e-\x1f]/);
  });
});

describe("round-trip integrity", () => {
  it("downloads back bytes whose sha256 matches the original file", async () => {
    const original = pngBytes(8192);
    const source = await fixtureFile("original.png", original);

    const created = parseResult(
      await createAttachmentHandler({ path: source }, fake.client),
    );

    const destPath = join(allowed, "roundtrip.png");
    const downloaded = parseResult(
      await downloadAttachmentHandler(
        { attachmentId: String(created.attachmentId), destPath },
        fake.client,
      ),
    );

    expect(downloaded.contentLength).toBe(created.contentLength);
    expect(downloaded.sha256).toBe(created.sha256);

    // And the file actually on disk matches too — not just the reported number.
    const written = await readFile(destPath);
    expect(createHash("sha256").update(written).digest("hex")).toBe(
      created.sha256,
    );
    expect(written.equals(original)).toBe(true);
  });

  it("survives a size that would be corrupted by base64 in a tool argument", async () => {
    // 18,880 bytes is the payload that arrived as 7,312 in the testing that
    // prompted this feature. Reading server-side, the count is exact.
    const original = pngBytes(18_880);
    const source = await fixtureFile("big.png", original);

    const created = parseResult(
      await createAttachmentHandler({ path: source }, fake.client),
    );
    expect(created.contentLength).toBe(18_880);

    const destPath = join(allowed, "big-out.png");
    const downloaded = parseResult(
      await downloadAttachmentHandler(
        { attachmentId: String(created.attachmentId), destPath },
        fake.client,
      ),
    );
    expect(downloaded.sha256).toBe(created.sha256);
    expect((await readFile(destPath)).length).toBe(18_880);
  });
});

describe("download_attachment", () => {
  it("rejects a malformed id", async () => {
    await expect(
      downloadAttachmentHandler(
        { attachmentId: "not-an-id", destPath: join(allowed, "x.png") },
        fake.client,
      ),
    ).rejects.toThrow(/not a valid attachment id/);
  });

  it("refuses to write outside the allowlist", async () => {
    const path = await fixtureFile("shot.png", pngBytes());
    const created = parseResult(
      await createAttachmentHandler({ path }, fake.client),
    );

    await expect(
      downloadAttachmentHandler(
        {
          attachmentId: String(created.attachmentId),
          destPath: join(sandbox, "escaped.png"),
        },
        fake.client,
      ),
    ).rejects.toThrow(/MEETRUPERT_ATTACHMENT_DIRS/);
  });

  it("requires an absolute destPath", async () => {
    await expect(
      downloadAttachmentHandler(
        { attachmentId: fakeId(), destPath: "relative.png" },
        fake.client,
      ),
    ).rejects.toThrow(/must be absolute/);
  });

  it("returns a signed URL when asked, and flags it as a credential", async () => {
    const path = await fixtureFile("shot.png", pngBytes());
    const created = parseResult(
      await createAttachmentHandler({ path }, fake.client),
    );

    const output = await downloadAttachmentHandler(
      { attachmentId: String(created.attachmentId), signedUrl: true },
      fake.client,
    );
    expect(output).toContain("https://api.test/organisations/");
    expect(output).toContain("Treat this URL as a credential");
  });

  it("rejects a signed URL request for an attachment in another workspace", async () => {
    const foreignId = fakeId("png", "cccccccc-1111-2222-3333-444444444444");
    fake.seedForeign(OTHER_ORG, foreignId, pngBytes());

    await expect(
      downloadAttachmentHandler(
        { attachmentId: foreignId, signedUrl: true },
        fake.client,
      ),
    ).rejects.toThrow(/No attachment .* in this workspace/);
  });

  it("rejects a download of another workspace's attachment", async () => {
    const foreignId = fakeId("png", "cccccccc-1111-2222-3333-444444444444");
    fake.seedForeign(OTHER_ORG, foreignId, pngBytes());

    await expect(
      downloadAttachmentHandler(
        { attachmentId: foreignId, destPath: join(allowed, "stolen.png") },
        fake.client,
      ),
    ).rejects.toThrow(/no such image in this workspace/);
  });
});

describe("document integration", () => {
  async function attach(name = "shot.png"): Promise<string> {
    const path = await fixtureFile(name, pngBytes(512));
    const created = parseResult(
      await createAttachmentHandler({ path }, fake.client),
    );
    return String(created.attachmentId);
  }

  it("saves a document with a resolved image reference", async () => {
    const id = await attach();

    const output = await createDocumentHandler(
      {
        title: "New Defect Form",
        content: `# Steps\n\n![Poll fileset](attachment://${id})\n`,
      },
      fake.client,
    );

    expect(output).toContain("Created document");
    const [document] = [...fake.documents.values()];
    const stored = JSON.stringify(document.content);
    // The stored src must be the bare storage key, which is what the platform's
    // own editor persists.
    expect(stored).toContain(`orgs/${ORG}/images/${id}`);
    expect(stored).not.toContain("attachment://");
  });

  it("fails loudly on an unknown id and saves nothing", async () => {
    const unknown = fakeId("png", "dddddddd-9999-8888-7777-666666666666");

    await expect(
      createDocumentHandler(
        { title: "Broken", content: `![x](attachment://${unknown})` },
        fake.client,
      ),
    ).rejects.toThrow(new RegExp(unknown));

    expect(fake.calls.post).toBe(0);
    expect(fake.documents.size).toBe(0);
  });

  it("fails update_document on an unknown id without writing", async () => {
    const documentId = fake.seedDocument("Existing", markdownToTiptap("Original"));
    const unknown = fakeId("png", "dddddddd-9999-8888-7777-666666666666");

    await expect(
      updateDocumentHandler(
        { documentId, content: `![x](attachment://${unknown})` },
        fake.client,
      ),
    ).rejects.toThrow(/Unknown or expired in this workspace/);

    expect(fake.calls.putDoc).toBe(0);
    expect(fake.documents.get(documentId)?.content).toEqual(
      markdownToTiptap("Original"),
    );
  });

  it("rejects a document referencing another workspace's attachment", async () => {
    const foreignId = fakeId("png", "cccccccc-1111-2222-3333-444444444444");
    fake.seedForeign(OTHER_ORG, foreignId, pngBytes());

    await expect(
      createDocumentHandler(
        { title: "Cross tenant", content: `![x](attachment://${foreignId})` },
        fake.client,
      ),
    ).rejects.toThrow(/Unknown or expired in this workspace/);
    expect(fake.calls.post).toBe(0);
  });

  it("round-trips a document through read and update without losing images", async () => {
    const id = await attach();
    await createDocumentHandler(
      { title: "Guide", content: `# Guide\n\n![A screenshot](attachment://${id})` },
      fake.client,
    );
    const [documentId] = [...fake.documents.keys()];

    // Read it back: the image must come out as a ref, not vanish.
    const read = await readDocumentHandler({ documentId }, fake.client);
    expect(read).toContain(`![A screenshot](attachment://${id})`);

    // Feed that same body straight back in, as an editing client would.
    const body = read.slice(read.indexOf("── Content ──") + 14).trim();
    await updateDocumentHandler({ documentId, content: body }, fake.client);

    const stored = JSON.stringify(fake.documents.get(documentId)?.content);
    expect(stored).toContain(`orgs/${ORG}/images/${id}`);
  });
});

describe("list_attachments", () => {
  it("reports each image with its id and storage status", async () => {
    const path = await fixtureFile("shot.png", pngBytes());
    const created = parseResult(
      await createAttachmentHandler({ path }, fake.client),
    );
    const id = String(created.attachmentId);

    await createDocumentHandler(
      { title: "Doc", content: `![Alt text](attachment://${id})` },
      fake.client,
    );
    const [documentId] = [...fake.documents.keys()];

    const output = await listAttachmentsHandler({ documentId }, fake.client);
    expect(output).toContain("1 image(s)");
    expect(output).toContain(`attachmentId: ${id}`);
    expect(output).toContain("Alt text");
    expect(output).toContain("status: stored");
  });

  it("flags an image whose object is missing from storage", async () => {
    const id = fakeId();
    const documentId = fake.seedDocument("Doc", {
      type: "doc",
      content: [
        { type: "image", attrs: { src: `orgs/${ORG}/images/${id}`, alt: "gone" } },
      ],
    });

    const output = await listAttachmentsHandler({ documentId }, fake.client);
    expect(output).toContain("MISSING from storage");
  });

  it("reports an external image src rather than hiding it", async () => {
    const documentId = fake.seedDocument("Doc", {
      type: "doc",
      content: [
        {
          type: "image",
          attrs: { src: "https://example.com/cat.png", alt: "external" },
        },
      ],
    });

    const output = await listAttachmentsHandler({ documentId }, fake.client);
    expect(output).toContain("https://example.com/cat.png");
    expect(output).toContain("not an attachment in this workspace");
  });

  it("says so when a document has no images", async () => {
    const documentId = fake.seedDocument("Plain", markdownToTiptap("Just text"));
    await expect(
      listAttachmentsHandler({ documentId }, fake.client),
    ).resolves.toContain("contains no images");
  });
});

describe("delete_attachment", () => {
  it("unlinks the image and states plainly that the object remains", async () => {
    const path = await fixtureFile("shot.png", pngBytes());
    const created = parseResult(
      await createAttachmentHandler({ path }, fake.client),
    );
    const id = String(created.attachmentId);

    await createDocumentHandler(
      { title: "Doc", content: `Text\n\n![x](attachment://${id})` },
      fake.client,
    );
    const [documentId] = [...fake.documents.keys()];

    const output = await deleteAttachmentHandler(
      { attachmentId: id, documentId },
      fake.client,
    );

    expect(output).toContain("Removed the reference");
    expect(output).toContain("was NOT deleted");
    expect(output).toContain("requires a");

    // Reference gone from the document…
    expect(JSON.stringify(fake.documents.get(documentId)?.content)).not.toContain(
      id,
    );
    // …but the object is still in storage, which is what the message claims.
    expect(fake.storage.has(`orgs/${ORG}/images/${id}`)).toBe(true);
  });

  it("leaves other content intact", async () => {
    const keep = await (async () => {
      const p = await fixtureFile("keep.png", pngBytes(600));
      return String(
        parseResult(await createAttachmentHandler({ path: p }, fake.client))
          .attachmentId,
      );
    })();
    const drop = await (async () => {
      const p = await fixtureFile("drop.png", pngBytes(700));
      return String(
        parseResult(await createAttachmentHandler({ path: p }, fake.client))
          .attachmentId,
      );
    })();

    await createDocumentHandler(
      {
        title: "Doc",
        content: `# Title\n\n![keep](attachment://${keep})\n\n![drop](attachment://${drop})`,
      },
      fake.client,
    );
    const [documentId] = [...fake.documents.keys()];

    await deleteAttachmentHandler(
      { attachmentId: drop, documentId },
      fake.client,
    );

    const stored = JSON.stringify(fake.documents.get(documentId)?.content);
    expect(stored).toContain(keep);
    expect(stored).not.toContain(drop);
    expect(stored).toContain("Title");
  });

  it("refuses when the document does not reference the attachment", async () => {
    const documentId = fake.seedDocument("Doc", markdownToTiptap("No images"));

    await expect(
      deleteAttachmentHandler(
        { attachmentId: fakeId(), documentId },
        fake.client,
      ),
    ).rejects.toThrow(/does not reference attachment/);
    expect(fake.calls.putDoc).toBe(0);
  });
});
