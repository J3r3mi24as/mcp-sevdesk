import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fetchFromUrl, normalizeFilename, parseDriveFileId } from "../src/tools/fileSource.js";
import { voucherTools } from "../src/tools/vouchers.js";
import { createSevdeskClient } from "../src/client.js";

const PDF = Buffer.from("%PDF-1.4\n%test receipt\n%%EOF\n");

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/rechnung.pdf") {
      res.writeHead(200, { "Content-Type": "application/pdf" });
      res.end(PDF);
    } else if (req.url === "/download?id=1") {
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": "attachment; filename*=UTF-8''Hosting%20Oktober.pdf",
      });
      res.end(PDF);
    } else if (req.url === "/login") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html>login</html>");
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
  vi.unstubAllGlobals();
});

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

describe("normalizeFilename", () => {
  it("ergänzt eine Endung und entfernt Pfadzeichen", () => {
    expect(normalizeFilename("Beleg", "application/pdf")).toBe("Beleg.pdf");
    expect(normalizeFilename("a/b.png", "image/png")).toBe("a_b.png");
    expect(normalizeFilename(undefined, "image/jpeg")).toBe("beleg.jpg");
  });
});

describe("fetchFromUrl", () => {
  it("lädt eine PDF per URL", async () => {
    const f = await fetchFromUrl(`${base}/rechnung.pdf`);
    expect(f.filename).toBe("rechnung.pdf");
    expect(f.mimeType).toBe("application/pdf");
    expect(f.buffer.equals(PDF)).toBe(true);
  });

  it("nimmt den Namen aus Content-Disposition und leitet den MIME-Typ ab", async () => {
    const f = await fetchFromUrl(`${base}/download?id=1`);
    expect(f.filename).toBe("Hosting Oktober.pdf");
    expect(f.mimeType).toBe("application/pdf");
  });

  it("lehnt HTML-Seiten ab (z. B. Login statt Datei)", async () => {
    await expect(fetchFromUrl(`${base}/login`)).rejects.toThrow(/HTML page/);
  });

  it("meldet HTTP-Fehler", async () => {
    await expect(fetchFromUrl(`${base}/fehlt.pdf`)).rejects.toThrow(/HTTP 404/);
  });

  it("lehnt andere Protokolle ab", async () => {
    await expect(fetchFromUrl("file:///etc/passwd")).rejects.toThrow(/Only http/);
  });
});

describe("upload_voucher_file_from_source", () => {
  it("lädt die Datei und schickt sie als multipart an uploadTempFile", async () => {
    const realFetch = globalThis.fetch;
    let captured: Request | undefined;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.url.startsWith("https://my.sevdesk.de/")) {
        captured = req.clone();
        return new Response(JSON.stringify({ objects: { filename: "abc123.pdf", pages: 1 } }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      return realFetch(input, init);
    });

    const client = createSevdeskClient("test-token");
    const result = await voucherTools.upload_voucher_file_from_source.handler(client, {
      url: `${base}/rechnung.pdf`,
      fileName: "RE-2026-0412",
    });

    expect(result).toMatchObject({ filename: "abc123.pdf", originalFilename: "RE-2026-0412.pdf", mimeType: "application/pdf" });
    expect(captured?.url).toBe("https://my.sevdesk.de/api/v1/Voucher/Factory/uploadTempFile");
    expect(captured?.headers.get("authorization")).toBe("test-token");
    expect(captured?.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    const form = await captured!.formData();
    const file = form.get("file") as File;
    expect(file.name).toBe("RE-2026-0412.pdf");
    expect(Buffer.from(await file.arrayBuffer()).equals(PDF)).toBe(true);

    vi.stubGlobal("fetch", realFetch);
  });

  it("verlangt genau eine Quelle", async () => {
    const client = createSevdeskClient("test-token");
    await expect(voucherTools.upload_voucher_file_from_source.handler(client, {})).rejects.toThrow(/exactly one/);
    await expect(
      voucherTools.upload_voucher_file_from_source.handler(client, { url: "https://x.y/a.pdf", driveFileId: "1AbCdEfGhIjKl" })
    ).rejects.toThrow(/exactly one/);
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
        const [h, p, s] = assertion.split(".");
        const v = createVerify("RSA-SHA256");
        v.update(`${h}.${p}`);
        expect(v.verify(publicKey, Buffer.from(s, "base64url"))).toBe(true);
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

    vi.unstubAllEnvs();
  });
});
