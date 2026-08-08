/**
 * Content-type detection from magic bytes.
 *
 * The file extension is caller-controlled and therefore not evidence of
 * anything — a `.png` can carry JPEG bytes, or HTML. We determine the type from
 * the leading bytes and cross-check it against the extension, rejecting on
 * mismatch (see assertTypeMatchesExtension below).
 *
 * The platform accepts exactly four image types, so this is hand-rolled rather
 * than pulling in a dependency. SVG and a couple of common non-image container
 * formats are detected *only* so a rejection can name what was actually found —
 * they are never accepted.
 */

import { ATTACHMENT_ALLOWED_TYPES, type AttachmentContentType } from "./constants";

/** Extension persisted in the storage key for each accepted type. */
const EXTENSION_FOR: Record<AttachmentContentType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/**
 * Extensions a caller might plausibly use for each type. Checked as a set so
 * `.jpeg` and `.jpg` are equally valid for JPEG.
 */
const EXTENSIONS_FOR: Record<AttachmentContentType, readonly string[]> = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/webp": ["webp"],
  "image/gif": ["gif"],
};

export function extensionFor(contentType: AttachmentContentType): string {
  return EXTENSION_FOR[contentType];
}

export function isAllowedContentType(
  value: string,
): value is AttachmentContentType {
  return (ATTACHMENT_ALLOWED_TYPES as readonly string[]).includes(value);
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((byte, i) => bytes[i] === byte);
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Detect one of the four accepted image types. Returns null for anything else —
 * including formats {@link describeRejectedType} can name.
 */
export function detectContentType(
  bytes: Uint8Array,
): AttachmentContentType | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  // JPEG: FF D8 FF (SOI + first marker)
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  // GIF: "GIF87a" / "GIF89a"
  if (asciiAt(bytes, 0, "GIF87a") || asciiAt(bytes, 0, "GIF89a")) {
    return "image/gif";
  }
  // WEBP: "RIFF" <4-byte size> "WEBP"
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP")) {
    return "image/webp";
  }
  return null;
}

/**
 * Best-effort label for bytes we are about to reject, so the error can say what
 * was found instead of a bare "unsupported". Never used to accept anything.
 */
export function describeRejectedType(bytes: Uint8Array): string {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46])) return "PDF";
  // Both .docx and .xlsx are ZIP containers; we can't tell them apart cheaply.
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    return "a ZIP container (.docx / .xlsx / .zip)";
  }
  if (looksLikeSvg(bytes)) return "SVG";
  if (startsWith(bytes, [0xd7, 0xcd, 0xc6, 0x9a])) return "WMF";
  if (startsWith(bytes, [0x01, 0x00, 0x00, 0x00])) return "EMF";
  if (startsWith(bytes, [0x42, 0x4d])) return "BMP";
  if (asciiAt(bytes, 0, "II*\0") || asciiAt(bytes, 0, "MM\0*")) return "TIFF";
  if (isProbablyUtf8Text(bytes)) return "plain text";
  return "an unrecognised format";
}

/**
 * SVG is XML, so there is no fixed signature — sniff a leading `<svg` or an XML
 * declaration followed by `<svg` within the first chunk. Deliberately loose:
 * this only feeds a rejection message, and the platform's content-type
 * allowlist would refuse SVG regardless.
 */
export function looksLikeSvg(bytes: Uint8Array): boolean {
  const head = Buffer.from(
    bytes.subarray(0, Math.min(bytes.length, 1024)),
  ).toString("utf-8");
  const trimmed = head.replace(/^﻿/, "").trimStart();
  if (trimmed.startsWith("<svg")) return true;
  return (
    (trimmed.startsWith("<?xml") || trimmed.startsWith("<!DOCTYPE svg")) &&
    /<svg[\s>]/i.test(head)
  );
}

function isProbablyUtf8Text(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 512));
  // Any NUL strongly implies binary; control chars outside tab/CR/LF likewise.
  for (const byte of sample) {
    if (byte === 0) return false;
    if (byte < 0x09) return false;
    if (byte > 0x0d && byte < 0x20) return false;
  }
  return sample.length > 0;
}

/**
 * Reject a file whose extension disagrees with its actual bytes. A `.png`
 * carrying JPEG data is a signal something is wrong upstream — we'd rather stop
 * than upload it under a content type that doesn't match the extension the
 * caller (and any human reading the document) will see.
 *
 * A missing or unknown extension is not an error: the bytes are authoritative,
 * and the storage key gets the extension for the detected type either way.
 */
export function assertTypeMatchesExtension(
  detected: AttachmentContentType,
  filename: string,
): void {
  const match = /\.([A-Za-z0-9]+)$/.exec(filename);
  if (!match) return;

  const extension = match[1].toLowerCase();
  const knownExtensions = new Set(
    Object.values(EXTENSIONS_FOR).flatMap((list) => [...list]),
  );
  if (!knownExtensions.has(extension)) return;

  if (!EXTENSIONS_FOR[detected].includes(extension)) {
    throw new Error(
      `Refusing "${filename}": its extension says .${extension} but the file's ` +
        `magic bytes are ${detected}. The extension and the actual content ` +
        `disagree — check the source file rather than renaming it.`,
    );
  }
}
