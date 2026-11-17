import { createSign } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

// Fetches a receipt from a URL or from Google Drive so it can be passed to
// sevdesk without the caller having to shuttle base64 through the LLM context.

export interface FetchedFile {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  source: string;
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function maxBytes(): number {
  return envNumber("SEVDESK_FETCH_MAX_BYTES", 20 * 1024 * 1024);
}

function timeoutMs(): number {
  return envNumber("SEVDESK_FETCH_TIMEOUT_MS", 30_000);
}

const MAX_REDIRECTS = 5;

// Optional comma-separated host allowlist for URL downloads, e.g.
// "workspace-mcp,drive.google.com,drive.usercontent.google.com". Empty = any public host.
// Hosts on this list are trusted explicitly and may resolve to private addresses
// (needed for container-internal services such as the Google MCP download URL).
function allowedHosts(): string[] {
  return (process.env.SEVDESK_FETCH_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// File types
// ---------------------------------------------------------------------------

export const EXTENSION_BY_MIME: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/tiff": "tif",
  "image/webp": "webp",
  "application/xml": "xml",
};

const EXTENSIONS_FOR_MIME: Record<string, string[]> = {
  "application/pdf": ["pdf"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "image/gif": ["gif"],
  "image/tiff": ["tif", "tiff"],
  "image/webp": ["webp"],
  "application/xml": ["xml"],
};

/**
 * Determines the file type from its leading bytes. Only receipt formats are
 * recognised (PDF, JPEG, PNG, GIF, TIFF, WebP, XML e-invoices); anything else
 * returns undefined. The declared Content-Type is never trusted on its own.
 */
export function sniffMimeType(buf: Buffer): string | undefined {
  const starts = (bytes: number[], offset = 0) => bytes.every((b, i) => buf[offset + i] === b);
  // PDF readers accept up to 1 KiB of junk before the header.
  if (buf.subarray(0, 1024).includes("%PDF-")) return "application/pdf";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (buf.subarray(0, 6).toString("latin1") === "GIF87a" || buf.subarray(0, 6).toString("latin1") === "GIF89a") return "image/gif";
  if (starts([0x49, 0x49, 0x2a, 0x00]) || starts([0x4d, 0x4d, 0x00, 0x2a])) return "image/tiff";
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  // XML e-invoice (XRechnung, ZUGFeRD XML, ebInterface). Must start with an XML
  // declaration and must not be (X)HTML.
  const head = buf.subarray(0, 2048).toString("utf8").replace(/^﻿/, "").trimStart();
  if (head.startsWith("<?xml") && !/<(!doctype\s+)?html[\s>]/i.test(head)) return "application/xml";
  return undefined;
}

/** Rejects anything that is not a recognised receipt format and returns its type. */
export function assertReceiptType(buf: Buffer, label: string, declared?: string): string {
  if (buf.length === 0) throw new Error(`${label}: file is empty`);
  const sniffed = sniffMimeType(buf);
  if (!sniffed) {
    throw new Error(
      `${label}: not a supported receipt file (allowed: PDF, JPEG, PNG, GIF, TIFF, WebP, XML e-invoice)` +
        (declared ? `; server declared ${declared}` : "")
    );
  }
  return sniffed;
}

/** Ensures the filename carries an extension that matches the detected type. */
export function normalizeFilename(name: string | undefined, mimeType: string): string {
  const ext = EXTENSION_BY_MIME[mimeType] ?? "pdf";
  const valid = EXTENSIONS_FOR_MIME[mimeType] ?? [ext];
  const cleaned = (name ?? "").replace(/[\\/\r\n\0"]/g, "_").trim();
  if (!cleaned) return `beleg.${ext}`;
  const m = cleaned.match(/^(.*)\.([A-Za-z0-9]{2,5})$/);
  if (m && valid.includes(m[2].toLowerCase())) return cleaned;
  // Replace a known-but-wrong receipt extension, append otherwise.
  const knownExts = Object.values(EXTENSIONS_FOR_MIME).flat();
  if (m && knownExts.includes(m[2].toLowerCase())) return `${m[1]}.${ext}`;
  return `${cleaned}.${ext}`;
}

function baseMime(contentType: string | null | undefined): string {
  return (contentType ?? "").split(";")[0].trim().toLowerCase();
}

function htmlHint(label: string): Error {
  return new Error(
    `${label}: got an HTML page instead of a file. The link is probably not public (login page) or not a direct download link. ` +
      "For Drive files use driveFileId with a configured service account, or the download URL from the Google MCP tool get_drive_file_download_url."
  );
}

export async function readLimited(body: AsyncIterable<Uint8Array>, label: string, declaredLength?: number): Promise<Buffer> {
  const limit = maxBytes();
  if (declaredLength && declaredLength > limit) {
    throw new Error(`${label}: file is ${declaredLength} bytes, limit is ${limit} (SEVDESK_FETCH_MAX_BYTES)`);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > limit) throw new Error(`${label}: file exceeds ${limit} bytes (SEVDESK_FETCH_MAX_BYTES)`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// SSRF-safe HTTP GET
// ---------------------------------------------------------------------------

const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  BLOCKED.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
  ["64:ff9b::", 96], // NAT64
] as const) {
  BLOCKED.addSubnet(net, prefix, "ipv6");
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return BLOCKED.check(address, "ipv4");
  if (family === 6) {
    const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return BLOCKED.check(mapped[1], "ipv4");
    return BLOCKED.check(address, "ipv6");
  }
  return true;
}

interface SafeGetOptions {
  label: string;
  headers?: Record<string, string>;
  /** Hosts trusted in addition to SEVDESK_FETCH_ALLOWED_HOSTS (still checked for private addresses). */
  builtinHosts?: (host: string) => boolean;
}

interface SafeResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: http.IncomingMessage;
  url: URL;
}

function header(h: http.IncomingHttpHeaders, name: string): string | undefined {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * GET with manual redirect handling. Every hop is checked: http(s) only, host
 * allowlist (if configured), and the address the socket actually connects to
 * must be public unless the host is explicitly allowlisted. The address check
 * runs inside the socket's DNS lookup, so DNS rebinding cannot bypass it.
 */
export async function safeGet(rawUrl: string, opts: SafeGetOptions): Promise<SafeResponse> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  const deadline = Date.now() + timeoutMs();

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error(`${opts.label}: only http(s) URLs are supported, got ${url.protocol}`);
    }
    if (url.username || url.password) throw new Error(`${opts.label}: URLs with credentials are not allowed`);

    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const allow = allowedHosts();
    const explicitlyAllowed = allow.includes(host);
    const builtin = opts.builtinHosts?.(host) ?? false;
    if (allow.length > 0 && !explicitlyAllowed && !builtin) {
      throw new Error(`${opts.label}: host ${host} is not in SEVDESK_FETCH_ALLOWED_HOSTS`);
    }
    const mayBePrivate = explicitlyAllowed;
    if (isIP(host) && !mayBePrivate && isBlockedAddress(host)) {
      throw new Error(`${opts.label}: address ${host} is private or reserved`);
    }

    const res = await requestOnce(url, opts, mayBePrivate, deadline);
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      res.body.resume();
      const location = header(res.headers, "location");
      if (!location) throw new Error(`${opts.label}: redirect without Location header`);
      url = new URL(location, url);
      continue;
    }
    return res;
  }
  throw new Error(`${opts.label}: more than ${MAX_REDIRECTS} redirects`);
}

function requestOnce(url: URL, opts: SafeGetOptions, mayBePrivate: boolean, deadline: number): Promise<SafeResponse> {
  const lib = url.protocol === "https:" ? https : http;
  const lookup = (
    hostname: string,
    options: { all?: boolean } | number,
    cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void
  ) => {
    dnsLookup(hostname, { all: true }, (err, addresses) => {
      if (err) return cb(err, "");
      const usable = mayBePrivate ? addresses : addresses.filter((a) => !isBlockedAddress(a.address));
      if (usable.length === 0) {
        const e = new Error(`${opts.label}: ${hostname} resolves only to private or reserved addresses`) as NodeJS.ErrnoException;
        e.code = "EBLOCKED";
        return cb(e, "");
      }
      if (typeof options === "object" && options.all) return cb(null, usable);
      cb(null, usable[0].address, usable[0].family);
    });
  };

  return new Promise((resolve, reject) => {
    const remaining = Math.max(1, deadline - Date.now());
    const req = lib.request(
      url,
      {
        method: "GET",
        headers: { "User-Agent": "mcp-sevdesk", Accept: "*/*", ...opts.headers },
        lookup: lookup as any,
        timeout: remaining,
        // Node's http client never follows redirects itself; safeGet handles them.
      },
      (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res, url })
    );
    req.on("timeout", () => req.destroy(new Error(`${opts.label}: timeout after ${timeoutMs()} ms`)));
    req.on("error", reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// URL download
// ---------------------------------------------------------------------------

/** Extracts the file id from common Google Drive / Docs share links. */
export function parseDriveFileId(input: string): string | undefined {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  if (!host.endsWith("drive.google.com") && !host.endsWith("docs.google.com") && host !== "drive.usercontent.google.com") {
    return undefined;
  }
  const pathMatch = url.pathname.match(/\/d\/([A-Za-z0-9_-]{10,})/);
  if (pathMatch) return pathMatch[1];
  const idParam = url.searchParams.get("id");
  if (idParam && /^[A-Za-z0-9_-]{10,}$/.test(idParam)) return idParam;
  return undefined;
}

export function filenameFromContentDisposition(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const star = value.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch {
      /* fall through */
    }
  }
  const plain = value.match(/filename\s*=\s*"?([^";]+)"?/);
  return plain?.[1]?.trim() || undefined;
}

function filenameFromUrl(url: URL): string | undefined {
  const last = url.pathname.split("/").filter(Boolean).pop();
  if (!last) return undefined;
  try {
    const decoded = decodeURIComponent(last);
    return /\.[A-Za-z0-9]{2,5}$/.test(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

async function downloadChecked(rawUrl: string, opts: SafeGetOptions, source: string): Promise<FetchedFile> {
  const res = await safeGet(rawUrl, opts);
  if (res.status < 200 || res.status >= 300) {
    res.body.resume();
    throw new Error(`${opts.label}: HTTP ${res.status} for ${res.url.hostname}`);
  }
  const declared = baseMime(header(res.headers, "content-type"));
  if (declared === "text/html") {
    res.body.resume();
    throw htmlHint(opts.label);
  }
  const buffer = await readLimited(res.body, opts.label, Number(header(res.headers, "content-length") ?? 0));
  const mimeType = assertReceiptType(buffer, opts.label, declared || undefined);
  const name = filenameFromContentDisposition(header(res.headers, "content-disposition")) ?? filenameFromUrl(res.url);
  return { buffer, filename: normalizeFilename(name, mimeType), mimeType, source };
}

export async function fetchFromUrl(rawUrl: string): Promise<FetchedFile> {
  // A Drive share link ("…/file/d/<id>/view") points to the viewer, not the file.
  const driveId = parseDriveFileId(rawUrl);
  if (driveId) return fetchFromDrive(driveId);
  let host = "";
  try {
    host = new URL(rawUrl).hostname;
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  return downloadChecked(rawUrl, { label: "Download" }, `url:${host}`);
}

// ---------------------------------------------------------------------------
// Google Drive download
// ---------------------------------------------------------------------------

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

let cachedToken: { token: string; expiresAt: number } | undefined;

async function loadServiceAccount(): Promise<ServiceAccountKey | undefined> {
  const inline = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  const path = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE ?? process.env.GOOGLE_APPLICATION_CREDENTIALS;
  let raw: string | undefined;
  if (inline) {
    // Accept raw JSON or base64-encoded JSON (easier to put in a single env var).
    raw = inline.trim().startsWith("{") ? inline : Buffer.from(inline, "base64").toString("utf8");
  } else if (path) {
    raw = await readFile(path, "utf8");
  }
  if (!raw) return undefined;
  const key = JSON.parse(raw) as ServiceAccountKey;
  if (!key.client_email || !key.private_key) {
    throw new Error("Google service account key is missing client_email or private_key");
  }
  return key;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

async function timedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  // Only used for fixed Google endpoints, never for caller-supplied URLs.
  return fetch(url, { redirect: "error", ...init, signal: AbortSignal.timeout(timeoutMs()) });
}

async function getDriveAccessToken(key: ServiceAccountKey): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.token;

  const tokenUri = "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now() / 1000);
  const jwtHeader = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims: Record<string, unknown> = {
    iss: key.client_email,
    scope: "https://www.googleapis.com/auth/drive.readonly",
    aud: tokenUri,
    iat: now,
    exp: now + 3600,
  };
  // Domain-wide delegation: act as this Workspace user instead of the service account.
  if (process.env.GOOGLE_IMPERSONATE_USER) claims.sub = process.env.GOOGLE_IMPERSONATE_USER;
  const payload = base64url(JSON.stringify(claims));
  const signer = createSign("RSA-SHA256");
  signer.update(`${jwtHeader}.${payload}`);
  const signature = signer.sign(key.private_key).toString("base64url");

  const res = await timedFetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${jwtHeader}.${payload}.${signature}`,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string; error?: string };
  if (!res.ok || !body.access_token) {
    throw new Error(`Google token exchange failed: ${body.error_description ?? body.error ?? res.status}`);
  }
  cachedToken = { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
  return body.access_token;
}

// Google-native documents cannot be downloaded raw, only exported.
const GOOGLE_NATIVE_EXPORT: Record<string, string> = {
  "application/vnd.google-apps.document": "application/pdf",
  "application/vnd.google-apps.spreadsheet": "application/pdf",
  "application/vnd.google-apps.presentation": "application/pdf",
  "application/vnd.google-apps.drawing": "application/pdf",
};

async function fetchDriveWithServiceAccount(fileId: string, key: ServiceAccountKey): Promise<FetchedFile> {
  const token = await getDriveAccessToken(key);
  const auth = { Authorization: `Bearer ${token}` };
  const base = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`;

  const metaRes = await timedFetch(`${base}?fields=name,mimeType,size&supportsAllDrives=true`, { headers: auth });
  if (!metaRes.ok) {
    const hint =
      metaRes.status === 404
        ? ` Share the file (or its folder) with ${key.client_email}, or set GOOGLE_IMPERSONATE_USER for domain-wide delegation.`
        : "";
    throw new Error(`Drive metadata request failed: HTTP ${metaRes.status} for file ${fileId}.${hint}`);
  }
  const meta = (await metaRes.json()) as { name?: string; mimeType?: string; size?: string };
  if (meta.mimeType === "application/vnd.google-apps.folder") {
    throw new Error(`Drive id ${fileId} is a folder, not a file`);
  }
  if (meta.size && Number(meta.size) > maxBytes()) {
    throw new Error(`Drive file is ${meta.size} bytes, limit is ${maxBytes()} (SEVDESK_FETCH_MAX_BYTES)`);
  }

  const exportMime = meta.mimeType ? GOOGLE_NATIVE_EXPORT[meta.mimeType] : undefined;
  if (meta.mimeType?.startsWith("application/vnd.google-apps.") && !exportMime) {
    throw new Error(`Drive file type ${meta.mimeType} cannot be used as a receipt`);
  }
  const contentUrl = exportMime
    ? `${base}/export?mimeType=${encodeURIComponent(exportMime)}`
    : `${base}?alt=media&supportsAllDrives=true`;
  // alt=media may redirect to googleusercontent.com, so follow redirects here
  // (fixed Google origin, not caller-controlled).
  const res = await fetch(contentUrl, { headers: auth, redirect: "follow", signal: AbortSignal.timeout(timeoutMs()) });
  if (!res.ok) throw new Error(`Drive download failed: HTTP ${res.status} for file ${fileId}`);
  const buffer = await readLimited(
    (res.body ?? []) as AsyncIterable<Uint8Array>,
    "Drive download",
    Number(res.headers.get("content-length") ?? 0)
  );
  const mimeType = assertReceiptType(buffer, "Drive download", meta.mimeType);
  return { buffer, filename: normalizeFilename(meta.name, mimeType), mimeType, source: `drive:${fileId}` };
}

const isGoogleHost = (h: string) =>
  h === "drive.usercontent.google.com" || h.endsWith(".google.com") || h.endsWith(".googleusercontent.com");

async function fetchDrivePublic(fileId: string): Promise<FetchedFile> {
  try {
    return await downloadChecked(
      `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
      { label: "Drive download without credentials", builtinHosts: isGoogleHost },
      `drive-public:${fileId}`
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/HTTP (401|403|404)/.test(msg)) {
      throw new Error(
        `${msg}. The file is not shared publicly; configure GOOGLE_SERVICE_ACCOUNT_KEY / GOOGLE_SERVICE_ACCOUNT_KEY_FILE, ` +
          "or pass the URL from get_drive_file_download_url."
      );
    }
    throw err;
  }
}

export async function fetchFromDrive(fileIdOrLink: string): Promise<FetchedFile> {
  const fileId = parseDriveFileId(fileIdOrLink) ?? fileIdOrLink.trim();
  if (!/^[A-Za-z0-9_-]{10,}$/.test(fileId)) {
    throw new Error(`Not a valid Google Drive file id: ${fileIdOrLink}`);
  }
  const key = await loadServiceAccount();
  return key ? fetchDriveWithServiceAccount(fileId, key) : fetchDrivePublic(fileId);
}
