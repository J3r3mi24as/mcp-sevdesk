import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertReceiptType,
  fetchFromUrl,
  isBlockedAddress,
  maxBytes,
  normalizeFilename,
  parseDriveFileId,
  sniffMimeType,
} from "../src/tools/fileSource.js";
import { voucherTools } from "../src/tools/vouchers.js";
import { createSevdeskClient } from "../src/client.js";
import { consumeUpload, createUploadSlot, handleUploadRequest } from "../src/uploadInbox.js";

const PDF = Buffer.from("%PDF-1.4\n%test receipt\n%%EOF\n");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const realFetch = globalThis.fetch;

let server: Server;
let base: string;
let port: number;
let downloads = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    downloads++;
    if (req.url === "/rechnung.pdf") {
      res.writeHead(200, { "Content-Type": "application/pdf" });
      res.end(PDF);
    } else if (req.url === "/download?id=1") {
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": "attachment; filename*=UTF-8''Hosting%20Oktober.pdf",
      });
      res.end(PDF);
    } else if (req.url === "/fake.pdf") {
      res.writeHead(200, { "Content-Type": "application/pdf" });
      res.end('{"secret":"from internal service"}');
    } else if (req.url === "/redirect-ok") {
      res.writeHead(302, { Location: "/rechnung.pdf" });
      res.end();
    } else if (req.url === "/redirect-metadata") {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
    } else if (req.url === "/redirect-loop") {
      res.writeHead(302, { Location: "/redirect-loop" });
      res.end();
    } else if (req.url === "/login") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html>login</html>");
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

afterAll(() => {
  server.close();
});

/** Tests reach the local server only because 127.0.0.1 is allowlisted explicitly. */
function allowLocal() {
  vi.stubEnv("SEVDESK_FETCH_ALLOWED_HOSTS", "127.0.0.1");
}

describe("parseDriveFileId", () => {
  it("erkennt die gängigen Drive-Link-Formen", () => {
    const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    expect(parseDriveFileId(`https://drive.google.com/file/d/${id}/view?usp=sharing`)).toBe(id);
    expect(parseDriveFileId(`https://drive.google.com/open?id=${id}`)).toBe(id);
    expect(parseDriveFileId(`https://drive.google.com/uc?export=download&id=${id}`)).toBe(id);
    expect(parseDriveFileId(`https://docs.google.com/document/d/${id}/edit`)).toBe(id);
    expect(parseDriveFileId("https://example.com/file/d/1AbCdEfGhIjKlMnOp/view")).toBeUndefined();
    expect(parseDriveFileId("kein link")).toBeUndefined();
  });
});

describe("Dateityp-Prüfung", () => {
  it("erkennt Belegformate an den Magic Bytes", () => {
    expect(sniffMimeType(PDF)).toBe("application/pdf");
    expect(sniffMimeType(PNG)).toBe("image/png");
    expect(sniffMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffMimeType(Buffer.from('<?xml version="1.0"?><Invoice/>'))).toBe("application/xml");
  });

  it("lehnt JSON, Text, HTML und Binärmüll ab", () => {
    expect(() => assertReceiptType(Buffer.from('{"a":1}'), "T")).toThrow(/not a supported receipt/);
    expect(() => assertReceiptType(Buffer.from("hallo"), "T")).toThrow(/not a supported receipt/);
    expect(() => assertReceiptType(Buffer.from('<?xml version="1.0"?><!DOCTYPE html><html>'), "T")).toThrow();
    expect(() => assertReceiptType(Buffer.from([1, 2, 3, 4]), "T")).toThrow();
    expect(() => assertReceiptType(Buffer.alloc(0), "T")).toThrow(/empty/);
  });

  it("passt die Dateiendung an den erkannten Typ an", () => {
    expect(normalizeFilename("Beleg", "application/pdf")).toBe("Beleg.pdf");
    expect(normalizeFilename("a/b.png", "image/png")).toBe("a_b.png");
    expect(normalizeFilename("scan.pdf", "image/png")).toBe("scan.png");
    expect(normalizeFilename("foto.JPEG", "image/jpeg")).toBe("foto.JPEG");
    expect(normalizeFilename(undefined, "image/jpeg")).toBe("beleg.jpg");
  });
});

describe("Größenlimit", () => {
  it("fällt bei ungültigem SEVDESK_FETCH_MAX_BYTES auf 20 MB zurück", () => {
    vi.stubEnv("SEVDESK_FETCH_MAX_BYTES", "abc");
    expect(maxBytes()).toBe(20 * 1024 * 1024);
    vi.stubEnv("SEVDESK_FETCH_MAX_BYTES", "-5");
    expect(maxBytes()).toBe(20 * 1024 * 1024);
    vi.stubEnv("SEVDESK_FETCH_MAX_BYTES", "1000");
    expect(maxBytes()).toBe(1000);
  });

  it("bricht bei Überschreitung ab", async () => {
    allowLocal();
    vi.stubEnv("SEVDESK_FETCH_MAX_BYTES", "10");
    await expect(fetchFromUrl(`${base}/rechnung.pdf`)).rejects.toThrow(/limit is 10|exceeds 10/);
  });
});

describe("SSRF-Schutz", () => {
  it("klassifiziert private und öffentliche Adressen", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1"]) {
      expect(isBlockedAddress(a), a).toBe(true);
    }
    for (const a of ["8.8.8.8", "1.1.1.1", "2a00:1450:4001::1"]) {
      expect(isBlockedAddress(a), a).toBe(false);
    }
  });

  it("sperrt Loopback ohne Allowlist, als IP und als Hostname", async () => {
    await expect(fetchFromUrl(`${base}/rechnung.pdf`)).rejects.toThrow(/private or reserved/);
    await expect(fetchFromUrl(`http://localhost:${port}/rechnung.pdf`)).rejects.toThrow(/private or reserved/);
  });

  it("prüft jede Weiterleitung gegen die Allowlist", async () => {
    allowLocal();
    await expect(fetchFromUrl(`${base}/redirect-metadata`)).rejects.toThrow(/169\.254\.169\.254 is not in SEVDESK_FETCH_ALLOWED_HOSTS/);
  });

  it("folgt erlaubten Weiterleitungen und begrenzt Schleifen", async () => {
    allowLocal();
    const f = await fetchFromUrl(`${base}/redirect-ok`);
    expect(f.filename).toBe("rechnung.pdf");
    await expect(fetchFromUrl(`${base}/redirect-loop`)).rejects.toThrow(/more than 5 redirects/);
  });

  it("lehnt andere Protokolle und Zugangsdaten in der URL ab", async () => {
    await expect(fetchFromUrl("file:///etc/passwd")).rejects.toThrow(/only http/);
    allowLocal();
    await expect(fetchFromUrl(`http://user:pw@127.0.0.1:${port}/rechnung.pdf`)).rejects.toThrow(/credentials/);
  });

  it("lädt keinen Nicht-Beleg hoch, auch wenn der Server application/pdf behauptet", async () => {
    allowLocal();
    await expect(fetchFromUrl(`${base}/fake.pdf`)).rejects.toThrow(/not a supported receipt.*application\/pdf/);
  });
});

describe("fetchFromUrl", () => {
  it("lädt eine PDF per URL", async () => {
    allowLocal();
    const f = await fetchFromUrl(`${base}/rechnung.pdf`);
    expect(f.filename).toBe("rechnung.pdf");
    expect(f.mimeType).toBe("application/pdf");
    expect(f.buffer.equals(PDF)).toBe(true);
  });

  it("nimmt den Namen aus Content-Disposition und den Typ aus dem Inhalt", async () => {
    allowLocal();
    const f = await fetchFromUrl(`${base}/download?id=1`);
    expect(f.filename).toBe("Hosting Oktober.pdf");
    expect(f.mimeType).toBe("application/pdf");
  });

  it("lehnt HTML-Seiten ab (z. B. Login statt Datei)", async () => {
    allowLocal();
    await expect(fetchFromUrl(`${base}/login`)).rejects.toThrow(/HTML page/);
  });

  it("meldet HTTP-Fehler", async () => {
    allowLocal();
    await expect(fetchFromUrl(`${base}/fehlt.pdf`)).rejects.toThrow(/HTTP 404/);
  });
});

// ---------------------------------------------------------------------------
// sevdesk mock
// ---------------------------------------------------------------------------

interface MockState {
  status: string;
  document: { id: string; objectName: string } | null;
  positions: Array<Record<string, unknown>>;
  changePositionsOnSave?: boolean;
  calls: Array<{ method: string; path: string; req: Request }>;
}

function voucherObject(s: MockState) {
  return {
    id: "123",
    objectName: "Voucher",
    create: "2026-11-17T10:00:00+01:00",
    update: "2026-11-17T10:00:00+01:00",
    sevClient: { id: "1", objectName: "SevClient" },
    createUser: { id: "2", objectName: "SevUser" },
    voucherDate: "2026-11-10T00:00:00+01:00",
    supplier: null,
    supplierName: "Hetzner Online GmbH",
    description: "R0012345 Server November",
    document: s.document,
    status: s.status,
    sumNet: "10",
    sumTax: "2",
    sumGross: "12",
    taxType: "custom",
    taxSet: { id: "131709", objectName: "TaxSet" },
    creditDebit: "C",
    voucherType: "VOU",
    currency: "EUR",
  };
}

function mockSevdesk(s: MockState) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    if (!req.url.startsWith("https://my.sevdesk.de/")) return realFetch(input, init);
    const url = new URL(req.url);
    const path = url.pathname.replace("/api/v1", "");
    s.calls.push({ method: req.method, path, req: req.clone() });
    const json = (body: unknown, status = 200) => Response.json(body, { status });
    if (req.method === "GET" && path === "/Voucher/123") return json({ objects: [voucherObject(s)] });
    if (req.method === "GET" && path === "/VoucherPos") return json({ objects: s.positions });
    if (req.method === "POST" && path === "/Voucher/Factory/uploadTempFile") return json({ objects: { filename: "abc123.pdf", pages: 1 } }, 201);
    if (req.method === "POST" && path === "/Voucher/Factory/saveVoucher") {
      s.document = { id: "999", objectName: "Document" };
      if (s.changePositionsOnSave) s.positions = [];
      return json({ objects: { voucher: voucherObject(s) } }, 201);
    }
    return json({ error: { message: "unexpected " + path } }, 500);
  });
}

function draftState(): MockState {
  return {
    status: "50",
    document: null,
    positions: [
      { id: "77", objectName: "VoucherPos", accountingType: { id: "26", objectName: "AccountingType" }, taxRate: "20", net: "0", isAsset: "0", sumNet: "10", sumTax: "2", sumGross: "12", comment: null },
    ],
    calls: [],
  };
}

describe("upload_voucher_file_from_source", () => {
  it("lädt die Datei und schickt sie als multipart an uploadTempFile", async () => {
    allowLocal();
    const s = draftState();
    mockSevdesk(s);
    const client = createSevdeskClient("test-token");
    const result = await voucherTools.upload_voucher_file_from_source.handler(client, {
      url: `${base}/rechnung.pdf`,
      fileName: "RE-2026-0412",
    });

    expect(result).toMatchObject({ filename: "abc123.pdf", originalFilename: "RE-2026-0412.pdf", mimeType: "application/pdf", attached: undefined });
    const upload = s.calls.find((c) => c.path === "/Voucher/Factory/uploadTempFile")!;
    expect(upload.req.headers.get("authorization")).toBe("test-token");
    expect(upload.req.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    const file = (await upload.req.formData()).get("file") as File;
    expect(file.name).toBe("RE-2026-0412.pdf");
    expect(Buffer.from(await file.arrayBuffer()).equals(PDF)).toBe(true);
    expect(s.calls.some((c) => c.path === "/Voucher/Factory/saveVoucher")).toBe(false);
  });

  it("verlangt genau eine Quelle", async () => {
    const client = createSevdeskClient("test-token");
    await expect(voucherTools.upload_voucher_file_from_source.handler(client, {})).rejects.toThrow(/exactly one/);
    await expect(
      voucherTools.upload_voucher_file_from_source.handler(client, { url: "https://x.y/a.pdf", driveFileId: "1AbCdEfGhIjKl" })
    ).rejects.toThrow(/exactly one/);
  });

  it("hängt die Datei an einen Entwurf und prüft die Positionen", async () => {
    allowLocal();
    const s = draftState();
    mockSevdesk(s);
    const client = createSevdeskClient("test-token");
    const result = await voucherTools.upload_voucher_file_from_source.handler(client, { url: `${base}/rechnung.pdf`, voucherId: 123 });

    expect(result.attached).toEqual({ voucherId: 123, documentId: "999", positionsUnchanged: true });
    const save = s.calls.find((c) => c.path === "/Voucher/Factory/saveVoucher")!;
    const body = await save.req.json();
    expect(Object.keys(body)).toEqual(["voucher", "voucherPosSave", "voucherPosDelete", "filename"]);
    expect(body.filename).toBe("abc123.pdf");
    expect(body.voucherPosSave).toBeNull();
    expect(body.voucher).toMatchObject({ id: 123, objectName: "Voucher", mapAll: true, status: "50", supplierName: "Hetzner Online GmbH", taxSet: { id: "131709", objectName: "TaxSet" } });
    for (const ro of ["create", "update", "sevClient", "createUser", "sumNet", "sumGross", "document"]) {
      expect(body.voucher, ro).not.toHaveProperty(ro);
    }
  });

  it("prüft den Beleg vor dem Download: kein Entwurf → Abbruch ohne Upload", async () => {
    allowLocal();
    const s = draftState();
    s.status = "100";
    mockSevdesk(s);
    const before = downloads;
    const client = createSevdeskClient("test-token");
    await expect(
      voucherTools.upload_voucher_file_from_source.handler(client, { url: `${base}/rechnung.pdf`, voucherId: 123 })
    ).rejects.toThrow(/status 100/);
    expect(downloads).toBe(before);
    expect(s.calls.some((c) => c.path === "/Voucher/Factory/uploadTempFile")).toBe(false);
  });

  it("ersetzt kein vorhandenes Dokument", async () => {
    allowLocal();
    const s = draftState();
    s.document = { id: "5", objectName: "Document" };
    mockSevdesk(s);
    const client = createSevdeskClient("test-token");
    await expect(
      voucherTools.upload_voucher_file_from_source.handler(client, { url: `${base}/rechnung.pdf`, voucherId: 123 })
    ).rejects.toThrow(/already has a document/);
  });

  it("meldet geänderte Positionen nach dem Anhängen", async () => {
    allowLocal();
    const s = draftState();
    s.changePositionsOnSave = true;
    mockSevdesk(s);
    const client = createSevdeskClient("test-token");
    await expect(
      voucherTools.upload_voucher_file_from_source.handler(client, { url: `${base}/rechnung.pdf`, voucherId: 123 })
    ).rejects.toThrow(/changed unexpectedly.*"positionsChanged":true/);
  });
});

describe("upload_voucher_file (Base64)", () => {
  it("hängt mit voucherId an den Entwurf an, statt sie zu ignorieren", async () => {
    const s = draftState();
    mockSevdesk(s);
    const client = createSevdeskClient("test-token");
    const result: any = await voucherTools.upload_voucher_file.handler(client, {
      voucherId: 123,
      fileName: "x.pdf",
      base64Content: PDF.toString("base64"),
    });
    expect(result.attached.documentId).toBe("999");
    expect(s.calls.some((c) => c.path === "/Voucher/Factory/saveVoucher")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Upload inbox (local files without base64)
// ---------------------------------------------------------------------------

describe("Upload-Link für lokale Dateien", () => {
  let dir: string;
  let inbox: Server;
  let inboxBase: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "inbox-test-"));
    inbox = createServer((req, res) => void handleUploadRequest(req, res));
    await new Promise<void>((r) => inbox.listen(0, "127.0.0.1", r));
    inboxBase = `http://127.0.0.1:${(inbox.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    inbox.close();
    await rm(dir, { recursive: true, force: true });
  });

  function configure() {
    vi.stubEnv("SEVDESK_UPLOAD_DIR", dir);
    vi.stubEnv("SEVDESK_UPLOAD_PUBLIC_URL", inboxBase + "/");
  }

  it("ist ohne Konfiguration deaktiviert", async () => {
    vi.stubEnv("SEVDESK_UPLOAD_PUBLIC_URL", "");
    await expect(createUploadSlot()).rejects.toThrow(/not configured/);
  });

  it("funktioniert mit dem gelieferten curl-Befehl, einmalig", async () => {
    configure();
    const slot = await createUploadSlot();
    expect(slot.uploadUrl).toBe(`${inboxBase}/upload/${slot.uploadId}`);
    const local = join(dir, "Rechnung Oktober ä.pdf");
    await writeFile(local, PDF);
    const cmd = slot.curl.replace("/PFAD/ZUR/DATEI.pdf", local);
    const args = cmd.match(/"[^"]*"|\S+/g)!.slice(1).map((a) => a.replace(/^"|"$/g, ""));

    const out = await new Promise<string>((resolve, reject) =>
      execFile("curl", ["--noproxy", "*", "-sS", ...args], (err, stdout, stderr) => (err ? reject(new Error(stderr || stdout)) : resolve(stdout)))
    );
    expect(JSON.parse(out)).toMatchObject({ ok: true, filename: "Rechnung Oktober ä.pdf", mimeType: "application/pdf" });

    const again = await realFetch(slot.uploadUrl, { method: "PUT", body: PDF });
    expect(again.status).toBe(404);

    const file = await consumeUpload(slot.uploadId);
    expect(file.filename).toBe("Rechnung Oktober ä.pdf");
    expect(file.buffer.equals(PDF)).toBe(true);
    await expect(consumeUpload(slot.uploadId)).rejects.toThrow(/Unknown or expired/);
  });

  it("nimmt auch rohe PUT-Uploads mit Dateiname im Pfad an", async () => {
    configure();
    const slot = await createUploadSlot();
    const res = await realFetch(`${slot.uploadUrl}/scan%2001.png`, { method: "PUT", body: PNG });
    expect(res.status).toBe(201);
    const file = await consumeUpload(slot.uploadId);
    expect(file).toMatchObject({ filename: "scan 01.png", mimeType: "image/png" });
  });

  it("lehnt Nicht-Belege ab, der Link bleibt dann nutzbar", async () => {
    configure();
    const slot = await createUploadSlot();
    const bad = await realFetch(slot.uploadUrl, { method: "PUT", body: '{"x":1}' });
    expect(bad.status).toBe(400);
    await expect(consumeUpload(slot.uploadId)).rejects.toThrow(/No file has been uploaded for this uploadId yet/);
    const good = await realFetch(slot.uploadUrl, { method: "PUT", body: PDF });
    expect(good.status).toBe(201);
  });

  it("weist abgelaufene und unbekannte Links ab", async () => {
    configure();
    vi.stubEnv("SEVDESK_UPLOAD_TTL_MINUTES", "0.0001");
    const slot = await createUploadSlot();
    await new Promise((r) => setTimeout(r, 20));
    expect((await realFetch(slot.uploadUrl, { method: "PUT", body: PDF })).status).toBe(410);
    expect((await realFetch(`${inboxBase}/upload/${"A".repeat(43)}`, { method: "PUT", body: PDF })).status).toBe(404);
    expect((await realFetch(`${inboxBase}/upload/${slot.uploadId}`)).status).toBe(405);
  });

  it("wird über uploadId an sevdesk weitergereicht und angehängt", async () => {
    configure();
    const slot = await createUploadSlot();
    expect((await realFetch(slot.uploadUrl, { method: "PUT", body: PDF })).status).toBe(201);
    const s = draftState();
    mockSevdesk(s);
    const client = createSevdeskClient("test-token");
    const result = await voucherTools.upload_voucher_file_from_source.handler(client, { uploadId: slot.uploadId, voucherId: 123 });
    expect(result).toMatchObject({ filename: "abc123.pdf", source: "upload", attached: { documentId: "999" } });
  });
});

describe("fetchFromDrive mit Service Account", () => {
  it("holt ein Token per signiertem JWT und lädt die Datei über die Drive API", async () => {
    const { generateKeyPairSync, createVerify } = await import("node:crypto");
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    vi.stubEnv(
      "GOOGLE_SERVICE_ACCOUNT_KEY",
      JSON.stringify({ client_email: "sa@test.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) })
    );
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      calls.push(req.url);
      if (req.url === "https://oauth2.googleapis.com/token") {
        const assertion = new URLSearchParams(await req.text()).get("assertion")!;
        const [h, p, sig] = assertion.split(".");
        const v = createVerify("RSA-SHA256");
        v.update(`${h}.${p}`);
        expect(v.verify(publicKey, Buffer.from(sig, "base64url"))).toBe(true);
        expect(JSON.parse(Buffer.from(p, "base64url").toString()).scope).toBe("https://www.googleapis.com/auth/drive.readonly");
        return Response.json({ access_token: "tok", expires_in: 3600 });
      }
      expect(req.headers.get("authorization")).toBe("Bearer tok");
      if (req.url.includes("fields=")) {
        return Response.json({ name: "Rechnung Hosting.pdf", mimeType: "application/pdf", size: String(PDF.length) });
      }
      return new Response(PDF, { headers: { "Content-Type": "application/pdf" } });
    });

    const { fetchFromDrive } = await import("../src/tools/fileSource.js");
    const f = await fetchFromDrive("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view");
    expect(f.filename).toBe("Rechnung Hosting.pdf");
    expect(f.buffer.equals(PDF)).toBe(true);
    expect(calls[2]).toContain("/files/1AbCdEfGhIjKlMnOpQr?alt=media");
  });
});
