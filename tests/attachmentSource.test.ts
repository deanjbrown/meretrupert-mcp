import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  assertResponseFetchable,
  collectCapped,
  fetchFromUrl,
  isBlockedAddress,
  readFromPath,
} from "../src/lib/attachmentSource";
import { docxBytes, jpegBytes, pngBytes, svgBytes } from "./helpers/fixtures";

let sandbox: string;
let allowed: string;
let outside: string;

beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "mr-attach-"));
  allowed = join(sandbox, "allowed");
  outside = join(sandbox, "outside");
  await mkdir(allowed);
  await mkdir(outside);
  process.env.MEETRUPERT_ATTACHMENT_DIRS = allowed;
  delete process.env.MEETRUPERT_ATTACHMENT_MAX_BYTES;
});

afterEach(async () => {
  delete process.env.MEETRUPERT_ATTACHMENT_DIRS;
  delete process.env.MEETRUPERT_ATTACHMENT_MAX_BYTES;
  await rm(sandbox, { recursive: true, force: true });
});

describe("readFromPath — allowlist", () => {
  it("fails closed when no allowlist is configured", async () => {
    delete process.env.MEETRUPERT_ATTACHMENT_DIRS;
    const file = join(allowed, "shot.png");
    await writeFile(file, pngBytes());

    // The default must refuse even a path that would otherwise be fine.
    await expect(readFromPath(file)).rejects.toThrow(
      /disabled: no allowlist is configured.*MEETRUPERT_ATTACHMENT_DIRS/s,
    );
  });

  it("reads a file inside the allowlist", async () => {
    const file = join(allowed, "shot.png");
    await writeFile(file, pngBytes(128));

    const result = await readFromPath(file);
    expect(result.contentType).toBe("image/png");
    expect(result.contentLength).toBe(128);
    expect(result.filename).toBe("shot.png");
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reads a file in a nested subdirectory of an allowed root", async () => {
    const nested = join(allowed, "a", "b");
    await mkdir(nested, { recursive: true });
    const file = join(nested, "deep.png");
    await writeFile(file, pngBytes());

    await expect(readFromPath(file)).resolves.toMatchObject({
      contentType: "image/png",
    });
  });

  it("supports several allowlist entries", async () => {
    const second = join(sandbox, "second");
    await mkdir(second);
    process.env.MEETRUPERT_ATTACHMENT_DIRS = [allowed, second].join(
      process.platform === "win32" ? ";" : ":",
    );

    const file = join(second, "shot.png");
    await writeFile(file, pngBytes());
    await expect(readFromPath(file)).resolves.toMatchObject({
      contentType: "image/png",
    });
  });
});

describe("readFromPath — traversal", () => {
  it("rejects a path outside the allowlist", async () => {
    const file = join(outside, "secret.png");
    await writeFile(file, pngBytes());

    await expect(readFromPath(file)).rejects.toThrow(
      /outside every directory in MEETRUPERT_ATTACHMENT_DIRS/,
    );
  });

  it("rejects a `..` escape that resolves out of the allowlist", async () => {
    const file = join(outside, "secret.png");
    await writeFile(file, pngBytes());

    const traversal = join(allowed, "..", "outside", "secret.png");
    await expect(readFromPath(traversal)).rejects.toThrow(
      /outside every directory in MEETRUPERT_ATTACHMENT_DIRS/,
    );
  });

  it("rejects a relative path outright", async () => {
    await expect(readFromPath("shot.png")).rejects.toThrow(/must be absolute/);
    await expect(readFromPath("../../etc/passwd")).rejects.toThrow(
      /must be absolute/,
    );
  });

  it("rejects a symlink inside the allowlist pointing outside it", async () => {
    const target = join(outside, "secret.png");
    await writeFile(target, pngBytes());
    const link = join(allowed, "innocent.png");

    try {
      await symlink(target, link);
    } catch {
      // Windows needs elevation or developer mode for symlinks; skip if denied.
      return;
    }

    // Containment is checked against the realpath, so the link cannot smuggle
    // the read out of the allowlist.
    await expect(readFromPath(link)).rejects.toThrow(
      /outside every directory in MEETRUPERT_ATTACHMENT_DIRS/,
    );
  });

  it("rejects a sibling directory that merely shares a name prefix", async () => {
    // `startsWith` containment would let "<allowed>-evil" pass; segment-wise
    // comparison must not.
    const evil = `${allowed}-evil`;
    await mkdir(evil);
    const file = join(evil, "shot.png");
    await writeFile(file, pngBytes());

    await expect(readFromPath(file)).rejects.toThrow(
      /outside every directory in MEETRUPERT_ATTACHMENT_DIRS/,
    );
  });

  it("does not distinguish a missing file from an unreadable one", async () => {
    // Both report the same thing, so the error cannot be used to map the disk.
    await expect(readFromPath(join(allowed, "nope.png"))).rejects.toThrow(
      /no such readable file/,
    );
    await expect(readFromPath(join(outside, "nope.png"))).rejects.toThrow(
      /no such readable file/,
    );
  });

  it("rejects a directory", async () => {
    await expect(readFromPath(allowed)).rejects.toThrow(/not a regular file/);
  });
});

describe("readFromPath — content validation", () => {
  it("rejects a file whose extension disagrees with its bytes", async () => {
    const file = join(allowed, "screenshot.png");
    await writeFile(file, jpegBytes());

    await expect(readFromPath(file)).rejects.toThrow(
      /extension says \.png but the file's magic bytes are image\/jpeg/,
    );
  });

  it("rejects SVG, naming it", async () => {
    const file = join(allowed, "diagram.svg");
    await writeFile(file, svgBytes());

    await expect(readFromPath(file)).rejects.toThrow(/detected SVG/);
  });

  it("rejects a non-image file, naming what it found", async () => {
    const file = join(allowed, "form.docx");
    await writeFile(file, docxBytes());

    await expect(readFromPath(file)).rejects.toThrow(/ZIP container/);
    await expect(readFromPath(file)).rejects.toThrow(
      /requires a platform change/,
    );
  });

  it("rejects an empty file", async () => {
    const file = join(allowed, "empty.png");
    await writeFile(file, Buffer.alloc(0));

    await expect(readFromPath(file)).rejects.toThrow(/0 bytes/);
  });
});

describe("size cap", () => {
  it("rejects a file over the cap on the path input", async () => {
    process.env.MEETRUPERT_ATTACHMENT_MAX_BYTES = "512";
    const file = join(allowed, "big.png");
    await writeFile(file, pngBytes(2048));

    await expect(readFromPath(file)).rejects.toThrow(
      /exceeds the 512 B attachment size limit/,
    );
  });

  it("accepts a file exactly at the cap", async () => {
    process.env.MEETRUPERT_ATTACHMENT_MAX_BYTES = "512";
    const file = join(allowed, "exact.png");
    await writeFile(file, pngBytes(512));

    await expect(readFromPath(file)).resolves.toMatchObject({
      contentLength: 512,
    });
  });

  it("aborts mid-stream once the cap is passed, without reading the rest", async () => {
    process.env.MEETRUPERT_ATTACHMENT_MAX_BYTES = "1000";

    let chunksYielded = 0;
    let destroyed = false;
    async function* body() {
      // 10 chunks of 300 bytes: the cap breaks during the fourth.
      for (let i = 0; i < 10; i++) {
        chunksYielded++;
        yield Buffer.alloc(300, i);
      }
    }

    await expect(
      collectCapped(body(), "test source", () => {
        destroyed = true;
      }),
    ).rejects.toThrow(/exceeds the 1000 B attachment size limit/);

    // The whole body must not have been consumed — this is the case a
    // check-after-download would miss entirely.
    expect(chunksYielded).toBe(4);
    expect(destroyed).toBe(true);
  });

  it("reports how far it got, flagging that the source may be larger", async () => {
    process.env.MEETRUPERT_ATTACHMENT_MAX_BYTES = "100";
    async function* body() {
      yield Buffer.alloc(250);
    }
    await expect(collectCapped(body(), "test source")).rejects.toThrow(
      /stopped after 250 B; the source may be larger still/,
    );
  });
});

describe("isBlockedAddress", () => {
  it("blocks loopback, private, link-local, CGNAT and metadata addresses", () => {
    for (const address of [
      "127.0.0.1",
      "127.1.2.3",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254", // cloud metadata
      "169.254.1.1",
      "100.64.0.1", // CGNAT
      "0.0.0.0",
      "224.0.0.1", // multicast
      "255.255.255.255",
      "::1",
      "::",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
    ]) {
      expect(isBlockedAddress(address), `${address} must be blocked`).toBe(true);
    }
  });

  it("blocks IPv4-mapped IPv6 forms that smuggle a loopback address", () => {
    expect(isBlockedAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedAddress("::ffff:7f00:1")).toBe(true);
    expect(isBlockedAddress("::ffff:169.254.169.254")).toBe(true);
    expect(isBlockedAddress("::ffff:a00:1")).toBe(true);
  });

  it("allows ordinary public addresses", () => {
    expect(isBlockedAddress("1.1.1.1")).toBe(false);
    expect(isBlockedAddress("8.8.8.8")).toBe(false);
    expect(isBlockedAddress("172.15.0.1")).toBe(false); // just below RFC1918
    expect(isBlockedAddress("172.32.0.1")).toBe(false); // just above
    expect(isBlockedAddress("2606:4700::1111")).toBe(false);
  });

  it("refuses anything that is not a parseable address", () => {
    expect(isBlockedAddress("not-an-ip")).toBe(true);
    expect(isBlockedAddress("")).toBe(true);
  });
});

describe("fetchFromUrl — SSRF guards", () => {
  it("rejects a non-HTTPS scheme", async () => {
    await expect(fetchFromUrl("http://example.com/a.png")).rejects.toThrow(
      /only https:\/\/ is allowed/,
    );
    await expect(fetchFromUrl("file:///etc/passwd")).rejects.toThrow(
      /only https:\/\/ is allowed/,
    );
  });

  it("rejects a blocked IP literal, naming the address", async () => {
    await expect(fetchFromUrl("https://127.0.0.1/a.png")).rejects.toThrow(
      /127\.0\.0\.1 is in a blocked range/,
    );
    await expect(
      fetchFromUrl("https://169.254.169.254/latest/meta-data/"),
    ).rejects.toThrow(/169\.254\.169\.254 is in a blocked range/);
    await expect(fetchFromUrl("https://10.0.0.5/internal.png")).rejects.toThrow(
      /blocked range/,
    );
  });

  it("rejects a bracketed IPv6 loopback literal", async () => {
    await expect(fetchFromUrl("https://[::1]/a.png")).rejects.toThrow(
      /blocked range/,
    );
  });

  it("rejects a hostname that resolves only to a blocked address", async () => {
    // Exercises the pinned lookup: "localhost" is not an IP literal, so this can
    // only be caught after resolution.
    await expect(fetchFromUrl("https://localhost/a.png")).rejects.toThrow(
      /resolves only to blocked addresses|blocked range/,
    );
  });

  it("rejects a malformed URL", async () => {
    await expect(fetchFromUrl("not a url")).rejects.toThrow(/not a valid URL/);
  });

  it("redacts credentials and query strings from error messages", async () => {
    // URLs reach stderr and tool output; a presigned URL's query string is itself
    // a bearer credential.
    const url = "http://user:hunter2@example.com/a.png?token=secret";
    await expect(fetchFromUrl(url)).rejects.toThrow(/query-redacted/);
    await expect(fetchFromUrl(url)).rejects.not.toThrow(/hunter2/);
    await expect(fetchFromUrl(url)).rejects.not.toThrow(/token=secret/);
  });
});

describe("assertResponseFetchable", () => {
  it("refuses to follow a redirect", () => {
    expect(() =>
      assertResponseFetchable(302, { location: "https://10.0.0.1/x" }, "https://e/x"),
    ).toThrow(/302 redirect.*Redirects are not followed/s);
  });

  it("names the redirect target so the refusal is diagnosable", () => {
    expect(() =>
      assertResponseFetchable(301, { location: "https://elsewhere/y" }, "https://e/x"),
    ).toThrow(/to https:\/\/elsewhere\/y/);
  });

  it("rejects a non-2xx status", () => {
    expect(() => assertResponseFetchable(404, {}, "https://e/x")).toThrow(
      /HTTP 404/,
    );
    expect(() => assertResponseFetchable(500, {}, "https://e/x")).toThrow(
      /HTTP 500/,
    );
    expect(() => assertResponseFetchable(undefined, {}, "https://e/x")).toThrow(
      /no status/,
    );
  });

  it("rejects early when Content-Length already exceeds the cap", () => {
    process.env.MEETRUPERT_ATTACHMENT_MAX_BYTES = "1024";
    expect(() =>
      assertResponseFetchable(200, { "content-length": "99999" }, "https://e/x"),
    ).toThrow(/declares 97\.7 KB, over the 1\.0 KB limit/);
  });

  it("accepts a 200 within the cap", () => {
    expect(() =>
      assertResponseFetchable(200, { "content-length": "100" }, "https://e/x"),
    ).not.toThrow();
    expect(() => assertResponseFetchable(206, {}, "https://e/x")).not.toThrow();
  });
});

describe("path separator handling", () => {
  it("uses the platform's list delimiter", async () => {
    // A Windows path contains ':' after the drive letter, so splitting on ':'
    // there would corrupt every entry.
    const delimiter = process.platform === "win32" ? ";" : ":";
    process.env.MEETRUPERT_ATTACHMENT_DIRS = `${allowed}${delimiter}${outside}`;
    const file = join(outside, "shot.png");
    await writeFile(file, pngBytes());
    await expect(readFromPath(file)).resolves.toMatchObject({
      contentType: "image/png",
    });
    expect(allowed).toContain(sep);
  });
});
