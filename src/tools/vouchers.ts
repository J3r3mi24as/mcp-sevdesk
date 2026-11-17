import { z } from "zod";
import type { SevdeskClient } from "../client.js";
import { fetchFromDrive, fetchFromUrl, normalizeFilename, type FetchedFile } from "./fileSource.js";
import { consumeUpload, createUploadSlot } from "../uploadInbox.js";

// Umsatzsteuerregelung (TaxSet) of this client for Ausgabebelege. The sevdesk UI
// saves taxType "custom" + taxSet; a voucher with plain taxType "default" gets no
// regime and the UI falls back to its first option. IDs are client-specific, read
// from vouchers corrected by hand in the UI on 2026-10-19; override via env.
const TAX_SET_VORSTEUER = Number(process.env.SEVDESK_TAXSET_VORSTEUER ?? 131709); // Vorsteuer, USt ausgewiesen (20 %/10 %)
const TAX_SET_REVERSE_CHARGE = Number(process.env.SEVDESK_TAXSET_REVERSE_CHARGE ?? 131713); // EU-Leistung / Reverse Charge, 0 %
const TAX_SET_STEUERFREI = Number(process.env.SEVDESK_TAXSET_STEUERFREI ?? 131711); // ohne USt (z. B. Bankspesen)

// Sends the file as multipart/form-data (field "file"), as the API spec defines
// for /Voucher/Factory/uploadTempFile. The client's default JSON Content-Type
// must be unset so fetch can write the multipart boundary.
async function uploadTempFile(client: SevdeskClient, file: FetchedFile) {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(file.buffer)], { type: file.mimeType }), file.filename);
  const { data, error } = await client.POST("/Voucher/Factory/uploadTempFile", {
    body: form as any,
    headers: { "Content-Type": null } as any,
  });
  if (error) throw new Error(JSON.stringify(error));
  return data as { objects?: { filename?: string; mimeType?: string; pages?: number } } | undefined;
}

// ---------------------------------------------------------------------------
// Attaching a file to an existing draft voucher
// ---------------------------------------------------------------------------

type Ref = { id: string | number; objectName: string } | null | undefined;

// Writable fields of Model_Voucher. Read-only ones (create, update, sevClient,
// createUser, sums, paidAmount, enshrined, document) are not sent back.
const WRITABLE_VOUCHER_FIELDS = [
  "voucherDate",
  "supplier",
  "supplierName",
  "description",
  "payDate",
  "status",
  "taxRule",
  "taxType",
  "creditDebit",
  "costCentre",
  "voucherType",
  "currency",
  "propertyForeignCurrencyDeadline",
  "propertyExchangeRate",
  "recurringInterval",
  "recurringStartDate",
  "recurringNextVoucher",
  "recurringLastVoucher",
  "recurringEndDate",
  "taxSet",
  "paymentDeadline",
  "deliveryDate",
  "deliveryDateUntil",
] as const;

// Fields that must be identical before and after attaching.
const COMPARED_VOUCHER_FIELDS = ["status", "voucherDate", "supplierName", "description", "sumNet", "sumTax", "sumGross", "creditDebit", "taxType", "currency"] as const;

function refOnly(v: unknown): unknown {
  if (v && typeof v === "object" && "id" in v && "objectName" in v) {
    const r = v as { id: string | number; objectName: string };
    return { id: r.id, objectName: r.objectName };
  }
  return v;
}

function refId(v: Ref): string | null {
  return v ? String(v.id) : null;
}

interface VoucherSnapshot {
  voucher: Record<string, any>;
  positions: string;
}

function positionFingerprint(positions: Array<Record<string, any>>): string {
  return JSON.stringify(
    positions
      .map((p) => ({
        id: String(p.id),
        accountingType: refId(p.accountingType),
        taxRate: String(p.taxRate),
        net: String(p.net),
        isAsset: String(p.isAsset),
        sumNet: String(p.sumNet),
        sumTax: String(p.sumTax),
        sumGross: String(p.sumGross),
        comment: p.comment ?? null,
      }))
      .sort((a, b) => a.id.localeCompare(b.id))
  );
}

async function snapshotVoucher(client: SevdeskClient, voucherId: number): Promise<VoucherSnapshot> {
  const v = await client.GET("/Voucher/{voucherId}", { params: { path: { voucherId } } });
  if (v.error) throw new Error(JSON.stringify(v.error));
  const voucher = (v.data as any)?.objects?.[0];
  if (!voucher) throw new Error(`Voucher ${voucherId} not found`);
  const p = await client.GET("/VoucherPos", {
    params: { query: { "voucher[id]": voucherId, "voucher[objectName]": "Voucher" } as any },
  });
  if (p.error) throw new Error(JSON.stringify(p.error));
  return { voucher, positions: positionFingerprint(((p.data as any)?.objects ?? []) as Array<Record<string, any>>) };
}

/** Throws unless the voucher is a draft (status 50) without a document. */
async function assertAttachable(client: SevdeskClient, voucherId: number): Promise<VoucherSnapshot> {
  const snap = await snapshotVoucher(client, voucherId);
  if (String(snap.voucher.status) !== "50") {
    throw new Error(`Voucher ${voucherId} has status ${snap.voucher.status}; files are only attached to drafts (status 50)`);
  }
  if (snap.voucher.document) {
    throw new Error(`Voucher ${voucherId} already has a document (id ${refId(snap.voucher.document)}); not replacing it`);
  }
  return snap;
}

/**
 * Attaches an uploaded temp file to an existing draft via saveVoucher, then
 * verifies that positions and core fields are unchanged.
 */
async function attachToVoucher(client: SevdeskClient, voucherId: number, tempFilename: string, before: VoucherSnapshot) {
  const voucher: Record<string, unknown> = { id: voucherId, objectName: "Voucher", mapAll: true };
  for (const f of WRITABLE_VOUCHER_FIELDS) {
    if (f in before.voucher) voucher[f] = refOnly(before.voucher[f]);
  }
  // Key order matters for this endpoint: voucherPosDelete must come before filename.
  const { error } = await client.POST("/Voucher/Factory/saveVoucher", {
    body: { voucher, voucherPosSave: null, voucherPosDelete: null, filename: tempFilename } as any,
  });
  if (error) throw new Error(`saveVoucher failed: ${JSON.stringify(error)}`);

  const after = await snapshotVoucher(client, voucherId);
  const changed = COMPARED_VOUCHER_FIELDS.filter((f) => String(before.voucher[f] ?? "") !== String(after.voucher[f] ?? ""));
  if (refId(before.voucher.taxSet) !== refId(after.voucher.taxSet)) changed.push("taxSet" as any);
  if (refId(before.voucher.supplier) !== refId(after.voucher.supplier)) changed.push("supplier" as any);
  const positionsChanged = before.positions !== after.positions;
  if (changed.length > 0 || positionsChanged) {
    throw new Error(
      `File was sent to voucher ${voucherId}, but the voucher changed unexpectedly. Check it in sevdesk. ` +
        JSON.stringify({
          changedFields: changed.map((f) => ({ field: f, before: before.voucher[f], after: after.voucher[f] })),
          positionsChanged,
          positionsBefore: positionsChanged ? JSON.parse(before.positions) : undefined,
          positionsAfter: positionsChanged ? JSON.parse(after.positions) : undefined,
        })
    );
  }
  if (!after.voucher.document) {
    throw new Error(`saveVoucher succeeded but voucher ${voucherId} still has no document`);
  }
  return { voucherId, documentId: refId(after.voucher.document), positionsUnchanged: true };
}

function taxSetFor(taxType: "default" | "eu" | "noteu" | "ss", taxRate: number): number {
  if (taxType === "eu" || taxType === "noteu") return TAX_SET_REVERSE_CHARGE;
  if (taxType === "ss" || taxRate === 0) return TAX_SET_STEUERFREI;
  return TAX_SET_VORSTEUER;
}

export const voucherTools = {
  list_vouchers: {
    description: "List all vouchers (receipts/expenses) from sevdesk",
    inputSchema: z.object({
      status: z.enum(["50", "100", "1000"]).optional().describe("Voucher status: 50=Draft, 100=Unpaid, 1000=Paid"),
      creditDebit: z.enum(["C", "D"]).optional().describe("C = Ausgabe/expense, D = Einnahme/income (sevdesk names it backwards; verified against real vouchers)"),
      descriptionLike: z.string().optional().describe("Filter by description (partial match)"),
      startDate: z.string().optional().describe("Filter by start date (Unix timestamp)"),
      endDate: z.string().optional().describe("Filter by end date (Unix timestamp)"),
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
      const { data, error } = await client.GET("/Voucher", {
        params: {
          query: {
            status: params.status ? Number(params.status) : undefined,
            creditDebit: params.creditDebit,
            descriptionLike: params.descriptionLike,
            startDate: params.startDate ? Number(params.startDate) : undefined,
            endDate: params.endDate ? Number(params.endDate) : undefined,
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
      "Create an expense voucher (Belegart Ausgabe, creditDebit C; incoming invoice/receipt) as a DRAFT (status 50) in sevdesk and attach an already uploaded file. Draft only: booking/payment stays a separate, gated step (book_voucher). `filename` is the sevdesk-internal temp filename returned by Voucher/Factory/uploadTempFile, not a local path.",
    inputSchema: z.object({
      supplierName: z.string().describe("Name of the issuer as printed on the document"),
      supplierContactId: z.number().optional().describe("sevdesk contact id if the supplier already exists"),
      voucherDate: z.string().describe("Document date, YYYY-MM-DD"),
      description: z.string().describe("Invoice number and short subject, e.g. 'RE-2026-0412 Hosting September'"),
      taxType: z
        .enum(["default", "eu", "noteu", "ss"])
        .describe("default=Umsatzsteuer ausgewiesen (inkl. AT-Inland), eu=innergemeinschaftlich, noteu=Drittland/Reverse Charge, ss=nicht steuerbar §19"),
      accountingTypeId: z.number().describe("Booking account id from list_expense_accounts"),
      taxRate: z.number().describe("VAT rate in percent as printed on the document, e.g. 20, 10 or 0"),
      sumGross: z.number().describe("Gross total in the document currency"),
      currency: z.string().optional().describe("ISO code, default EUR"),
      filename: z.string().optional().describe("sevdesk temp filename of the uploaded document"),
    }),
    handler: async (client: SevdeskClient, params: {
      supplierName: string;
      supplierContactId?: number;
      voucherDate: string;
      description: string;
      taxType: "default" | "eu" | "noteu" | "ss";
      accountingTypeId: number;
      taxRate: number;
      sumGross: number;
      currency?: string;
      filename?: string;
    }) => {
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
            taxSet: { id: taxSetFor(params.taxType, params.taxRate), objectName: "TaxSet" },
          },
          voucherPosSave: [
            {
              objectName: "VoucherPos",
              mapAll: true,
              accountingType: { id: params.accountingTypeId, objectName: "AccountingType" },
              taxRate: params.taxRate,
              net: false,
              sumGross: params.sumGross,
              isAsset: false,
            },
          ],
          voucherPosDelete: null,
          filename: params.filename,
        } as any,
      });
      if (error) throw new Error(JSON.stringify(error));
      return data;
    },
  },

  upload_voucher_file: {
    description:
      "Upload a base64-encoded receipt to sevdesk. Without voucherId it only creates a temp file (returned `filename`, for create_voucher). With voucherId the file is attached to that existing draft (status 50, no document yet) and positions are verified unchanged. Prefer upload_voucher_file_from_source to avoid base64.",
    inputSchema: z.object({
      voucherId: z.number().optional().describe("Existing draft voucher to attach the file to"),
      fileName: z.string().describe("Name of the file"),
      base64Content: z.string().describe("Base64 encoded file content"),
      creditDebit: z.enum(["C", "D"]).optional().describe("Passed through to uploadTempFile. Default: D"),
    }),
    handler: async (client: SevdeskClient, params: {
      voucherId?: number;
      fileName: string;
      base64Content: string;
      creditDebit?: "C" | "D";
    }) => {
      const before = params.voucherId !== undefined ? await assertAttachable(client, params.voucherId) : undefined;
      const { data, error } = await client.POST("/Voucher/Factory/uploadTempFile", {
        body: {
          content: params.base64Content,
          filename: params.fileName,
          base64: true,
          creditDebit: params.creditDebit ?? "D",
        } as any,
      });
      if (error) throw new Error(JSON.stringify(error));
      if (!before) return data;
      const tempName = (data as any)?.objects?.filename;
      if (!tempName) throw new Error(`sevdesk returned no temp filename: ${JSON.stringify(data)}`);
      return { filename: tempName, attached: await attachToVoucher(client, params.voucherId!, tempName, before) };
    },
  },

  create_voucher_upload_link: {
    description:
      "Create a one-time upload link for a receipt that lives on the user's own computer (e.g. ~/Downloads), so it reaches this server without base64. Run the returned curl command on the user's machine with the real file path, then call upload_voucher_file_from_source with the returned uploadId. The link works once and expires (default 15 minutes).",
    inputSchema: z.object({}),
    handler: async (_client: SevdeskClient, _params: Record<string, never>) => createUploadSlot(),
  },

  upload_voucher_file_from_source: {
    description:
      "Get a receipt (PDF/image/XML e-invoice) from a URL, Google Drive, or a one-time upload link (create_voucher_upload_link) and upload it to sevdesk without passing base64 through the conversation. Give exactly one of `url`, `driveFileId`, `uploadId`. Without voucherId it returns `filename` (sevdesk temp filename for create_voucher). With voucherId the file is attached to that existing draft (status 50, no document yet) and positions are verified unchanged. Private Drive files need a service account on the server; otherwise use the URL from the Google tool get_drive_file_download_url.",
    inputSchema: z.object({
      url: z.string().optional().describe("http(s) URL of the file, e.g. a direct download link or a Drive share link"),
      driveFileId: z.string().optional().describe("Google Drive file id (or Drive share link)"),
      uploadId: z.string().optional().describe("uploadId from create_voucher_upload_link, after the curl upload"),
      voucherId: z.number().optional().describe("Existing draft voucher to attach the file to"),
      fileName: z.string().optional().describe("Override the file name; default is taken from the source"),
    }),
    handler: async (client: SevdeskClient, params: {
      url?: string;
      driveFileId?: string;
      uploadId?: string;
      voucherId?: number;
      fileName?: string;
    }) => {
      const sources = [params.url, params.driveFileId, params.uploadId].filter((v) => v !== undefined && v !== "");
      if (sources.length !== 1) {
        throw new Error("Provide exactly one of url, driveFileId or uploadId");
      }
      // Check the voucher first, so nothing is downloaded or consumed for a voucher that cannot take a file.
      const before = params.voucherId !== undefined ? await assertAttachable(client, params.voucherId) : undefined;
      const file = params.url
        ? await fetchFromUrl(params.url)
        : params.driveFileId
          ? await fetchFromDrive(params.driveFileId)
          : await consumeUpload(params.uploadId!);
      if (params.fileName) file.filename = normalizeFilename(params.fileName, file.mimeType);
      const data = await uploadTempFile(client, file);
      const tempName = data?.objects?.filename;
      if (!tempName) throw new Error(`sevdesk returned no temp filename: ${JSON.stringify(data)}`);
      return {
        filename: tempName,
        originalFilename: file.filename,
        mimeType: file.mimeType,
        sizeBytes: file.buffer.length,
        pages: data?.objects?.pages,
        source: file.source,
        attached: before ? await attachToVoucher(client, params.voucherId!, tempName, before) : undefined,
      };
    },
  },
};
