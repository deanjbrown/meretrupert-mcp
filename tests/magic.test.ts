import { describe, it, expect } from "vitest";
import {
  assertTypeMatchesExtension,
  describeRejectedType,
  detectContentType,
  extensionFor,
  isAllowedContentType,
  looksLikeSvg,
} from "../src/lib/magic";
import {
  docxBytes,
  gifBytes,
  jpegBytes,
  pdfBytes,
  pngBytes,
  svgBytes,
  webpBytes,
} from "./helpers/fixtures";

describe("detectContentType", () => {
  it("identifies each accepted image type from its magic bytes", () => {
    expect(detectContentType(pngBytes())).toBe("image/png");
    expect(detectContentType(jpegBytes())).toBe("image/jpeg");
    expect(detectContentType(gifBytes())).toBe("image/gif");
    expect(detectContentType(webpBytes())).toBe("image/webp");
  });

  it("returns null for formats the platform cannot store", () => {
    expect(detectContentType(pdfBytes())).toBeNull();
    expect(detectContentType(docxBytes())).toBeNull();
    expect(detectContentType(svgBytes())).toBeNull();
    expect(detectContentType(Buffer.from("hello world"))).toBeNull();
  });

  it("does not accept a truncated signature", () => {
    // The first 4 bytes of a PNG signature are not enough to claim it is a PNG.
    expect(detectContentType(pngBytes().subarray(0, 4))).toBeNull();
    expect(detectContentType(Buffer.alloc(0))).toBeNull();
  });

  it("requires WEBP's second signature block, not just RIFF", () => {
    const riffOnly = Buffer.alloc(16);
    riffOnly.write("RIFF", 0, "ascii");
    riffOnly.write("AVI ", 8, "ascii");
    expect(detectContentType(riffOnly)).toBeNull();
  });
});

describe("describeRejectedType", () => {
  it("names what was found so a rejection is actionable", () => {
    expect(describeRejectedType(pdfBytes())).toBe("PDF");
    expect(describeRejectedType(docxBytes())).toContain(".docx");
    expect(describeRejectedType(svgBytes())).toBe("SVG");
    expect(describeRejectedType(Buffer.from("plain text here"))).toBe("plain text");
  });

  it("falls back to a generic label rather than guessing", () => {
    expect(describeRejectedType(Buffer.from([0x9a, 0x00, 0xfe, 0x12]))).toBe(
      "an unrecognised format",
    );
  });
});

describe("looksLikeSvg", () => {
  it("detects SVG with and without an XML declaration", () => {
    expect(looksLikeSvg(Buffer.from("<svg xmlns='...'></svg>"))).toBe(true);
    expect(looksLikeSvg(svgBytes())).toBe(true);
    expect(looksLikeSvg(Buffer.from("\n  <svg>"))).toBe(true);
  });

  it("does not mistake other XML for SVG", () => {
    expect(looksLikeSvg(Buffer.from('<?xml version="1.0"?><rss></rss>'))).toBe(false);
    expect(looksLikeSvg(pngBytes())).toBe(false);
  });
});

describe("assertTypeMatchesExtension", () => {
  it("accepts a matching extension", () => {
    expect(() => assertTypeMatchesExtension("image/png", "shot.png")).not.toThrow();
    expect(() => assertTypeMatchesExtension("image/jpeg", "shot.jpg")).not.toThrow();
    expect(() => assertTypeMatchesExtension("image/jpeg", "shot.jpeg")).not.toThrow();
    expect(() => assertTypeMatchesExtension("image/png", "SHOT.PNG")).not.toThrow();
  });

  it("rejects a file whose extension contradicts its bytes", () => {
    // The case that matters: JPEG bytes wearing a .png name.
    expect(() => assertTypeMatchesExtension("image/jpeg", "screenshot.png")).toThrow(
      /extension says \.png but the file's magic bytes are image\/jpeg/,
    );
  });

  it("allows an absent or unrelated extension, since bytes are authoritative", () => {
    expect(() => assertTypeMatchesExtension("image/png", "screenshot")).not.toThrow();
    expect(() => assertTypeMatchesExtension("image/png", "blob.dat")).not.toThrow();
  });
});

describe("extensionFor / isAllowedContentType", () => {
  it("maps each accepted type to the extension used in the storage key", () => {
    expect(extensionFor("image/png")).toBe("png");
    expect(extensionFor("image/jpeg")).toBe("jpg");
    expect(extensionFor("image/webp")).toBe("webp");
    expect(extensionFor("image/gif")).toBe("gif");
  });

  it("gates on the platform's allowlist", () => {
    expect(isAllowedContentType("image/png")).toBe(true);
    expect(isAllowedContentType("image/svg+xml")).toBe(false);
    expect(isAllowedContentType("application/pdf")).toBe(false);
  });
});
