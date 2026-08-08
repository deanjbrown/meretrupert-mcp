/**
 * Test fixtures.
 *
 * Image bytes are synthesised rather than committed as binary files: the tests
 * only care about magic bytes and byte counts, and a generated fixture makes the
 * expected size explicit at the call site instead of hidden in a file on disk.
 */

/** A PNG with a valid 8-byte signature, padded to `size`. */
export function pngBytes(size = 64): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return padTo(signature, size);
}

/** A JPEG with a valid SOI marker, padded to `size`. */
export function jpegBytes(size = 64): Buffer {
  return padTo(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), size);
}

export function gifBytes(size = 64): Buffer {
  return padTo(Buffer.from("GIF89a", "ascii"), size);
}

export function webpBytes(size = 64): Buffer {
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(size - 8, 4);
  header.write("WEBP", 8, "ascii");
  return padTo(header, size);
}

export function svgBytes(): Buffer {
  return Buffer.from(
    '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg">' +
      '<script>alert(1)</script></svg>',
    "utf-8",
  );
}

export function pdfBytes(): Buffer {
  return Buffer.from("%PDF-1.7\n%����\n", "binary");
}

/** A ZIP container header — what a .docx actually looks like on disk. */
export function docxBytes(): Buffer {
  return padTo(Buffer.from([0x50, 0x4b, 0x03, 0x04]), 64);
}

function padTo(head: Buffer, size: number): Buffer {
  if (size <= head.length) return head.subarray(0, size);
  // Deterministic filler so a fixture's sha256 is stable across runs.
  const filler = Buffer.alloc(size - head.length);
  for (let i = 0; i < filler.length; i++) filler[i] = i % 251;
  return Buffer.concat([head, filler]);
}

/** A syntactically valid attachment id for a given extension. */
export function fakeId(
  extension = "png",
  seed = "3f8a1c92-5b7e-4d21-9f6a-0c4e2b8d7a13",
): string {
  return `${seed}.${extension}`;
}
