import { describe, expect, test } from "bun:test";
import {
  computePercentBps,
  formatBpsPercent,
  formatCentsToUsd,
  formatMicroPer1M,
  formatMicroUsd,
  formatSatangToThb,
  formatTokenCompact,
  formatTokenCount,
  parseThbToSatang,
  parseUsdToCents,
  parseUsdToMicro,
  thbSatangToMicroUsd,
  usdCentsToMicroUsd,
} from "./money";

describe("money helpers (zero IEEE-754 float drift)", () => {
  test("formatMicroUsd handles zero, micro precision, grouping, and overdraft", () => {
    expect(formatMicroUsd(0n)).toBe("$0.000000");
    expect(formatMicroUsd("0", { trimTrailingZeros: true })).toBe("$0.00");
    expect(formatMicroUsd(1n)).toBe("$0.000001");
    expect(formatMicroUsd(1_234_567n)).toBe("$1.234567");
    expect(formatMicroUsd("1234567890123456")).toBe("$1,234,567,890.123456");
    expect(formatMicroUsd(-500n)).toBe("-$0.000500");
    expect(formatMicroUsd("-10500000", { trimTrailingZeros: true })).toBe("-$10.50");
    expect(formatMicroUsd(250_000n, { showPlusSign: true, trimTrailingZeros: true })).toBe(
      "+$0.25",
    );
    expect(
      formatMicroUsd(9_007_199_254_740_993_123_456n, { groupThousands: true }),
    ).toBe("$9,007,199,254,740,993.123456");
  });

  test("parseUsdToMicro avoids classic binary float errors", () => {
    // 0.1 + 0.2 = 0.30000000000000004 in IEEE-754; exact here.
    expect(parseUsdToMicro("0.1") + parseUsdToMicro("0.2")).toBe(300_000n);
    expect(parseUsdToMicro("19.99")).toBe(19_990_000n);
    expect(parseUsdToMicro("$1,250.000001")).toBe(1_250_000_001n);
    expect(parseUsdToMicro("0")).toBe(0n);
    expect(parseUsdToMicro("42")).toBe(42_000_000n);
    expect(parseUsdToMicro("-0.25", { allowNegative: true })).toBe(-250_000n);
    expect(parseUsdToMicro("-0", { allowNegative: true })).toBe(0n);
    expect(parseUsdToMicro("99999999999999.999999")).toBe(99_999_999_999_999_999_999n);
  });

  test("parseUsdToMicro rejects invalid or overly precise inputs", () => {
    expect(() => parseUsdToMicro("")).toThrow(RangeError);
    expect(() => parseUsdToMicro("-1.00")).toThrow(RangeError);
    expect(() => parseUsdToMicro("1.1234567")).toThrow(RangeError);
    expect(() => parseUsdToMicro("12.34.56")).toThrow(RangeError);
    expect(() => parseUsdToMicro("abc")).toThrow(RangeError);
  });

  test("USD cents and THB satang round-trips are exact integers", () => {
    expect(parseUsdToCents("10")).toBe(1_000n);
    expect(parseUsdToCents("$25.50")).toBe(2_550n);
    expect(parseUsdToCents("0.01")).toBe(1n);
    expect(() => parseUsdToCents("1.234")).toThrow(RangeError);
    expect(formatCentsToUsd(2_550n)).toBe("$25.50");
    expect(formatCentsToUsd(-105n)).toBe("-$1.05");
    expect(usdCentsToMicroUsd(2_550n)).toBe(25_500_000n);

    expect(parseThbToSatang("350")).toBe(35_000n);
    expect(parseThbToSatang("฿1,234.56")).toBe(123_456n);
    expect(formatSatangToThb(123_456n)).toBe("฿1,234.56");
    expect(formatSatangToThb(0n)).toBe("฿0.00");
    expect(thbSatangToMicroUsd(35_000n, 28_500n)).toBe(9_975_000n);
    // Floor division check: (1 * 28500) / 100 = 285; (33 * 10) / 100 = 3 (floor)
    expect(thbSatangToMicroUsd(33n, 10n)).toBe(3n);
  });

  test("basis point, rate, and token formatters use integer math", () => {
    expect(formatBpsPercent(9_950)).toBe("99.50%");
    expect(formatBpsPercent(10_000)).toBe("100.00%");
    expect(formatBpsPercent(0)).toBe("0.00%");
    expect(formatBpsPercent(12_000)).toBe("100.00%");
    expect(computePercentBps(1n, 3n)).toBe(3_333);
    expect(computePercentBps(0n, 100n)).toBe(0);
    expect(computePercentBps(100n, 0n)).toBe(0);
    expect(computePercentBps(200n, 100n)).toBe(10_000);
    expect(formatTokenCount("12345678")).toBe("12,345,678");
    expect(formatTokenCompact(950n)).toBe("950");
    expect(formatTokenCompact(12_500n)).toBe("12.5k");
    expect(formatTokenCompact(2_450_000n)).toBe("2.45M");
    expect(formatTokenCompact(1_050_000_000n)).toBe("1.05B");
    expect(formatMicroPer1M(2_500_000n)).toBe("$2.50/1M");
    expect(formatMicroPer1M(75_000n)).toBe("$0.075/1M");
  });
});
