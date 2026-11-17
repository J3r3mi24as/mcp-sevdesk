import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertReceiptType,
  filenameFromContentDisposition,
  maxBytes,
  normalizeFilename,
  readLimited,
  type FetchedFile,
} from "./tools/fileSource.js";

// One-time upload links so a file on the user's own machine can reach this
// server (e.g. on a VPS) without base64 in the conversation:
//
//   1. create_voucher_upload_link        -> uploadId + URL + curl command
//   2. curl -F "file=@~/Downloads/x.pdf" <URL>   (run on the user's machine)
//   3. upload_voucher_file_from_source { uploadId, voucherId? }
//
// All state lives in SEVDESK_UPLOAD_DIR, not in memory, because an MCP host
// may run several processes of this server; only one of them binds the port.

const ID_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url

function uploadDir(): string {
  return process.env.SEVDESK_UPLOAD_DIR || join(tmpdir(), "mcp-sevdesk-uploads");
}

function publicBaseUrl(): string | undefined {
  const raw = process.env.SEVDESK_UPLOAD_PUBLIC_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : undefined;
}

function ttlMs(): number {
  const n = Number(process.env.SEVDESK_UPLOAD_TTL_MINUTES ?? 15);
  return (Number.isFinite(n) && n > 0 ? Math.min(n, 24 * 60) : 15) * 60_000;
}

// Files are stored under the hash of the id, so a directory listing does not
// reveal usable upload ids.
function key(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}

interface Slot {
  expiresAt: number;
}

interface StoredMeta {
  filename: string;
  mimeType: string;
  size: number;
  expiresAt: number;
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

async function cleanupExpired(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const now = Date.now();
  await Promise.all(
    names
      .filter((n) => n.endsWith(".slot.json") || n.endsWith(".meta.json") || n.endsWith(".claimed.json"))
      .map(async (n) => {
        const data = await readJson<{ expiresAt?: number }>(join(dir, n));
        if (!data?.expiresAt || data.expiresAt < now) {
          const k = n.split(".")[0];
          await Promise.all(
            [".slot.json", ".claimed.json", ".meta.json", ".bin"].map((s) => rm(join(dir, k + s), { force: true }))
          );
        }
      })
  );
}

export function uploadInboxConfigured(): boolean {
  return !!publicBaseUrl();
}

export async function createUploadSlot(): Promise<{ uploadId: string; uploadUrl: string; expiresAt: string; curl: string }> {
  const base = publicBaseUrl();
  if (!base) {
    throw new Error(
      "Upload links are not configured on this server. Set SEVDESK_UPLOAD_PORT and SEVDESK_UPLOAD_PUBLIC_URL " +
        "(public https URL routed to that port), or use url / driveFileId instead."
    );
  }
  const dir = uploadDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await cleanupExpired(dir);
  const uploadId = randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + ttlMs();
  await writeFile(join(dir, `${key(uploadId)}.slot.json`), JSON.stringify({ expiresAt } satisfies Slot), { mode: 0o600 });
  const uploadUrl = `${base}/upload/${uploadId}`;
  return {
    uploadId,
    uploadUrl,
    expiresAt: new Date(expiresAt).toISOString(),
    curl: `curl --fail-with-body -F "file=@/PFAD/ZUR/DATEI.pdf" ${uploadUrl}`,
  };
}

/** Takes the uploaded file out of the inbox. Single use: it is deleted afterwards. */
export async function consumeUpload(uploadId: string): Promise<FetchedFile> {
  if (!ID_PATTERN.test(uploadId)) throw new Error("Invalid uploadId");
  const dir = uploadDir();
  const k = key(uploadId);
  const meta = await readJson<StoredMeta>(join(dir, `${k}.meta.json`));
  if (!meta) {
    const slot = await readJson<Slot>(join(dir, `${k}.slot.json`));
    if (slot && slot.expiresAt > Date.now()) {
      throw new Error("No file has been uploaded for this uploadId yet. Run the curl command first.");
    }
    throw new Error("Unknown or expired uploadId");
  }
  try {
    if (meta.expiresAt < Date.now()) throw new Error("Upload has expired");
    const buffer = await readFile(join(dir, `${k}.bin`));
    // Re-check: the file on disk is untrusted input as well.
    const mimeType = assertReceiptType(buffer, "Upload");
    return { buffer, filename: normalizeFilename(meta.filename, mimeType), mimeType, source: "upload" };
  } finally {
    await Promise.all([".meta.json", ".bin", ".slot.json"].map((s) => rm(join(dir, k + s), { force: true })));
  }
}

// ---------------------------------------------------------------------------
// HTTP endpoint
// ---------------------------------------------------------------------------

function reply(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body) + "\n");
}

async function extractFile(req: http.IncomingMessage, pathName: string | undefined): Promise<{ buffer: Buffer; filename?: string }> {
  const contentType = req.headers["content-type"] ?? "";
  const raw = await readLimited(req, "Upload", Number(req.headers["content-length"] ?? 0));
  if (contentType.toLowerCase().startsWith("multipart/form-data")) {
    const form = await new Response(new Uint8Array(raw), { headers: { "Content-Type": contentType } }).formData();
    const file = form.get("file");
    if (!file || typeof file === "string") throw new Error('multipart upload needs a field named "file"');
    return { buffer: Buffer.from(await file.arrayBuffer()), filename: file.name };
  }
  // Raw body, e.g. curl -T datei.pdf <URL>/  (curl appends the file name)
  const fromHeader = filenameFromContentDisposition(req.headers["content-disposition"]);
  return { buffer: raw, filename: fromHeader ?? pathName };
}

export async function handleUploadRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const m = url.pathname.match(/^\/upload\/([A-Za-z0-9_-]+)(?:\/([^/]+))?\/?$/);
  if (!m) return reply(res, 404, { error: "not found" });
  if (req.method !== "POST" && req.method !== "PUT") {
    res.setHeader("Allow", "POST, PUT");
    return reply(res, 405, { error: "use POST (multipart, field 'file') or PUT (raw body)" });
  }
  const uploadId = m[1];
  if (!ID_PATTERN.test(uploadId)) return reply(res, 404, { error: "unknown or expired upload link" });

  const dir = uploadDir();
  const k = key(uploadId);
  const slotPath = join(dir, `${k}.slot.json`);
  const claimedPath = join(dir, `${k}.claimed.json`);
  // Claim the slot atomically so two concurrent requests cannot both use it.
  try {
    await rename(slotPath, claimedPath);
  } catch {
    req.resume();
    return reply(res, 404, { error: "unknown, expired or already used upload link" });
  }
  try {
    const slot = await readJson<Slot>(claimedPath);
    if (!slot || slot.expiresAt < Date.now()) {
      req.resume();
      return reply(res, 410, { error: "upload link expired" });
    }
    let pathName: string | undefined;
    try {
      pathName = m[2] ? decodeURIComponent(m[2]) : undefined;
    } catch {
      pathName = undefined;
    }
    const { buffer, filename } = await extractFile(req, pathName);
    const mimeType = assertReceiptType(buffer, "Upload");
    const meta: StoredMeta = {
      filename: normalizeFilename(filename, mimeType),
      mimeType,
      size: buffer.length,
      expiresAt: slot.expiresAt,
    };
    await writeFile(join(dir, `${k}.bin`), buffer, { mode: 0o600 });
    await writeFile(join(dir, `${k}.meta.json`), JSON.stringify(meta), { mode: 0o600 });
    reply(res, 201, { ok: true, filename: meta.filename, mimeType, sizeBytes: buffer.length });
  } catch (err) {
    req.resume();
    // Failed uploads may be retried with the same link until it expires.
    await rename(claimedPath, slotPath).catch(() => undefined);
    reply(res, 400, { error: err instanceof Error ? err.message : String(err) });
    return;
  }
  await rm(claimedPath, { force: true });
}

/** Starts the upload endpoint if SEVDESK_UPLOAD_PORT is set. Safe to call from several processes. */
export async function startUploadServer(): Promise<http.Server | undefined> {
  const port = Number(process.env.SEVDESK_UPLOAD_PORT);
  if (!process.env.SEVDESK_UPLOAD_PORT || !Number.isInteger(port) || port <= 0) return undefined;
  const bind = process.env.SEVDESK_UPLOAD_BIND || "0.0.0.0";
  await mkdir(uploadDir(), { recursive: true, mode: 0o700 });
  const server = http.createServer((req, res) => {
    handleUploadRequest(req, res).catch((err) => {
      if (!res.headersSent) reply(res, 500, { error: "internal error" });
      console.error("upload endpoint error:", err);
    });
  });
  server.requestTimeout = 120_000;
  return new Promise((resolve) => {
    server.once("error", (err: NodeJS.ErrnoException) => {
      // Another process of this server already serves the port; it shares the inbox directory.
      if (err.code === "EADDRINUSE") console.error(`upload endpoint: port ${port} already in use, not starting a second listener`);
      else console.error("upload endpoint failed to start:", err);
      resolve(undefined);
    });
    server.listen(port, bind, () => {
      console.error(`upload endpoint listening on ${bind}:${port}`);
      const dir = uploadDir();
      setInterval(() => void cleanupExpired(dir), 5 * 60_000).unref();
      resolve(server);
    });
  });
}

// Exposed for tests.
export async function _inboxFileExists(uploadId: string, suffix: string): Promise<boolean> {
  return stat(join(uploadDir(), key(uploadId) + suffix)).then(
    () => true,
    () => false
  );
}
