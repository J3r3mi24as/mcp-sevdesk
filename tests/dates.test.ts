import { describe, it, expect } from "vitest";
import { toUnixSeconds, dateRangeToUnix } from "../src/tools/dates.js";

describe("toUnixSeconds", () => {
  it("rechnet ein Datum in lokale Mitternacht Wien um (Winterzeit, UTC+1)", () => {
    // 2026-11-25T00:00:00+01:00
    expect(toUnixSeconds("2026-11-25", "start")).toBe(Date.UTC(2026, 10, 24, 23) / 1000);
  });

  it("nimmt das Enddatum inklusive (letzte Sekunde des Tages)", () => {
    // 2026-11-25T23:59:59+01:00
    expect(toUnixSeconds("2026-11-25", "end")).toBe(Date.UTC(2026, 10, 25, 22, 59, 59) / 1000);
  });

  it("berücksichtigt Sommerzeit (UTC+2)", () => {
    expect(toUnixSeconds("2026-07-01", "start")).toBe(Date.UTC(2026, 5, 30, 22) / 1000);
  });

  it("rechnet den Tag der Zeitumstellung richtig (23 Stunden)", () => {
    const start = toUnixSeconds("2026-03-29", "start");
    const end = toUnixSeconds("2026-03-29", "end");
    expect(end - start + 1).toBe(23 * 3600);
  });

  it("reicht Unix-Sekunden unverändert durch", () => {
    expect(toUnixSeconds("1764025200", "start")).toBe(1764025200);
    expect(toUnixSeconds("1764025200", "end")).toBe(1764025200);
  });

  it("wirft bei unbekanntem Format statt NaN", () => {
    expect(() => toUnixSeconds("25.11.2026", "start")).toThrow(/YYYY-MM-DD/);
    expect(() => toUnixSeconds("2026-11-25T10:00:00Z", "start")).toThrow();
    expect(() => toUnixSeconds("", "start")).toThrow();
  });

  it("wirft bei einem Tag, den es nicht gibt", () => {
    expect(() => toUnixSeconds("2026-02-30", "start")).toThrow(/calendar day/);
  });
});

describe("dateRangeToUnix", () => {
  it("lässt fehlende Grenzen weg", () => {
    expect(dateRangeToUnix()).toEqual({ startDate: undefined, endDate: undefined });
  });

  it("deckt einen einzelnen Tag ganz ab", () => {
    const r = dateRangeToUnix("2026-11-25", "2026-11-25");
    expect(r.endDate! - r.startDate! + 1).toBe(24 * 3600);
  });

  it("wirft, wenn der Start nach dem Ende liegt", () => {
    expect(() => dateRangeToUnix("2026-11-26", "2026-11-25")).toThrow(/after/);
  });
});
