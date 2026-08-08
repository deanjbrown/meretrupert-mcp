import { describe, it, expect, vi } from "vitest";
import {
  idToKey,
  isValidAttachmentId,
  keyToId,
  keyToRef,
  parseRefs,
  resolveRefs,
} from "../src/lib/attachmentRefs";
import { fakeId } from "./helpers/fixtures";

const ORG = "11111111-2222-3333-4444-555555555555";
const OTHER_ORG = "99999999-8888-7777-6666-555555555555";

/** A verify stub that only knows about the keys it was given. */
function verifier(existingKeys: string[]) {
  const known = new Set(existingKeys);
  return vi.fn(async (key: string) => known.has(key));
}

describe("isValidAttachmentId", () => {
  it("accepts a uuid with an allowed image extension", () => {
    expect(isValidAttachmentId(fakeId("png"))).toBe(true);
    expect(isValidAttachmentId(fakeId("jpg"))).toBe(true);
    expect(isValidAttachmentId(fakeId("webp"))).toBe(true);
    expect(isValidAttachmentId(fakeId("gif"))).toBe(true);
  });

  it("rejects ids that are not a uuid plus an allowed extension", () => {
    expect(isValidAttachmentId("not-a-uuid.png")).toBe(false);
    expect(isValidAttachmentId(fakeId("svg"))).toBe(false);
    expect(isValidAttachmentId(fakeId("jpeg"))).toBe(false); // key uses .jpg
    expect(isValidAttachmentId(fakeId("exe"))).toBe(false);
    expect(isValidAttachmentId("3f8a1c92-5b7e-4d21-9f6a-0c4e2b8d7a13")).toBe(false);
    expect(isValidAttachmentId("")).toBe(false);
  });

  it("rejects an id carrying path separators or traversal", () => {
    expect(isValidAttachmentId("../../etc/passwd")).toBe(false);
    expect(isValidAttachmentId(`../${fakeId()}`)).toBe(false);
    expect(isValidAttachmentId(`a/b/${fakeId()}`)).toBe(false);
  });
});

describe("idToKey / keyToId", () => {
  it("round-trips an id through a storage key", () => {
    const id = fakeId("png");
    const key = idToKey(ORG, id);
    expect(key).toBe(`orgs/${ORG}/images/${id}`);
    expect(keyToId(ORG, key)).toBe(id);
  });

  it("refuses to read an id out of another org's key", () => {
    // This is the tenancy boundary: a key that is well-formed but belongs to a
    // different workspace must not resolve to an id we would then treat as ours.
    const foreign = idToKey(OTHER_ORG, fakeId());
    expect(keyToId(ORG, foreign)).toBeNull();
  });

  it("returns null for a src that is not a storage key at all", () => {
    expect(keyToId(ORG, "https://example.com/cat.png")).toBeNull();
    expect(keyToId(ORG, "")).toBeNull();
  });

  it("returns null for a key with a malformed filename", () => {
    expect(keyToId(ORG, `orgs/${ORG}/images/not-a-uuid.png`)).toBeNull();
    expect(keyToId(ORG, `orgs/${ORG}/images/`)).toBeNull();
  });
});

describe("parseRefs", () => {
  it("finds every distinct ref, in first-seen order", () => {
    const a = fakeId("png", "aaaaaaaa-1111-2222-3333-444444444444");
    const b = fakeId("gif", "bbbbbbbb-1111-2222-3333-444444444444");
    const markdown = [
      `![one](attachment://${a})`,
      "text",
      `![two](attachment://${b})`,
      `![again](attachment://${a})`,
    ].join("\n");

    expect(parseRefs(markdown)).toEqual([a, b]);
  });

  it("returns nothing when there are no refs", () => {
    expect(parseRefs("# Just a heading\n\nSome prose.")).toEqual([]);
  });

  it("captures a malformed ref so it can be reported rather than left as text", () => {
    expect(parseRefs("![x](attachment://garbage)")).toEqual(["garbage"]);
  });
});

describe("resolveRefs", () => {
  it("leaves content without refs untouched and does no verification", async () => {
    const verify = verifier([]);
    const markdown = "# Title\n\nNo images here.";
    await expect(resolveRefs(markdown, ORG, { verify })).resolves.toBe(markdown);
    expect(verify).not.toHaveBeenCalled();
  });

  it("rewrites a verified ref to its storage key", async () => {
    const id = fakeId();
    const verify = verifier([idToKey(ORG, id)]);

    const result = await resolveRefs(
      `![A screenshot](attachment://${id})`,
      ORG,
      { verify },
    );

    expect(result).toBe(`![A screenshot](orgs/${ORG}/images/${id})`);
  });

  it("rewrites every occurrence of a repeated ref", async () => {
    const id = fakeId();
    const verify = verifier([idToKey(ORG, id)]);
    const result = await resolveRefs(
      `![a](attachment://${id})\n\n![b](attachment://${id})`,
      ORG,
      { verify },
    );
    expect(result).not.toContain("attachment://");
    expect([...result.matchAll(/orgs\//g)]).toHaveLength(2);
  });

  it("verifies each distinct id exactly once", async () => {
    const id = fakeId();
    const verify = verifier([idToKey(ORG, id)]);
    await resolveRefs(
      `![a](attachment://${id})\n![b](attachment://${id})\n![c](attachment://${id})`,
      ORG,
      { verify },
    );
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("fails loudly on an unknown id, naming it, and rewrites nothing", async () => {
    const known = fakeId("png", "aaaaaaaa-1111-2222-3333-444444444444");
    const unknown = fakeId("png", "dddddddd-9999-8888-7777-666666666666");
    const verify = verifier([idToKey(ORG, known)]);

    const attempt = resolveRefs(
      `![ok](attachment://${known})\n\n![bad](attachment://${unknown})`,
      ORG,
      { verify },
    );

    await expect(attempt).rejects.toThrow(new RegExp(unknown));
    await expect(attempt).rejects.toThrow(/Unknown or expired in this workspace/);
    await expect(attempt).rejects.toThrow(/No document was written/);
  });

  it("names a malformed id and explains the expected shape", async () => {
    const verify = verifier([]);
    const attempt = resolveRefs("![x](attachment://oops)", ORG, { verify });

    await expect(attempt).rejects.toThrow(/Not a valid attachment id: "oops"/);
    await expect(attempt).rejects.toThrow(/create_attachment/);
    // A malformed id must not reach the verifier as a storage key.
    expect(verify).not.toHaveBeenCalled();
  });

  it("reports every offending id at once, not just the first", async () => {
    const bad1 = fakeId("png", "dddddddd-1111-1111-1111-111111111111");
    const bad2 = fakeId("png", "eeeeeeee-2222-2222-2222-222222222222");
    const verify = verifier([]);

    const attempt = resolveRefs(
      `![a](attachment://${bad1})\n![b](attachment://${bad2})\n![c](attachment://nope)`,
      ORG,
      { verify },
    );

    await expect(attempt).rejects.toThrow(new RegExp(bad1));
    await expect(attempt).rejects.toThrow(new RegExp(bad2));
    await expect(attempt).rejects.toThrow(/"nope"/);
  });

  it("rejects another workspace's attachment", async () => {
    // The cross-tenant case. The id is well-formed, but it is resolved against
    // *our* org's prefix, so the key checked is one this workspace owns — and
    // that key does not exist. There is no input by which a caller can name
    // another org's storage path.
    const foreignId = fakeId("png", "cccccccc-1111-2222-3333-444444444444");
    const verify = verifier([idToKey(OTHER_ORG, foreignId)]);

    const attempt = resolveRefs(`![x](attachment://${foreignId})`, ORG, { verify });

    await expect(attempt).rejects.toThrow(/Unknown or expired in this workspace/);
    expect(verify).toHaveBeenCalledWith(idToKey(ORG, foreignId));
    expect(verify).not.toHaveBeenCalledWith(idToKey(OTHER_ORG, foreignId));
  });

  it("surfaces a verification error rather than assuming the image is fine", async () => {
    const id = fakeId();
    const verify = vi.fn(async () => {
      throw new Error("media token request failed: HTTP 503");
    });

    const attempt = resolveRefs(`![x](attachment://${id})`, ORG, { verify });
    await expect(attempt).rejects.toThrow(/Could not be verified/);
    await expect(attempt).rejects.toThrow(/HTTP 503/);
  });
});

describe("keyToRef", () => {
  it("builds the ref form create_attachment hands back", () => {
    expect(keyToRef(fakeId("png"))).toBe(`attachment://${fakeId("png")}`);
  });
});
