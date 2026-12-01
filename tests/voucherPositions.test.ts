import { describe, it, expect } from "vitest";
import { buildVoucherPositions, voucherTaxRate, voucherTools } from "../src/tools/vouchers.js";
import type { SevdeskClient } from "../src/client.js";

// Offline: captures the saveVoucher body instead of calling sevdesk.
function captureClient() {
  const calls: Array<{ path: string; body: any; query: any }> = [];
  const client = {
    POST: async (path: string, opts: any) => {
      calls.push({ path, body: opts.body, query: undefined });
      return { data: { ok: true }, error: undefined };
    },
    GET: async (path: string, opts: any) => {
      calls.push({ path, body: undefined, query: opts.params.query });
      return { data: { objects: [] }, error: undefined };
    },
  } as unknown as SevdeskClient;
  return { client, calls };
}

const base = {
  supplierName: "Testlieferant",
  voucherDate: "2026-12-01",
  description: "Test",
  taxType: "default" as const,
};

describe("buildVoucherPositions", () => {
  it("setzt bei geschäftlicher Bewirtung Trinkgeld und Anlass", () => {
    const [pos] = buildVoucherPositions([
      { accountingTypeId: 44, taxRate: 20, sumGross: 11.4, cateringTip: 0.6, cateringType: "business" },
    ]);
    expect(pos).toMatchObject({
      sumGross: 11.4,
      taxRate: 20,
      cateringTip: 0.6,
      specialAccountingField3: "catering-business",
      cateringTaxRate: null,
      accountingType: { id: 44, objectName: "AccountingType" },
    });
  });

  it("lässt die Bewirtungsfelder ohne Anlass weg", () => {
    const [pos] = buildVoucherPositions([{ accountingTypeId: 1, taxRate: 20, sumGross: 10 }]);
    expect(pos).not.toHaveProperty("cateringTip");
    expect(pos).not.toHaveProperty("specialAccountingField3");
    expect(pos).not.toHaveProperty("cateringTaxRate");
  });

  it("setzt Trinkgeld 0, wenn nur der Anlass angegeben ist", () => {
    const [pos] = buildVoucherPositions([
      { accountingTypeId: 44, taxRate: 20, sumGross: 10, cateringType: "business" },
    ]);
    expect(pos.cateringTip).toBe(0);
  });

  it("wirft bei Trinkgeld ohne Anlass", () => {
    expect(() =>
      buildVoucherPositions([{ accountingTypeId: 44, taxRate: 20, sumGross: 10, cateringTip: 1 }]),
    ).toThrow(/cateringType/);
  });
});

describe("voucherTaxRate", () => {
  it("nimmt den ersten Satz über 0", () => {
    expect(voucherTaxRate([{ taxRate: 0 }, { taxRate: 20 }, { taxRate: 10 }])).toBe(20);
  });
  it("bleibt bei 0, wenn alle Sätze 0 sind", () => {
    expect(voucherTaxRate([{ taxRate: 0 }, { taxRate: 0 }])).toBe(0);
  });
});

describe("create_voucher (Payload)", () => {
  it("baut wie bisher genau eine Position ohne positions", async () => {
    const { client, calls } = captureClient();
    await voucherTools.create_voucher.handler(client, {
      ...base, accountingTypeId: 5, taxRate: 20, sumGross: 120,
    });
    const body = calls[0].body;
    expect(calls[0].path).toBe("/Voucher/Factory/saveVoucher");
    expect(body.voucherPosSave).toHaveLength(1);
    expect(body.voucherPosSave[0]).toMatchObject({ sumGross: 120, taxRate: 20, net: false });
    expect(body.voucher.taxSet.id).toBe(131709);
    expect(body.voucher.status).toBe(50);
  });

  it("übergibt Trinkgeld und Anlass bei einer Position", async () => {
    const { client, calls } = captureClient();
    await voucherTools.create_voucher.handler(client, {
      ...base, accountingTypeId: 44, taxRate: 20, sumGross: 11.4, cateringTip: 0.6, cateringType: "business",
    });
    expect(calls[0].body.voucherPosSave[0]).toMatchObject({
      sumGross: 11.4, cateringTip: 0.6, specialAccountingField3: "catering-business", cateringTaxRate: null,
    });
  });

  it("legt je Eintrag in positions eine Position an, TaxSet aus erstem Satz > 0", async () => {
    const { client, calls } = captureClient();
    await voucherTools.create_voucher.handler(client, {
      ...base,
      positions: [
        { accountingTypeId: 7, taxRate: 0, sumGross: 3 },
        { accountingTypeId: 44, taxRate: 20, sumGross: 11.4, cateringTip: 0.6, cateringType: "business" },
      ],
    });
    const body = calls[0].body;
    expect(body.voucherPosSave).toHaveLength(2);
    expect(body.voucherPosSave[0]).toMatchObject({ taxRate: 0, sumGross: 3 });
    expect(body.voucherPosSave[0]).not.toHaveProperty("cateringTip");
    expect(body.voucherPosSave[1]).toMatchObject({ taxRate: 20, cateringTip: 0.6 });
    expect(body.voucher.taxSet.id).toBe(131709); // Vorsteuer, nicht steuerfrei
  });

  it("nimmt steuerfrei, wenn alle Positionen 0 % haben", async () => {
    const { client, calls } = captureClient();
    await voucherTools.create_voucher.handler(client, {
      ...base,
      positions: [{ accountingTypeId: 7, taxRate: 0, sumGross: 3 }, { accountingTypeId: 8, taxRate: 0, sumGross: 2 }],
    });
    expect(calls[0].body.voucher.taxSet.id).toBe(131711);
  });

  it("wirft bei positions plus Einzelfeldern", async () => {
    const { client, calls } = captureClient();
    await expect(
      voucherTools.create_voucher.handler(client, {
        ...base, sumGross: 10, positions: [{ accountingTypeId: 7, taxRate: 0, sumGross: 3 }],
      }),
    ).rejects.toThrow(/not both/);
    expect(calls).toHaveLength(0);
  });

  it("wirft, wenn ohne positions ein Pflichtfeld fehlt", async () => {
    const { client, calls } = captureClient();
    await expect(
      voucherTools.create_voucher.handler(client, { ...base, accountingTypeId: 5, taxRate: 20 }),
    ).rejects.toThrow(/required/);
    expect(calls).toHaveLength(0);
  });

  it("lehnt negatives Trinkgeld und leere positions im Schema ab", () => {
    const schema = voucherTools.create_voucher.inputSchema;
    expect(schema.safeParse({ ...base, accountingTypeId: 1, taxRate: 20, sumGross: 1, cateringTip: -1, cateringType: "business" }).success).toBe(false);
    expect(schema.safeParse({ ...base, positions: [] }).success).toBe(false);
  });
});

describe("list_vouchers (Datumsfilter)", () => {
  it("schickt Unix-Sekunden statt NaN", async () => {
    const { client, calls } = captureClient();
    await voucherTools.list_vouchers.handler(client, { startDate: "2026-11-25", endDate: "2026-11-25" });
    const q = calls[0].query;
    expect(Number.isInteger(q.startDate)).toBe(true);
    expect(Number.isInteger(q.endDate)).toBe(true);
    expect(q.endDate - q.startDate + 1).toBe(86400);
  });

  it("wirft bei ungültigem Datum, ohne sevdesk zu fragen", async () => {
    const { client, calls } = captureClient();
    await expect(voucherTools.list_vouchers.handler(client, { startDate: "25.11.2026" })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});
