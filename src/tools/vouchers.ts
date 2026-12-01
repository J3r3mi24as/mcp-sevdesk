import { z } from "zod";
import type { SevdeskClient } from "../client.js";
import { dateRangeToUnix } from "./dates.js";

// Umsatzsteuerregelung (TaxSet) of this client for Ausgabebelege. The sevdesk UI
// saves taxType "custom" + taxSet; a voucher with plain taxType "default" gets no
// regime and the UI falls back to its first option. IDs are client-specific, read
// from vouchers corrected by hand in the UI on 2026-10-19; override via env.
const TAX_SET_VORSTEUER = Number(process.env.SEVDESK_TAXSET_VORSTEUER ?? 131709); // Vorsteuer, USt ausgewiesen (20 %/10 %)
const TAX_SET_REVERSE_CHARGE = Number(process.env.SEVDESK_TAXSET_REVERSE_CHARGE ?? 131713); // EU-Leistung / Reverse Charge, 0 %
const TAX_SET_STEUERFREI = Number(process.env.SEVDESK_TAXSET_STEUERFREI ?? 131711); // ohne USt (z. B. Bankspesen)

function taxSetFor(taxType: "default" | "eu" | "noteu" | "ss", taxRate: number): number {
  if (taxType === "eu" || taxType === "noteu") return TAX_SET_REVERSE_CHARGE;
  if (taxType === "ss" || taxRate === 0) return TAX_SET_STEUERFREI;
  return TAX_SET_VORSTEUER;
}

// Bewirtung (entertainment): read from a voucher corrected by hand in the sevdesk
// UI on 2026-12-01. The position keeps sumGross WITHOUT the tip, the tip goes into
// cateringTip, the occasion into specialAccountingField3, cateringTaxRate stays null.
// Only "business" (Geschäftlicher Anlass) is known; the value for a staff occasion
// (betrieblicher Anlass) has not been observed yet and is deliberately not guessed.
const CATERING_TYPES = { business: "catering-business" } as const;
type CateringType = keyof typeof CATERING_TYPES;

export interface VoucherPositionInput {
  accountingTypeId: number;
  taxRate: number;
  sumGross: number;
  cateringTip?: number;
  cateringType?: CateringType;
}

const positionSchema = z.object({
  accountingTypeId: z.number().describe("Booking account id from list_expense_accounts"),
  taxRate: z.number().describe("VAT rate of this position in percent, e.g. 20, 10 or 0"),
  sumGross: z.number().describe("Gross amount of this position, WITHOUT any tip"),
  cateringTip: z
    .number()
    .nonnegative()
    .describe("Bewirtung only: tip (Trinkgeld) on top of sumGross; requires cateringType")
    .optional(),
  cateringType: z
    .enum(["business"])
    .describe("Bewirtung occasion: business = Geschäftlicher Anlass")
    .optional(),
});

/** Build the voucherPosSave entries; throws on a tip without an occasion. */
export function buildVoucherPositions(positions: VoucherPositionInput[]): Array<Record<string, unknown>> {
  return positions.map((p, i) => {
    if (p.cateringTip !== undefined && p.cateringType === undefined) {
      throw new Error(`Position ${i + 1}: cateringTip requires cateringType`);
    }
    const pos: Record<string, unknown> = {
      objectName: "VoucherPos",
      mapAll: true,
      accountingType: { id: p.accountingTypeId, objectName: "AccountingType" },
      taxRate: p.taxRate,
      net: false,
      sumGross: p.sumGross,
      isAsset: false,
    };
    if (p.cateringType !== undefined) {
      pos.specialAccountingField3 = CATERING_TYPES[p.cateringType];
      pos.cateringTip = p.cateringTip ?? 0;
      pos.cateringTaxRate = null;
    }
    return pos;
  });
}

/** TaxSet is per voucher: derived from the first tax rate above 0 (else 0). */
export function voucherTaxRate(positions: Array<{ taxRate: number }>): number {
  return positions.find((p) => p.taxRate > 0)?.taxRate ?? 0;
}

export const voucherTools = {
  list_vouchers: {
    description: "List all vouchers (receipts/expenses) from sevdesk",
    inputSchema: z.object({
      status: z.enum(["50", "100", "1000"]).optional().describe("Voucher status: 50=Draft, 100=Unpaid, 1000=Paid"),
      creditDebit: z.enum(["C", "D"]).optional().describe("C = Ausgabe/expense, D = Einnahme/income (sevdesk names it backwards; verified against real vouchers)"),
      descriptionLike: z.string().optional().describe("Filter by description (partial match)"),
      startDate: z.string().describe("Filter by voucher date from (inclusive): YYYY-MM-DD or Unix seconds").optional(),
      endDate: z.string().describe("Filter by voucher date until (inclusive): YYYY-MM-DD or Unix seconds").optional(),
      limit: z.number().optional().describe("Limit the number of results"),
      offset: z.number().optional().describe("Skip a number of results"),
    }),
    handler: async (client: SevdeskClient, params: {
      status?: "50" | "100" | "1000";
      creditDebit?: "C" | "D";
      descriptionLike?: string;
      startDate?: string;
      endDate?: string;
      limit?: number;
      offset?: number;
    }) => {
      const range = dateRangeToUnix(params.startDate, params.endDate);
      const { data, error } = await client.GET("/Voucher", {
        params: {
          query: {
            status: params.status ? Number(params.status) : undefined,
            creditDebit: params.creditDebit,
            descriptionLike: params.descriptionLike,
            startDate: range.startDate,
            endDate: range.endDate,
            limit: params.limit,
            offset: params.offset,
          } as any,
        },
      });
      if (error) throw new Error(JSON.stringify(error));
      return data;
    },
  },

  get_voucher: {
    description: "Get a specific voucher by ID from sevdesk",
    inputSchema: z.object({
      voucherId: z.number().describe("The ID of the voucher to retrieve"),
    }),
    handler: async (client: SevdeskClient, params: { voucherId: number }) => {
      const { data, error } = await client.GET("/Voucher/{voucherId}", {
        params: {
          path: { voucherId: params.voucherId },
        },
      });
      if (error) throw new Error(JSON.stringify(error));
      return data;
    },
  },

  book_voucher: {
    description: "Book a voucher (mark it as paid)",
    inputSchema: z.object({
      voucherId: z.number().describe("The ID of the voucher to book"),
      amount: z.number().describe("Amount to book"),
      date: z.string().describe("Booking date (Unix timestamp)"),
      type: z.enum(["N", "CB", "CF", "O", "OF", "MF", "C"]).describe("Booking type: N=Normal, CB=Cash discount, etc."),
      checkAccountId: z.number().describe("ID of the check account"),
      checkAccountTransactionId: z.number().optional().describe("ID of an existing transaction to link"),
      createFeed: z.boolean().optional().describe("Create a feed entry"),
    }),
    handler: async (client: SevdeskClient, params: {
      voucherId: number;
      amount: number;
      date: string;
      type: "N" | "CB" | "CF" | "O" | "OF" | "MF" | "C";
      checkAccountId: number;
      checkAccountTransactionId?: number;
      createFeed?: boolean;
    }) => {
      const { data, error } = await client.PUT("/Voucher/{voucherId}/bookAmount", {
        params: {
          path: { voucherId: params.voucherId },
        },
        body: {
          amount: params.amount,
          date: params.date,
          type: params.type,
          checkAccount: {
            id: params.checkAccountId,
            objectName: "CheckAccount",
          },
          checkAccountTransaction: params.checkAccountTransactionId
            ? {
                id: params.checkAccountTransactionId,
                objectName: "CheckAccountTransaction",
              }
            : undefined,
          createFeed: params.createFeed,
        } as any,
      });
      if (error) throw new Error(JSON.stringify(error));
      return data;
    },
  },

  get_voucher_positions: {
    description: "Get all positions (line items) of a voucher",
    inputSchema: z.object({
      voucherId: z.number().describe("The ID of the voucher"),
    }),
    handler: async (client: SevdeskClient, params: { voucherId: number }) => {
      const { data, error } = await client.GET("/VoucherPos", {
        params: {
          query: {
            "voucher[id]": params.voucherId,
            "voucher[objectName]": "Voucher",
          } as any,
        },
      });
      if (error) throw new Error(JSON.stringify(error));
      return data;
    },
  },

  list_expense_accounts: {
    description:
      "List the active booking accounts (Buchungskonten, AccountingType) of this sevdesk client's chart of accounts (skrAt for RVL) as compact rows {id, name, skrAt, type}. Pick one for create_voucher (`accountingTypeId` = id) — never invent an id. The list mixes expense and revenue accounts: choose an expense account.",
    inputSchema: z.object({}),
    handler: async (client: SevdeskClient, _params: Record<string, never>) => {
      // Not /ReceiptGuidance/*: that endpoint 500s with "Chart of account
      // SKRAT is unknown!" for an Austrian client. /AccountingType is absent
      // from the generated spec, hence the cast; skrAt is the Austrian number.
      const { data, error } = await (client as any).GET("/AccountingType", {
        params: { query: { limit: 1000 } },
      });
      if (error) throw new Error(JSON.stringify(error));
      const rows = (data?.objects ?? []) as Array<Record<string, string | null>>;
      return rows
        .filter((a) => a.skrAt && a.active === "1" && a.hidden !== "1")
        .map((a) => ({ id: Number(a.id), name: a.name, skrAt: a.skrAt, type: a.type }));
    },
  },

  create_voucher: {
    description:
      "Create an expense voucher (Belegart Ausgabe, creditDebit C; incoming invoice/receipt) as a DRAFT (status 50) in sevdesk and attach an already uploaded file. Draft only: booking/payment stays a separate, gated step (book_voucher). `filename` is the sevdesk-internal temp filename returned by Voucher/Factory/uploadTempFile, not a local path. One position: accountingTypeId + taxRate + sumGross. Several positions (e.g. mixed tax rates): `positions` instead of those three. Bewirtung: sumGross WITHOUT tip, tip in cateringTip, cateringType 'business'.",
    inputSchema: z.object({
      supplierName: z.string().describe("Name of the issuer as printed on the document"),
      supplierContactId: z.number().optional().describe("sevdesk contact id if the supplier already exists"),
      voucherDate: z.string().describe("Document date, YYYY-MM-DD"),
      description: z.string().describe("Invoice number and short subject, e.g. 'RE-2026-0412 Hosting September'"),
      taxType: z
        .enum(["default", "eu", "noteu", "ss"])
        .describe("default=Umsatzsteuer ausgewiesen (inkl. AT-Inland), eu=innergemeinschaftlich, noteu=Drittland/Reverse Charge, ss=nicht steuerbar §19"),
      accountingTypeId: z
        .number()
        .describe("Single position: booking account id from list_expense_accounts (omit when using positions)")
        .optional(),
      taxRate: z
        .number()
        .describe("Single position: VAT rate in percent as printed on the document, e.g. 20, 10 or 0 (omit when using positions)")
        .optional(),
      sumGross: z
        .number()
        .describe("Single position: gross amount in the document currency, WITHOUT tip (omit when using positions)")
        .optional(),
      cateringTip: z
        .number()
        .nonnegative()
        .describe("Single position, Bewirtung only: tip (Trinkgeld) on top of sumGross; requires cateringType")
        .optional(),
      cateringType: z
        .enum(["business"])
        .describe("Single position, Bewirtung occasion: business = Geschäftlicher Anlass")
        .optional(),
      positions: z
        .array(positionSchema)
        .min(1)
        .describe("Several positions, one voucherPos each. Replaces accountingTypeId/taxRate/sumGross/cateringTip/cateringType. The TaxSet follows the first tax rate above 0.")
        .optional(),
      currency: z.string().optional().describe("ISO code, default EUR"),
      filename: z.string().optional().describe("sevdesk temp filename of the uploaded document"),
    }),
    handler: async (client: SevdeskClient, params: {
      supplierName: string;
      supplierContactId?: number;
      voucherDate: string;
      description: string;
      taxType: "default" | "eu" | "noteu" | "ss";
      accountingTypeId?: number;
      taxRate?: number;
      sumGross?: number;
      cateringTip?: number;
      cateringType?: CateringType;
      positions?: VoucherPositionInput[];
      currency?: string;
      filename?: string;
    }) => {
      const single = [params.accountingTypeId, params.taxRate, params.sumGross, params.cateringTip, params.cateringType];
      let positions: VoucherPositionInput[];
      if (params.positions) {
        if (single.some((v) => v !== undefined)) {
          throw new Error("Use either positions or accountingTypeId/taxRate/sumGross/cateringTip/cateringType, not both");
        }
        positions = params.positions;
      } else {
        if (params.accountingTypeId === undefined || params.taxRate === undefined || params.sumGross === undefined) {
          throw new Error("accountingTypeId, taxRate and sumGross are required unless positions is given");
        }
        positions = [{
          accountingTypeId: params.accountingTypeId,
          taxRate: params.taxRate,
          sumGross: params.sumGross,
          cateringTip: params.cateringTip,
          cateringType: params.cateringType,
        }];
      }
      const voucherPosSave = buildVoucherPositions(positions);

      const { data, error } = await client.POST("/Voucher/Factory/saveVoucher", {
        body: {
          voucher: {
            objectName: "Voucher",
            mapAll: true,
            voucherDate: params.voucherDate,
            supplierName: params.supplierName,
            supplier: params.supplierContactId
              ? { id: params.supplierContactId, objectName: "Contact" }
              : undefined,
            description: params.description,
            status: 50, // draft: nothing is booked or paid from here
            // sevdesk names this backwards: C = Ausgabe (expense), D = Einnahme (income).
            // Verified 2026-09-21 against real expense vouchers (1Password, sevDesk GmbH,
            // hosting invoices all carry C); a voucher created with D showed up as "Einnahme".
            creditDebit: "C",
            voucherType: "VOU",
            currency: params.currency ?? "EUR",
            // taxType "custom" + taxSet is what the sevdesk UI writes for this client
            // (taxRule stays null); params.taxType only selects the taxSet.
            taxType: "custom",
            taxSet: { id: taxSetFor(params.taxType, voucherTaxRate(positions)), objectName: "TaxSet" },
          },
          voucherPosSave,
          voucherPosDelete: null,
          filename: params.filename,
        } as any,
      });
      if (error) throw new Error(JSON.stringify(error));
      return data;
    },
  },

  upload_voucher_file: {
    description: "Upload a file (receipt image/PDF) for a voucher",
    inputSchema: z.object({
      voucherId: z.number().describe("The ID of the voucher"),
      fileName: z.string().describe("Name of the file"),
      base64Content: z.string().describe("Base64 encoded file content"),
      creditDebit: z.enum(["C", "D"]).optional().describe("C=Credit, D=Debit. Default: D"),
    }),
    handler: async (client: SevdeskClient, params: {
      voucherId: number;
      fileName: string;
      base64Content: string;
      creditDebit?: "C" | "D";
    }) => {
      const { data, error } = await client.POST("/Voucher/Factory/uploadTempFile", {
        body: {
          content: params.base64Content,
          filename: params.fileName,
          base64: true,
          creditDebit: params.creditDebit ?? "D",
        } as any,
      });
      if (error) throw new Error(JSON.stringify(error));
      return data;
    },
  },
};
