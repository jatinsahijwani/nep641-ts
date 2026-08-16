import { describe, expect, it } from "vitest";

import { TimestampFormatError, TimestampRangeError } from "../src/errors.js";
import {
  MAX_TIMESTAMP_NANOS,
  assertSerializableTimestamp,
  nanosToRfc3339,
  nowNanos,
  rfc3339ToNanos,
  truncateSubseconds,
} from "../src/timestamp.js";

/**
 * Round-trip cases asserted by the Rust reference itself, in
 * `defuse-time/src/lib.rs:292-301`.
 */
const REFERENCE_ROUNDTRIP: ReadonlyArray<[bigint, string]> = [
  [0n, "1970-01-01T00:00:00Z"],
  [1_782_395_622_123_456_789n, "2026-06-25T13:53:42.123456789Z"],
];

/**
 * Offset normalisation cases asserted by the Rust reference in
 * `defuse-time/src/lib.rs:303-320`. Every input denotes the same instant as
 * its expected UTC rendering.
 */
const REFERENCE_OFFSETS: ReadonlyArray<[string, string]> = [
  ["1970-01-01T00:00:00+00:00", "1970-01-01T00:00:00Z"],
  ["2026-06-25T09:53:42.123456789-04:00", "2026-06-25T13:53:42.123456789Z"],
  ["2026-06-25T13:53:42.123456789+00:00", "2026-06-25T13:53:42.123456789Z"],
  ["2026-06-25T17:53:42.123456789+04:00", "2026-06-25T13:53:42.123456789Z"],
];

describe("rfc3339ToNanos / nanosToRfc3339", () => {
  it.each(REFERENCE_ROUNDTRIP)(
    "round-trips %s <-> %s as the reference does",
    (nanos, text) => {
      expect(nanosToRfc3339(nanos)).toBe(text);
      expect(rfc3339ToNanos(text)).toBe(nanos);
    },
  );

  it.each(REFERENCE_OFFSETS)("normalises %s to %s", (input, expected) => {
    expect(nanosToRfc3339(rfc3339ToNanos(input))).toBe(expected);
  });

  it("parses the timestamp used by the reference hash doctest", () => {
    // nep641/src/message.rs:207
    expect(rfc3339ToNanos("2026-08-05T07:28:00.123456789Z")).toBe(
      1_785_914_880_123_456_789n,
    );
  });

  it("accepts lowercase t and z separators", () => {
    // RFC-3339 section 5.6 permits either case.
    expect(rfc3339ToNanos("1970-01-01t00:00:00z")).toBe(0n);
  });
});

describe("subsecond formatting", () => {
  /**
   * The rule is: omit the fraction entirely when the nanosecond component is
   * zero, otherwise pad to nine digits and strip trailing zeros, keeping at
   * least one. See `docs/SPEC-NOTES.md#rfc-3339-subsecond-formatting`.
   *
   * The reference's own tests only cover the 0-digit and 9-digit cases, which
   * are exactly the pair that leaves the trailing-zero rule ambiguous, so
   * these are read from the formatter implementation.
   */
  it.each([
    [0n, "1970-01-01T00:00:00Z"],
    [100_000_000n, "1970-01-01T00:00:00.1Z"],
    [120_000_000n, "1970-01-01T00:00:00.12Z"],
    [123_000_000n, "1970-01-01T00:00:00.123Z"],
    [1n, "1970-01-01T00:00:00.000000001Z"],
    [999_999_999n, "1970-01-01T00:00:00.999999999Z"],
  ])("renders %s nanoseconds as %s", (nanos, expected) => {
    expect(nanosToRfc3339(nanos)).toBe(expected);
    expect(rfc3339ToNanos(expected)).toBe(nanos);
  });

  it("never emits a bare decimal point or a trailing zero", () => {
    for (let nanos = 0n; nanos < 1_000_000_000n; nanos += 7_654_321n) {
      const rendered = nanosToRfc3339(nanos);
      // Either there is no fraction at all, or it has 1-9 digits and does not
      // end in a zero.
      expect(rendered).toMatch(/T\d{2}:\d{2}:\d{2}(\.\d{0,8}[1-9])?Z$/);
      expect(rfc3339ToNanos(rendered)).toBe(nanos);
    }
  });
});

describe("calendar handling", () => {
  it.each([
    ["2000-02-29T00:00:00Z", 951_782_400_000_000_000n], // 400-year leap rule
    ["2024-02-29T00:00:00Z", 1_709_164_800_000_000_000n], // ordinary leap year
    ["2026-12-31T23:59:59Z", 1_798_761_599_000_000_000n],
    ["2038-01-19T03:14:08Z", 2_147_483_648_000_000_000n], // past 2^31 seconds
  ])("converts %s exactly", (text, nanos) => {
    expect(rfc3339ToNanos(text)).toBe(nanos);
    expect(nanosToRfc3339(nanos)).toBe(text);
  });

  it("round-trips every day of a leap year", () => {
    // Guards the civil-calendar conversion against off-by-one drift, which a
    // handful of spot dates would not catch.
    const start = rfc3339ToNanos("2024-01-01T00:00:00Z");
    const day = 86_400n * 1_000_000_000n;
    for (let i = 0n; i < 366n; i += 1n) {
      const nanos = start + i * day;
      expect(rfc3339ToNanos(nanosToRfc3339(nanos))).toBe(nanos);
    }
    expect(nanosToRfc3339(start + 365n * day)).toBe("2024-12-31T00:00:00Z");
  });

  it("handles pre-epoch instants, which Timestamp itself supports", () => {
    // `defuse-time` round-trips negative nanosecond values, lib.rs:244-254.
    // The u64 restriction belongs to the Borsh encoding, not to parsing.
    expect(rfc3339ToNanos("1969-12-31T23:59:59Z")).toBe(-1_000_000_000n);
    expect(nanosToRfc3339(-1_000_000_000n)).toBe("1969-12-31T23:59:59Z");
    expect(nanosToRfc3339(-1n)).toBe("1969-12-31T23:59:59.999999999Z");
  });
});

describe("rejected input", () => {
  it.each([
    ["2026-08-05T07:28:00", "missing offset"],
    ["2026-08-05T07:28Z", "missing seconds"],
    ["not a timestamp", "not a date at all"],
    ["2026-13-05T07:28:00Z", "month 13"],
    ["2026-02-30T07:28:00Z", "February 30th"],
    ["2023-02-29T07:28:00Z", "February 29th in a common year"],
    ["2026-08-05T24:00:00Z", "hour 24"],
    ["2026-08-05T07:60:00Z", "minute 60"],
    ["2026-08-05T07:28:60Z", "leap second"],
    ["2026-08-05T07:28:00.1234567891Z", "finer than nanosecond precision"],
    ["2026-08-05T07:28:00+24:00", "offset out of range"],
  ])("rejects %s (%s)", (input) => {
    expect(() => rfc3339ToNanos(input)).toThrow(TimestampFormatError);
  });

  it("accepts a space separator, which the grammar permits", () => {
    expect(rfc3339ToNanos("1970-01-01 00:00:00Z")).toBe(0n);
  });
});

describe("truncateSubseconds", () => {
  it("zeroes the subsecond component", () => {
    // nep641/src/message.rs:280 truncates before building the NEP-413 recipient.
    const nanos = rfc3339ToNanos("2026-08-05T07:28:00.123456789Z");
    expect(nanosToRfc3339(truncateSubseconds(nanos))).toBe(
      "2026-08-05T07:28:00Z",
    );
  });

  it("is a no-op on a whole second", () => {
    const nanos = rfc3339ToNanos("2026-08-05T07:28:00Z");
    expect(truncateSubseconds(nanos)).toBe(nanos);
  });

  it("rounds towards the past for pre-epoch instants", () => {
    // Floor semantics, matching `replace_nanosecond(0)` rather than truncation
    // towards zero: the resulting instant is never later than the original.
    expect(nanosToRfc3339(truncateSubseconds(-1n))).toBe(
      "1969-12-31T23:59:59Z",
    );
  });
});

describe("assertSerializableTimestamp", () => {
  it("accepts the representable range", () => {
    expect(() => assertSerializableTimestamp(0n)).not.toThrow();
    expect(() => assertSerializableTimestamp(MAX_TIMESTAMP_NANOS)).not.toThrow();
  });

  it("rejects pre-epoch instants rather than wrapping them", () => {
    // A wrapped value would produce a plausible hash that no contract accepts,
    // failing at the wallet instead of at the call site.
    expect(() => assertSerializableTimestamp(-1n)).toThrow(TimestampRangeError);
  });

  it("rejects values beyond u64", () => {
    expect(() => assertSerializableTimestamp(MAX_TIMESTAMP_NANOS + 1n)).toThrow(
      TimestampRangeError,
    );
  });
});

describe("nowNanos", () => {
  it("returns a plausible current instant in nanoseconds", () => {
    const now = nowNanos();
    const millis = BigInt(Date.now());
    expect(now / 1_000_000n).toBeGreaterThanOrEqual(millis - 5_000n);
    expect(now / 1_000_000n).toBeLessThanOrEqual(millis + 5_000n);
  });
});
