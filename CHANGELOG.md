# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Stage 1 of the [roadmap](./docs/ROADMAP.md): the signable envelope and the
canonical hash. Not yet published to npm.

### Added

- `OffchainMessage`, the NEP-641 signable envelope, with `isTopLevel`, `depth`
  and `topLevelId`.
- `offchainMessageHash` and `DOMAIN_SEPARATOR`, computing
  `SHA3-256(b"NEAR_NEP641_OFFCHAIN_MESSAGE/V1" || borsh(msg))`.
- `serializeOffchainMessage`, exposing the hash preimage for debugging a
  mismatch against another implementation.
- `rfc3339ToNanos`, `nanosToRfc3339`, `truncateSubseconds` and `nowNanos` for
  moving between the nanosecond and RFC-3339 representations of a timestamp.
- Typed errors: `Nep641Error` and its subclasses `TimestampFormatError`,
  `TimestampRangeError` and `MessageEncodingError`.
- `JsonPayload`, the recommended payload structure.
- A [test vector generator](./tools/vectors) that links the Rust reference
  implementation directly, and 21 generated vectors covering path length,
  subsecond rendering, multi-byte payloads and account ID extremes.
- [README](./README.md), [architecture notes](./docs/ARCHITECTURE.md),
  [roadmap](./docs/ROADMAP.md) and [spec notes](./docs/SPEC-NOTES.md).

### Notes

- Timestamps are `bigint` nanoseconds. A `number` cannot hold one exactly, and
  passing one would silently encode a different instant, so it is rejected.
- Instants before the UNIX epoch have no canonical encoding, because the Borsh
  representation is a `u64`. They are rejected rather than wrapped.
- The resolution `path` is oriented bottom-up throughout, matching the spec
  rather than the reference implementation's internal convention. Both produce
  identical bytes; see
  [SPEC-NOTES](./docs/SPEC-NOTES.md#path-orientation-the-rev_path-trap).

[Unreleased]: https://github.com/jatinsahijwani/nep641-ts/commits/main
