/**
 * Error hierarchy for this package.
 *
 * Every error thrown by nep641 extends {@link Nep641Error}, so a caller can
 * distinguish "this library rejected the input" from an unrelated failure with
 * a single `instanceof` check.
 */

/** Base class for every error thrown by this package. */
export class Nep641Error extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/**
 * A timestamp string is not a well-formed RFC-3339 instant.
 *
 * The accepted grammar is the one the Rust reference parses, which is RFC-3339
 * with a mandatory offset and at most nanosecond precision.
 */
export class TimestampFormatError extends Nep641Error {}

/**
 * A timestamp cannot be represented in the canonical Borsh encoding.
 *
 * The encoding is a `u64` of nanoseconds, so instants before the UNIX epoch or
 * beyond roughly the year 2554 have no representation and cannot be hashed.
 * See `docs/SPEC-NOTES.md` for why this bound exists.
 */
export class TimestampRangeError extends Nep641Error {}

/**
 * A `"<curve>:<base58>"` public key or signature could not be decoded.
 *
 * Named after the reference's own error (`crypto/src/fmt.rs:33`), which covers
 * the same three failures: an unrecognised curve prefix, invalid base58, and a
 * decoded length that does not match the curve.
 *
 * The parser used inside an `AccessKeyAuthorization` is the strict one — the
 * curve prefix is required and matched case-sensitively. See
 * {@link ../keys.ts} for why the reference has two parsers with different
 * rules for the same string shape.
 */
export class ParseCurveError extends Nep641Error {}
