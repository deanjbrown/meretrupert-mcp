/**
 * Reading attachment bytes from a caller-named source.
 *
 * The caller never supplies the bytes themselves — an LLM cannot reliably
 * reproduce a large base64 payload into a tool-call argument, and a silently
 * truncated payload is indistinguishable from a correct one. So the caller names
 * a source and this module reads it, which makes the byte count and checksum
 * facts about the file rather than facts about the transport.
 *
 * Both sources are hostile inputs: `path` is a filesystem read driven by a model
 * and `source_url` is an outbound request to an attacker-influenced host. The
 * guards for each are documented at their entry points.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIPv4, isIPv6 } from "node:net";
import type { LookupFunction } from "node:net";
import {
  ATTACHMENT_CONNECT_TIMEOUT_MS,
  ATTACHMENT_READ_TIMEOUT_MS,
  attachmentAllowedDirs,
  attachmentMaxBytes,
} from "./constants";
import {
  assertTypeMatchesExtension,
  describeRejectedType,
  detectContentType,
} from "./magic";
import type { AttachmentContentType } from "./constants";

export interface AttachmentBytes {
  bytes: Buffer;
  /** Basename of the source, for logging and the returned metadata. */
  filename: string;
  contentType: AttachmentContentType;
  contentLength: number;
  sha256: string;
}

// ── Shared validation ──────────────────────────────────────────────────

/**
 * Turn raw bytes into a validated attachment, or throw. Type comes from the
 * magic bytes — never the extension — and is then cross-checked against the
 * extension so a mislabelled file is refused rather than stored under a type
 * that contradicts its name.
 */
function validate(bytes: Buffer, filename: string): AttachmentBytes {
  if (bytes.length === 0) {
    throw new Error(`Refusing "${filename}": the source is empty (0 bytes).`);
  }

  const contentType = detectContentType(bytes);
  if (!contentType) {
    throw new Error(
      `Refusing "${filename}": detected ${describeRejectedType(bytes)}. The Meet ` +
        `Rupert platform stores only images, and only image/png, image/jpeg, ` +
        `image/webp and image/gif. SVG and non-image files (PDF, .docx, plain ` +
        `text) cannot be attached — supporting them requires a platform change.`,
    );
  }

  assertTypeMatchesExtension(contentType, filename);

  return {
    bytes,
    filename,
    contentType,
    contentLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/**
 * Drain an async byte source, aborting the moment the cap is exceeded rather
 * than after the transfer finishes. `onOverflow` lets the URL path tear the
 * socket down instead of politely reading a hostile body to completion.
 *
 * Exported so tests can drive the mid-stream overflow case directly. A real
 * socket test cannot reach it: pointing an HTTPS server at 127.0.0.1 is refused
 * by our own address guard, which is the correct behaviour.
 */
export async function collectCapped(
  source: AsyncIterable<Buffer | Uint8Array>,
  describe: string,
  onOverflow?: () => void,
): Promise<Buffer> {
  const max = attachmentMaxBytes();
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of source) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > max) {
      onOverflow?.();
      throw new Error(
        `Refusing ${describe}: exceeds the ${formatBytes(max)} attachment size ` +
          `limit (stopped after ${formatBytes(total)}; the source may be larger ` +
          `still). Raise MEETRUPERT_ATTACHMENT_MAX_BYTES only up to the ` +
          `platform's own 10 MB ceiling.`,
      );
    }
    chunks.push(buffer);
  }

  return Buffer.concat(chunks, total);
}

function formatBytes(count: number): string {
  if (count < 1024) return `${count} B`;
  if (count < 1024 * 1024) return `${(count / 1024).toFixed(1)} KB`;
  return `${(count / (1024 * 1024)).toFixed(1)} MB`;
}

// ── path ───────────────────────────────────────────────────────────────

/**
 * Read a file from disk, confined to an operator-configured allowlist.
 *
 * Guards, in order:
 *   - The allowlist is empty by default, so this fails closed until an operator
 *     opts in. A misconfigured server cannot be talked into reading anything.
 *   - The path must be absolute — a relative path would resolve against a
 *     working directory the caller cannot see and the operator did not vet.
 *   - `realpath` resolves symlinks on both the target and the allowlist roots
 *     *before* the containment check, so a symlink inside an allowed directory
 *     cannot point out of it.
 *   - Containment is compared on path segments via `relative()`, not
 *     `startsWith` — the latter lets `/srv/uploads-evil` pass a `/srv/uploads`
 *     check.
 *   - Only regular files. A directory, device, or FIFO is refused (a FIFO would
 *     also report size 0 and then stream unboundedly).
 */
export async function readFromPath(inputPath: string): Promise<AttachmentBytes> {
  const allowedDirs = attachmentAllowedDirs();
  if (allowedDirs.length === 0) {
    throw new Error(
      "Reading attachments from a filesystem path is disabled: no allowlist is " +
        "configured. Set MEETRUPERT_ATTACHMENT_DIRS to the directories this " +
        "server may read from (use ; to separate on Windows, : elsewhere), or " +
        "pass source_url instead.",
    );
  }

  if (!isAbsolute(inputPath)) {
    throw new Error(
      `Refusing "${inputPath}": path must be absolute. A relative path would ` +
        `resolve against this server's working directory, which the caller ` +
        `cannot see.`,
    );
  }

  let realPath: string;
  try {
    realPath = await realpath(inputPath);
  } catch {
    // Deliberately does not distinguish "missing" from "permission denied" —
    // that difference is a probe primitive for a caller mapping the filesystem.
    throw new Error(`Cannot read "${inputPath}": no such readable file.`);
  }

  if (!(await isWithinAllowlist(realPath, allowedDirs))) {
    throw new Error(
      `Refusing "${inputPath}": it resolves to ${realPath}, which is outside ` +
        `every directory in MEETRUPERT_ATTACHMENT_DIRS. Add the directory to ` +
        `that allowlist if this read is intended.`,
    );
  }

  const stats = await stat(realPath);
  if (!stats.isFile()) {
    throw new Error(`Refusing "${inputPath}": not a regular file.`);
  }

  const max = attachmentMaxBytes();
  if (stats.size > max) {
    throw new Error(
      `Refusing "${inputPath}": ${formatBytes(stats.size)} exceeds the ` +
        `${formatBytes(max)} attachment size limit.`,
    );
  }

  // Streamed with the same cap rather than read whole: `stat` and the read are
  // not atomic, and a file that grows in between must still be refused.
  const bytes = await collectCapped(
    createReadStream(realPath),
    `"${inputPath}"`,
  );

  return validate(bytes, basename(realPath));
}

async function isWithinAllowlist(
  target: string,
  allowedDirs: string[],
): Promise<boolean> {
  for (const dir of allowedDirs) {
    let root: string;
    try {
      // Resolve the root too, so an allowlist entry that is itself a symlink
      // (common for /tmp on macOS) still matches the realpath'd target.
      root = await realpath(resolve(dir));
    } catch {
      continue; // A configured directory that doesn't exist allows nothing.
    }

    const rel = relative(root, target);
    // A leading `..` segment or an absolute result means the target escaped the
    // root. Comparing segments this way is the point: `startsWith(root)` would
    // let "/srv/uploads-evil" pass a "/srv/uploads" check.
    //
    // An empty result (target === root) counts as contained — the root itself is
    // inside the allowlist. It is a directory, so a *read* still fails the
    // isFile() check below; but a download writing into the root directly is
    // legitimate and must not be refused here.
    if (rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
      continue;
    }
    return true;
  }
  return false;
}

// ── source_url ─────────────────────────────────────────────────────────

/**
 * Addresses an attachment fetch must never reach. Blocking these after DNS
 * resolution is the only check that matters — a hostname tells you nothing, and
 * public DNS will happily return 127.0.0.1 or the cloud metadata address.
 */
const BLOCKED = new BlockList();
BLOCKED.addSubnet("0.0.0.0", 8, "ipv4"); // "this host on this network"
BLOCKED.addSubnet("10.0.0.0", 8, "ipv4"); // RFC1918
BLOCKED.addSubnet("100.64.0.0", 10, "ipv4"); // CGNAT
BLOCKED.addSubnet("127.0.0.0", 8, "ipv4"); // loopback
BLOCKED.addSubnet("169.254.0.0", 16, "ipv4"); // link-local, incl. 169.254.169.254
BLOCKED.addSubnet("172.16.0.0", 12, "ipv4"); // RFC1918
BLOCKED.addSubnet("192.0.0.0", 24, "ipv4"); // IETF protocol assignments
BLOCKED.addSubnet("192.168.0.0", 16, "ipv4"); // RFC1918
BLOCKED.addSubnet("198.18.0.0", 15, "ipv4"); // benchmarking
BLOCKED.addSubnet("224.0.0.0", 4, "ipv4"); // multicast
BLOCKED.addSubnet("240.0.0.0", 4, "ipv4"); // reserved, incl. 255.255.255.255
BLOCKED.addAddress("::", "ipv6"); // unspecified
BLOCKED.addAddress("::1", "ipv6"); // loopback
BLOCKED.addSubnet("fc00::", 7, "ipv6"); // unique local
BLOCKED.addSubnet("fe80::", 10, "ipv6"); // link-local
BLOCKED.addSubnet("ff00::", 8, "ipv6"); // multicast
BLOCKED.addSubnet("::", 96, "ipv6"); // IPv4-compatible (deprecated)
BLOCKED.addSubnet("64:ff9b::", 96, "ipv6"); // NAT64
// NB: do NOT add ::ffff:0:0/96 here. Node's BlockList normalises IPv4 checks into
// the mapped space, so that rule silently blocks *every* IPv4 address and no URL
// fetch can succeed. IPv4-mapped forms are handled by unwrapping instead.

/**
 * Whether an address is in a range attachment fetches must not reach.
 *
 * IPv4-mapped and IPv4-compatible IPv6 forms (`::ffff:127.0.0.1`, `::ffff:7f00:1`)
 * are unwrapped and re-checked as IPv4 rather than matched as IPv6 — writing a
 * loopback address in mapped form is a classic way past a v4-only check.
 */
export function isBlockedAddress(address: string): boolean {
  const unwrapped = unwrapMappedIpv4(address);
  if (unwrapped) return BLOCKED.check(unwrapped, "ipv4");
  if (isIPv4(address)) return BLOCKED.check(address, "ipv4");
  if (isIPv6(address)) return BLOCKED.check(address, "ipv6");
  return true; // Not an address we can reason about — refuse.
}

/**
 * Extract the IPv4 address out of an IPv4-mapped or IPv4-compatible IPv6 literal,
 * in either the dotted (`::ffff:127.0.0.1`) or hex (`::ffff:7f00:1`) spelling.
 * Returns null for anything else, including `::1` — which has no embedded IPv4 and
 * is blocked as IPv6 in its own right.
 */
function unwrapMappedIpv4(address: string): string | null {
  if (!isIPv6(address)) return null;
  const lower = address.toLowerCase();

  const dotted = /^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lower);
  if (dotted && isIPv4(dotted[1])) return dotted[1];

  const hex = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const high = Number.parseInt(hex[1], 16);
    const low = Number.parseInt(hex[2], 16);
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
  }

  return null;
}

/**
 * A `lookup` that resolves the host, discards every blocked address, and hands
 * back only vetted ones.
 *
 * Passing this to `https.request` is what closes the DNS-rebinding window: a
 * resolve-then-connect check validates one answer and then lets the socket layer
 * resolve again, so the address that gets connected to need not be the address
 * that was checked. Here the connection can only use an address this function
 * returned.
 */
const vettedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
    if (err) {
      callback(err, "", 0);
      return;
    }

    const safe = addresses.filter((entry) => !isBlockedAddress(entry.address));
    if (safe.length === 0) {
      const seen = addresses.map((a) => a.address).join(", ") || "none";
      callback(
        new Error(
          `refusing to connect to ${hostname}: it resolves only to blocked ` +
            `addresses (${seen}). Private, loopback, link-local and cloud ` +
            `metadata ranges are not fetchable.`,
        ),
        "",
        0,
      );
      return;
    }

    if (options.all) {
      callback(null, safe as unknown as never);
    } else {
      callback(null, safe[0].address, safe[0].family);
    }
  });
};

/**
 * Fetch bytes over HTTPS, with the guards SSRF requires:
 *   - HTTPS only; `http:` and every other scheme refused.
 *   - No credentials, no query-string secrets forwarded — we send a bare GET.
 *   - Blocked address ranges rejected after resolution, with the connection
 *     pinned to a vetted address (see vettedLookup).
 *   - Redirects are not followed. A 3xx is an error, so a public URL cannot
 *     bounce us to an internal one.
 *   - Separate connect and read timeouts, so a host that accepts and then stalls
 *     cannot hold the tool open to its 120 s ceiling.
 *   - The size cap is enforced per chunk while streaming, and breaching it
 *     destroys the socket mid-transfer.
 */
export async function fetchFromUrl(rawUrl: string): Promise<AttachmentBytes> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Refusing source_url: "${rawUrl}" is not a valid URL.`);
  }

  if (url.protocol !== "https:") {
    throw new Error(
      `Refusing source_url "${redactUrl(url)}": only https:// is allowed ` +
        `(got "${url.protocol}").`,
    );
  }

  // An IP literal in the URL is checked here as well as in the lookup, so the
  // rejection names the address rather than surfacing as a connect failure.
  const literal = url.hostname.replace(/^\[|\]$/g, "");
  if ((isIPv4(literal) || isIPv6(literal)) && isBlockedAddress(literal)) {
    throw new Error(
      `Refusing source_url "${redactUrl(url)}": ${literal} is in a blocked ` +
        `range (private, loopback, link-local or cloud metadata).`,
    );
  }

  const { response, destroy } = await openStream(url);

  try {
    assertResponseFetchable(
      response.statusCode,
      response.headers as Record<string, string | string[] | undefined>,
      redactUrl(url),
    );

    const bytes = await collectCapped(
      response,
      `source_url "${redactUrl(url)}"`,
      destroy,
    );

    return validate(bytes, filenameFromUrl(url));
  } finally {
    destroy();
  }
}

/**
 * Decide whether a response may be read, before touching its body.
 *
 * A 3xx is an error rather than something to follow: the whole point of vetting
 * the address is undone if a public URL can hand us an internal one to go fetch.
 *
 * Exported for tests — see the note on collectCapped for why this is not
 * exercised through a real socket.
 */
export function assertResponseFetchable(
  statusCode: number | undefined,
  headers: Record<string, string | string[] | undefined>,
  displayUrl: string,
): void {
  if (statusCode && statusCode >= 300 && statusCode < 400) {
    const target = headers.location ? ` (to ${String(headers.location)})` : "";
    throw new Error(
      `Refusing source_url "${displayUrl}": the server returned a ${statusCode} ` +
        `redirect${target}. Redirects are not followed — a public URL could ` +
        `otherwise bounce this request to an internal address. Pass the final ` +
        `URL directly.`,
    );
  }

  if (!statusCode || statusCode < 200 || statusCode >= 300) {
    throw new Error(
      `Fetching source_url "${displayUrl}" failed: HTTP ` +
        `${statusCode ?? "(no status)"}.`,
    );
  }

  // Content-Length is advisory and may lie in either direction, so it is only
  // used to fail early. The streaming cap in collectCapped is the real guard.
  const declared = Number(headers["content-length"]);
  const max = attachmentMaxBytes();
  if (Number.isFinite(declared) && declared > max) {
    throw new Error(
      `Refusing source_url "${displayUrl}": it declares ${formatBytes(declared)}, ` +
        `over the ${formatBytes(max)} limit.`,
    );
  }
}

function openStream(
  url: URL,
): Promise<{ response: IncomingMessage; destroy: () => void }> {
  return new Promise((resolvePromise, reject) => {
    const req = httpsRequest(
      url,
      {
        method: "GET",
        lookup: vettedLookup,
        headers: { Accept: "image/*", "User-Agent": "meet-rupert-mcp" },
        timeout: ATTACHMENT_CONNECT_TIMEOUT_MS,
      },
      (response) => {
        // Swap the connect timeout for a read timeout now the socket is live.
        response.setTimeout(ATTACHMENT_READ_TIMEOUT_MS, () => {
          response.destroy(
            new Error(
              `stalled with no data for ${ATTACHMENT_READ_TIMEOUT_MS / 1000}s`,
            ),
          );
        });
        resolvePromise({ response, destroy: () => req.destroy() });
      },
    );

    req.on("timeout", () => {
      req.destroy(
        new Error(
          `connection to ${url.hostname} timed out after ` +
            `${ATTACHMENT_CONNECT_TIMEOUT_MS / 1000}s`,
        ),
      );
    });

    req.on("error", (err) => {
      reject(
        new Error(`Fetching source_url "${redactUrl(url)}" failed: ${err.message}`),
      );
    });

    req.end();
  });
}

/**
 * URLs reach error messages and stderr, so strip anything credential-shaped.
 * A presigned URL's query string is itself a bearer credential.
 */
function redactUrl(url: URL): string {
  const safe = new URL(url.toString());
  safe.username = "";
  safe.password = "";
  // A single token with no characters URL-encoding would mangle, so the marker
  // survives verbatim into log lines and error messages.
  if (safe.search) safe.search = "?query-redacted";
  return safe.toString();
}

function filenameFromUrl(url: URL): string {
  const last = url.pathname.split("/").filter(Boolean).pop();
  if (!last) return "download";
  try {
    return basename(decodeURIComponent(last)) || "download";
  } catch {
    return basename(last) || "download";
  }
}
