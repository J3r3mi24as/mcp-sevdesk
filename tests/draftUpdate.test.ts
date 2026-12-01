import { describe, it, expect } from "vitest";
import { draftUpdateBody, updateProblems, voucherTools } from "../src/tools/vouchers.js";
import type { SevdeskClient } from "../src/client.js";

// Offline: a fake sevdesk that keeps one voucher in memory and applies
// saveVoucher updates the way the API docs describe them.
function fakeSevdesk(initial: { status: string; documentId?: string | null }, behaviour: {
  dropPositions?: boolean;
  ignoreStatus?: boolean;
} = {}) {
  const voucher: Record<string, any> = {
    id: "77",
    objectName: "Voucher",
    status: initial.status,
    voucherDate: "2026-12-01T00:00:00+01:00",
    supplierName: "Testlieferant",
    description: "Test",
    creditDebit: "C",
    voucherType: "VOU",
    currency: "EUR",
    taxType: "custom",
    taxRule: null,
    taxSet: { id: "1", objectName: "TaxSet", extra: "x" },
    sumGross: "12",
    sumNet: "9.5",
    create: "2026-12-01T09:00:00+01:00",
    document: initial.documentId === null ? null : { id: initial.documentId ?? "500", objectName: "Document" },
  };
  let positions = [
    { id: "1", sumGross: "11.4", taxRate: "20" },
    { id: "2", sumGross: "0.6", taxRate: "0" },
  ];
  const posts: any[] = [];
  const client = {
    GET: async (path: string) => {
      if (path === "/Voucher/{voucherId}") return { data: { objects: [{ ...voucher }] }, error: undefined };
      if (path === "/VoucherPos") return { data: { objects: positions.map((p) => ({ ...p })) }, error: undefined };
      throw new Error(`unexpected GET ${path}`);
    },
    POST: async (path: string, opts: any) => {
      if (path !== "/Voucher/Factory/saveVoucher") throw new Error(`unexpected POST ${path}`);
      posts.push(opts.body);
      if (!behaviour.ignoreStatus) voucher.status = String(opts.body.voucher.status);
      if (opts.body.filename) voucher.document = { id: "501", objectName: "Document" };
      if (behaviour.dropPositions) positions = [];
      return { data: { objects: { voucher } }, error: undefined };
    },
  } as unknown as SevdeskClient;
  return { client, posts, voucher };
}

describe("draftUpdateBody", () => {
  const voucher = {
    id: "77", status: "50", supplierName: "X", sumGross: "12", create: "t",
    taxSet: { id: "1", objectName: "TaxSet", extra: "x" }, document: { id: "500", objectName: "Document" },
  };

  it("schickt nur schreibbare Felder, Referenzen als id/objectName, keine Positionen", () => {
    const body = draftUpdateBody(voucher, { status: 100 }) as any;
    expect(body.voucher).toEqual({
      id: 77, objectName: "Voucher", mapAll: true, supplierName: "X",
      taxSet: { id: "1", objectName: "TaxSet" }, document: { id: "500", objectName: "Document" }, status: 100,
    });
    expect(body.voucherPosSave).toBeNull();
    expect(body.voucherPosDelete).toBeNull();
    expect(body).not.toHaveProperty("filename");
  });

  it("setzt filename als letztes Feld und lässt das alte Dokument weg", () => {
    const body = draftUpdateBody(voucher, { status: 50, filename: "tmp.pdf" }) as any;
    expect(Object.keys(body)).toEqual(["voucher", "voucherPosSave", "voucherPosDelete", "filename"]);
    expect(body.voucher).not.toHaveProperty("document");
    expect(body.voucher.status).toBe(50);
  });
});

describe("updateProblems", () => {
  const snap = { status: "50", sumGross: "12", documentId: "500", positions: [{ id: "1", sumGross: "12", taxRate: "20" }] };
  it("meldet nichts, wenn nur der Status wie erwartet wechselt", () => {
    expect(updateProblems(snap, { ...snap, status: "100" }, { status: "100", documentChanged: false })).toEqual([]);
  });
  it("meldet verlorene Positionen und geänderte Datei", () => {
    const p = updateProblems(snap, { ...snap, status: "100", positions: [], documentId: null }, { status: "100", documentChanged: false });
    expect(p).toContain("positions changed");
    expect(p).toContain("attached file changed");
  });
});

describe("release_voucher", () => {
  it("hebt einen Entwurf auf offen und lässt Positionen und Datei stehen", async () => {
    const { client, posts } = fakeSevdesk({ status: "50" });
    const result = await voucherTools.release_voucher.handler(client, { voucherId: 77 });
    expect(posts).toHaveLength(1);
    expect(posts[0].voucher.status).toBe(100);
    expect(result.after.status).toBe("100");
    expect(result.after.positions).toEqual(result.before.positions);
    expect(result.after.documentId).toBe("500");
  });

  for (const status of ["100", "1000"]) {
    it(`lehnt Status ${status} ab, ohne zu schreiben`, async () => {
      const { client, posts } = fakeSevdesk({ status });
      await expect(voucherTools.release_voucher.handler(client, { voucherId: 77 })).rejects.toThrow(/only a draft/);
      expect(posts).toHaveLength(0);
    });
  }

  it("meldet laut, wenn sevDesk dabei Positionen verliert", async () => {
    const { client } = fakeSevdesk({ status: "50" }, { dropPositions: true });
    await expect(voucherTools.release_voucher.handler(client, { voucherId: 77 })).rejects.toThrow(/positions changed/);
  });

  it("meldet, wenn der Status nicht wechselt", async () => {
    const { client } = fakeSevdesk({ status: "50" }, { ignoreStatus: true });
    await expect(voucherTools.release_voucher.handler(client, { voucherId: 77 })).rejects.toThrow(/expected 100/);
  });
});

describe("replace_voucher_file", () => {
  it("hängt an einen Entwurf eine neue Datei, Status bleibt 50", async () => {
    const { client, posts } = fakeSevdesk({ status: "50" });
    const result = await voucherTools.replace_voucher_file.handler(client, { voucherId: 77, filename: "tmp.pdf" });
    expect(posts[0].filename).toBe("tmp.pdf");
    expect(posts[0].voucher.status).toBe(50);
    expect(result.after.status).toBe("50");
    expect(result.after.documentId).toBe("501");
  });

  it("geht auch bei einem Entwurf ohne Datei", async () => {
    const { client } = fakeSevdesk({ status: "50", documentId: null });
    const result = await voucherTools.replace_voucher_file.handler(client, { voucherId: 77, filename: "tmp.pdf" });
    expect(result.before.documentId).toBeNull();
    expect(result.after.documentId).toBe("501");
  });

  it("lehnt einen offenen Beleg ab", async () => {
    const { client, posts } = fakeSevdesk({ status: "100" });
    await expect(
      voucherTools.replace_voucher_file.handler(client, { voucherId: 77, filename: "tmp.pdf" }),
    ).rejects.toThrow(/only a draft/);
    expect(posts).toHaveLength(0);
  });
});
