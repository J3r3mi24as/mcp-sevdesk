import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";

// Fetches a receipt from a URL or from Google Drive so it can be passed to
// sevdesk without the caller having to shuttle base64 through the LLM context.

export interface FetchedFile {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  source: string;
}

const MAX_BYTES = Number(process.env.SEVDESK_FETCH_MAX_BYTES ?? 20 * 1024 * 1024);
const TIMEOUT_MS = Number(process.env.SEVDESK_FETCH_TIMEOUT_MS ?? 30_000);

// Optional comma-separated host allowlist for URL downloads, e.g.
// "workspace-mcp,drive.google.com,drive.usercontent.google.com". Empty = any host.
function allowedHosts(): string[] {
  return (process.env.SEVDESK_FETCH_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

const EXTENSION_BY_MIME: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/tiff": "tif",
  "image/webp": "webp",
  "application/xml": "xml",
  "text/xml": "xml",
};

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  tif: "image/tiff",
  tiff: "image/tiff",
  webp: "image/webp",
  xml: "application/xml",
};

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

function filenameFromContentDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = header.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch {
      /* fall through */
    }
  }
  const plain = header.match(/filename\s*=\s*"?([^";]+)"?/);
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

function baseMime(contentType: string | null): string {
  return (contentType ?? "").split(";")[0].trim().toLowerCase();
}

/** Ensures the filename carries an extension sevdesk can recognise. */
export function normalizeFilename(name: string | undefined, mimeType: string): string {
  const fallbackExt = EXTENSION_BY_MIME[mimeType] ?? "pdf";
  const cleaned = (name ?? "").replace(/[\\/\r\n\0]/g, "_").trim();
  if (!cleaned) return `beleg.${fallbackExt}`;
  return /\.[A-Za-z0-9]{2,5}$/.test(cleaned) ? cleaned : `${cleaned}.${fallbackExt}`;
}

function resolveMime(headerMime: string, filename: string | undefined): string {
  if (headerMime && headerMime !== "application/octet-stream" && headerMime !== "binary/octet-stream") {
    return headerMime;
  }
  const ext = filename?.split(".").pop()?.toLowerCase();
  return (ext && MIME_BY_EXTENSION[ext]) || headerMime || "application/octet-stream";
}

async function readLimited(res: Response, label: string): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_BYTES) {
    throw new Error(`${label}: file is ${declared} bytes, limit is ${MAX_BYTES} (SEVDESK_FETCH_MAX_BYTES)`);
  }
  if (!res.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > MAX_BYTES) {
      throw new Error(`${label}: file exceeds ${MAX_BYTES} bytes (SEVDESK_FETCH_MAX_BYTES)`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function timedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { redirect: "follow", ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
}

function rejectHtml(mimeType: string, label: string): void {
  if (mimeType === "text/html") {
    throw new Error(
      `${label}: got an HTML page instead of a file. The link is probably not public (login page) or not a direct download link. ` +
        "For Drive files use driveFileId with a configured service account, or the download URL from the Google MCP tool get_drive_file_download_url."
    );
  }
}

// ---------------------------------------------------------------------------
// URL download
// ---------------------------------------------------------------------------

export async function fetchFromUrl(rawUrl: string): Promise<FetchedFile> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Only http(s) URLs are supported, got ${url.protocol}`);
  }

  // A Drive share link ("…/file/d/<id>/view") points to the viewer, not the file.
  const driveId = parseDriveFileId(url.toString());
  if (driveId) return fetchFromDrive(driveId);

  const hosts = allowedHosts();
  if (hosts.length > 0 && !hosts.includes(url.hostname.toLowerCase())) {
    throw new Error(`Host ${url.hostname} is not in SEVDESK_FETCH_ALLOWED_HOSTS`);
  }

  const res = await timedFetch(url.toString());
  if (!res.ok) {
    throw new Error(`Download failed: HTTP ${res.status} ${res.statusText} for ${url.hostname}`);
  }
  const headerMime = baseMime(res.headers.get("content-type"));
  rejectHtml(headerMime, "Download");
  const buffer = await readLimited(res, "Download");
  if (buffer.length === 0) throw new Error("Download returned an empty file");

  const finalUrl = new URL(res.url || url.toString());
  const name =
    filenameFromContentDisposition(res.headers.get("content-disposition")) ??
    filenameFromUrl(finalUrl) ??
    filenameFromUrl(url);
  const mimeType = resolveMime(headerMime, name);
  return { buffer, filename: normalizeFilename(name, mimeType), mimeType, source: `url:${url.hostname}` };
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

async function getDriveAccessToken(key: ServiceAccountKey): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.token;

  const tokenUri = key.token_uri ?? "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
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
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(key.private_key).toString("base64url");

  const res = await timedFetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${payload}.${signature}`,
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
  if (meta.size && Number(meta.size) > MAX_BYTES) {
    throw new Error(`Drive file is ${meta.size} bytes, limit is ${MAX_BYTES} (SEVDESK_FETCH_MAX_BYTES)`);
  }

  const exportMime = meta.mimeType ? GOOGLE_NATIVE_EXPORT[meta.mimeType] : undefined;
  if (meta.mimeType?.startsWith("application/vnd.google-apps.") && !exportMime) {
    throw new Error(`Drive file type ${meta.mimeType} cannot be used as a receipt`);
  }
  const contentUrl = exportMime
    ? `${base}/export?mimeType=${encodeURIComponent(exportMime)}`
    : `${base}?alt=media&supportsAllDrives=true`;
  const res = await timedFetch(contentUrl, { headers: auth });
  if (!res.ok) throw new Error(`Drive download failed: HTTP ${res.status} for file ${fileId}`);
  const buffer = await readLimited(res, "Drive download");

  const mimeType = exportMime ?? resolveMime(baseMime(meta.mimeType ?? res.headers.get("content-type")), meta.name);
  return { buffer, filename: normalizeFilename(meta.name, mimeType), mimeType, source: `drive:${fileId}` };
}

async function fetchDrivePublic(fileId: string): Promise<FetchedFile> {
  const res = await timedFetch(
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`
  );
  if (!res.ok) {
    throw new Error(
      `Drive download without credentials failed (HTTP ${res.status}). The file is not shared publicly; ` +
        "configure GOOGLE_SERVICE_ACCOUNT_KEY / GOOGLE_SERVICE_ACCOUNT_KEY_FILE, or pass the URL from get_drive_file_download_url."
    );
  }
  const headerMime = baseMime(res.headers.get("content-type"));
  rejectHtml(headerMime, "Drive download without credentials");
  const buffer = await readLimited(res, "Drive download");
  const name = filenameFromContentDisposition(res.headers.get("content-disposition"));
  const mimeType = resolveMime(headerMime, name);
  return { buffer, filename: normalizeFilename(name, mimeType), mimeType, source: `drive-public:${fileId}` };
}

export async function fetchFromDrive(fileIdOrLink: string): Promise<FetchedFile> {
  const fileId = parseDriveFileId(fileIdOrLink) ?? fileIdOrLink.trim();
  if (!/^[A-Za-z0-9_-]{10,}$/.test(fileId)) {
    throw new Error(`Not a valid Google Drive file id: ${fileIdOrLink}`);
  }
  const key = await loadServiceAccount();
  return key ? fetchDriveWithServiceAccount(fileId, key) : fetchDrivePublic(fileId);
}
