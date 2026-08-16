/**
 * Conversion between UNIX nanoseconds and RFC-3339.
 *
 * NEP-641 timestamps have three distinct representations and conflating any
 * two of them produces a signature no contract will accept:
 *
 * | Context                    | Representation                     |
 * | -------------------------- | ---------------------------------- |
 * | Borsh, i.e. the canonical hash | `u64` little-endian nanoseconds |
 * | JSON wire                  | RFC-3339, full nanosecond precision |
 * | NEP-413 `recipient`        | RFC-3339 truncated to whole seconds |
 *
 * This package stores timestamps as a `bigint` of nanoseconds, the only one of
 * the three that loses nothing, and requires an explicit conversion at each
 * boundary. See `docs/SPEC-NOTES.md#timestamp-has-three-representations`.
 *
 * Dates are converted with the civil-calendar algorithms below rather than
 * with `Date`, which is millisecond-precision and mishandles years before 100.
 */

import { TimestampFormatError, TimestampRangeError } from "./errors.js";

/** Nanoseconds in one second. */
export const NANOS_PER_SECOND = 1_000_000_000n;

/** Seconds in one day. Leap seconds are not representable, see `parseRfc3339`. */
const SECONDS_PER_DAY = 86_400n;

/**
 * Largest nanosecond value the canonical Borsh encoding can carry.
 *
 * The Rust reference serializes the timestamp through `u64::try_from(i128)`:
 * `defuse-time/src/borsh.rs:93-96` selects `TimestampNanoSeconds<u64>`, applied
 * at `defuse-time/src/borsh.rs:24-28`. Anything outside `0 ..= u64::MAX` fails
 * to serialize there, so it must fail here too.
 */
export const MAX_TIMESTAMP_NANOS = 18_446_744_073_709_551_615n;

/** Smallest nanosecond value the canonical Borsh encoding can carry. */
export const MIN_TIMESTAMP_NANOS = 0n;

/**
 * RFC-3339 with a mandatory offset, as the Rust reference parses it.
 *
 * Groups: year, month, day, hour, minute, second, fraction, offset.
 * `T`/`Z` are accepted in either case, matching RFC-3339 section 5.6.
 */
const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$/;

/** Floor division, as opposed to the truncation `/` gives for negative values. */
function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}

/** Whether `year` is a leap year in the proleptic Gregorian calendar. */
function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/** Number of days in `month` (1-12) of `year`. */
function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/**
 * Days since 1970-01-01 for a proleptic Gregorian date.
 *
 * Howard Hinnant's `days_from_civil`, which is exact for the whole range of
 * `bigint` and avoids `Date`'s two-digit-year remapping.
 */
function daysFromCivil(year: number, month: number, day: number): bigint {
  const y = BigInt(month <= 2 ? year - 1 : year);
  const m = BigInt(month);
  const d = BigInt(day);

  const era = floorDiv(y, 400n);
  const yearOfEra = y - era * 400n; // [0, 399]
  const dayOfYear = (153n * (m + (m > 2n ? -3n : 9n)) + 2n) / 5n + d - 1n; // [0, 365]
  const dayOfEra =
    yearOfEra * 365n + yearOfEra / 4n - yearOfEra / 100n + dayOfYear; // [0, 146096]

  return era * 146_097n + dayOfEra - 719_468n;
}

/** Inverse of {@link daysFromCivil}: Hinnant's `civil_from_days`. */
function civilFromDays(days: bigint): {
  year: bigint;
  month: bigint;
  day: bigint;
} {
  const z = days + 719_468n;
  const era = floorDiv(z, 146_097n);
  const dayOfEra = z - era * 146_097n; // [0, 146096]
  const yearOfEra =
    (dayOfEra -
      dayOfEra / 1460n +
      dayOfEra / 36_524n -
      dayOfEra / 146_096n) /
    365n; // [0, 399]
  const year = yearOfEra + era * 400n;
  const dayOfYear =
    dayOfEra - (365n * yearOfEra + yearOfEra / 4n - yearOfEra / 100n); // [0, 365]
  const mp = (5n * dayOfYear + 2n) / 153n; // [0, 11]
  const day = dayOfYear - (153n * mp + 2n) / 5n + 1n; // [1, 31]
  const month = mp + (mp < 10n ? 3n : -9n); // [1, 12]

  return { year: month <= 2n ? year + 1n : year, month, day };
}

function pad(value: bigint, width: number): string {
  return value.toString().padStart(width, "0");
}

/**
 * Parse an RFC-3339 instant into UNIX nanoseconds.
 *
 * Offsets are accepted and normalised to UTC, matching the Rust reference,
 * whose own tests assert that `2026-06-25T09:53:42.123456789-04:00` and
 * `2026-06-25T13:53:42.123456789Z` denote the same instant
 * (`defuse-time/src/lib.rs:303-320`).
 *
 * The result is deliberately *not* range-checked: `Timestamp` in Rust is an
 * `i128` and holds pre-epoch instants perfectly well
 * (`defuse-time/src/lib.rs:244-254`). The `u64` bound belongs to the Borsh
 * encoding and is enforced there, by {@link assertSerializableTimestamp}.
 *
 * @throws {TimestampFormatError} if the string is not a well-formed RFC-3339
 * instant with an offset and at most nanosecond precision.
 */
export function rfc3339ToNanos(value: string): bigint {
  const match = RFC3339.exec(value);
  if (!match) {
    throw new TimestampFormatError(
      `not an RFC-3339 instant: ${JSON.stringify(value)}`,
    );
  }

  const [, yearStr, monthStr, dayStr, hourStr, minuteStr, secondStr] = match;
  const fraction = match[7];
  const offset = match[8] as string;

  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const hour = Number(hourStr);
  const minute = Number(minuteStr);
  const second = Number(secondStr);

  if (month < 1 || month > 12) {
    throw new TimestampFormatError(`month out of range: ${month}`);
  }
  if (day < 1 || day > daysInMonth(year, month)) {
    throw new TimestampFormatError(
      `day out of range for ${yearStr}-${monthStr}: ${day}`,
    );
  }
  if (hour > 23 || minute > 59) {
    throw new TimestampFormatError(`time out of range: ${value}`);
  }
  // A leap second has no distinct nanosecond value, so it cannot round-trip.
  // RFC-3339 permits `:60`; this representation does not.
  if (second > 59) {
    throw new TimestampFormatError(
      `leap seconds are not representable: ${value}`,
    );
  }

  // More than nine digits would have to be truncated, silently changing the
  // instant that gets hashed. Reject instead.
  if (fraction !== undefined && fraction.length > 9) {
    throw new TimestampFormatError(
      `precision finer than nanoseconds: ${JSON.stringify(value)}`,
    );
  }
  const nanosOfSecond =
    fraction === undefined ? 0n : BigInt(fraction.padEnd(9, "0"));

  let offsetSeconds = 0n;
  if (offset !== "Z" && offset !== "z") {
    const sign = offset.startsWith("-") ? -1n : 1n;
    const offsetHours = BigInt(offset.slice(1, 3));
    const offsetMinutes = BigInt(offset.slice(4, 6));
    if (offsetHours > 23n || offsetMinutes > 59n) {
      throw new TimestampFormatError(`offset out of range: ${offset}`);
    }
    offsetSeconds = sign * (offsetHours * 3600n + offsetMinutes * 60n);
  }

  const seconds =
    daysFromCivil(year, month, day) * SECONDS_PER_DAY +
    BigInt(hour) * 3600n +
    BigInt(minute) * 60n +
    BigInt(second) -
    offsetSeconds;

  return seconds * NANOS_PER_SECOND + nanosOfSecond;
}

/**
 * Format UNIX nanoseconds as an RFC-3339 instant in UTC.
 *
 * The subsecond rule is the one the Rust reference's formatter implements, and
 * it is not the obvious one:
 *
 * - a zero nanosecond component emits **no fractional part at all** — not
 *   `.0`, not `.000000000` (`time-0.3.54/src/formatting/formattable.rs:868-875`);
 * - otherwise the nanoseconds are padded to nine digits and trailing zeros are
 *   stripped, keeping at least one (`time-0.3.54/src/num_fmt.rs:387-440`).
 *
 * So `100000000` renders as `.1`, and a whole second renders bare.
 */
export function nanosToRfc3339(nanos: bigint): string {
  const totalSeconds = floorDiv(nanos, NANOS_PER_SECOND);
  const nanosOfSecond = nanos - totalSeconds * NANOS_PER_SECOND; // [0, 1e9)

  const days = floorDiv(totalSeconds, SECONDS_PER_DAY);
  const secondsOfDay = totalSeconds - days * SECONDS_PER_DAY; // [0, 86400)

  const { year, month, day } = civilFromDays(days);

  const date = `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
  const time =
    `${pad(secondsOfDay / 3600n, 2)}` +
    `:${pad((secondsOfDay / 60n) % 60n, 2)}` +
    `:${pad(secondsOfDay % 60n, 2)}`;

  const fraction =
    nanosOfSecond === 0n
      ? ""
      : `.${pad(nanosOfSecond, 9).replace(/0+$/, "")}`;

  return `${date}T${time}${fraction}Z`;
}

/**
 * Drop the subsecond component, as the NEP-413 `recipient` string requires.
 *
 * The Rust reference calls `Timestamp::truncate_subsecs()` while building the
 * recipient (`nep641/src/message.rs:280`), which replaces the nanosecond field
 * with zero (`defuse-time/src/lib.rs:130-135`).
 *
 * Truncation is cosmetic, to keep wallet UIs readable. The full-precision value
 * stays bound to the signature through the NEP-413 `nonce`, which is the
 * canonical hash of the untruncated message.
 */
export function truncateSubseconds(nanos: bigint): bigint {
  return floorDiv(nanos, NANOS_PER_SECOND) * NANOS_PER_SECOND;
}

/**
 * Assert that a timestamp can be carried by the canonical Borsh encoding.
 *
 * @throws {TimestampRangeError} if `nanos` is negative or exceeds `u64::MAX`.
 */
export function assertSerializableTimestamp(nanos: bigint): void {
  if (nanos < MIN_TIMESTAMP_NANOS) {
    throw new TimestampRangeError(
      `timestamp precedes the UNIX epoch and has no canonical encoding: ` +
        `${nanos}ns (${nanosToRfc3339(nanos)}). The Borsh representation is a ` +
        `u64 of nanoseconds, so negative instants cannot be hashed.`,
    );
  }
  if (nanos > MAX_TIMESTAMP_NANOS) {
    throw new TimestampRangeError(
      `timestamp exceeds the u64 nanosecond range: ${nanos}ns ` +
        `(maximum ${MAX_TIMESTAMP_NANOS}ns).`,
    );
  }
}

/**
 * Current time in UNIX nanoseconds.
 *
 * `Date.now()` is millisecond-precision, so the low six digits are zero. That
 * is fine: the timestamp records when a message was signed, and NEP-641
 * recommends backdating it by about 60 seconds anyway to absorb clock skew and
 * block-time lag (`nep-0641.md:255`).
 */
export function nowNanos(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}
