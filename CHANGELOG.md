# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0] — 2026-12-23

0.4.0 resolves the whole graph: recursive `pending` sub-authorizations, the
`expect` check on every edge, and caps on depth and on the total number of
sub-authorizations. Both caps default to zero, as the reference's do, so only
top-level authorizations resolve until you raise them.

### Added

- Recursive resolution of `pending` sub-authorizations. Siblings are resolved
  concurrently, at the same block, and the first failure ends the resolution.
- `RpcResolver.create(transport, { maxDepth, maxSubAuthorizations })`. Both
  default to 0, so only top-level authorizations resolve until they are raised.
  An invalid pair, including a depth cap above the count cap, throws a
  `RangeError` before any request.
- Failure kinds `expect-mismatch`, `max-depth-exceeded` and
  `too-many-sub-authorizations`, all `invalid-request`. A cap error carries the
  configured `limit`.
- 15 graphs of sub-authorizations recorded from testnet, and the reference
  resolver's verdict on 20 resolutions over them, 2 of them derived.
- `npm run live`, which runs the recorded scenarios again against testnet,
  compares each with the reference's verdict, and prints what it ran. It needs
  only Node. Running the reference live too is a documented manual step in
  `tools/live`.

### Changed

- **Breaking:** the failure kind `pending-unsupported` is removed. A contract
  that asks for sub-authorizations, at the default limits, is now refused with
  `max-depth-exceeded` and `limit: 0`, as the reference refuses it.

## [0.3.0] — 2026-12-20

0.3.0 resolves top-level authorizations, which is everything the reference
resolver handles at its default limits; recursive `pending` sub-authorizations
return `pending-unsupported` and land in 0.4.0.

### Added

- `RpcResolver`, which resolves a top-level authorization against chain state,
  through a full-access key or the account's own `w_resolve_auth`. Everything is
  read at one final block, and every response is checked against it. The endpoint
  has to support `EXPERIMENTAL_view_access_key` and `EXPERIMENTAL_call_function`.
- `RpcTransport`, the interface to the caller's endpoint, and `httpTransport`,
  which makes one from a URL. There is no default endpoint.
- `ResolveError`, whose `failure` says what went wrong and which of three
  categories it belongs to, or that only the contract's message can say. See
  [ERRORS](./docs/ERRORS.md).
- 44 generated vectors for what counts as an `AuthorizationResolution`, 26
  scenarios recorded from testnet, and the reference resolver's verdict on each.

### Changed

- **Breaking:** `parseAccessKeyAuthorization` now throws only
  `AuthorizationParseError`. A malformed key or signature used to throw
  `ParseCurveError`, and a malformed timestamp `TimestampFormatError`; both are
  now the `cause`. Code that catches either of those from this function must
  catch `AuthorizationParseError` instead. `parsePublicKey`, `parseSignature`
  and `rfc3339ToNanos` are unchanged.

## [0.2.1] — 2026-12-19

Fixes a false accept in the blob parser. Everyone on 0.2.0 should upgrade.

### Fixed

`parseAccessKeyAuthorization` accepted blobs that the reference rejects, and
`verifyAccessKeyAuthorization` could then return `true` for them:

- **A repeated field.** `JSON.parse` keeps the last occurrence, so a blob
  carrying two payloads parsed, and verified if the last was the signed one.
- **An unpaired surrogate escape** such as `"\ud800"`. In the payload these
  blobs never verified; in the name of an ignored field they could.
- **A number out of range, or nesting beyond serde's limit**, in an unknown
  field of an `extra` that comes before `schema`.

None of them lets anyone forge a signature or change what was signed. All are
pinned by 41 new generated vectors. See
[SPEC-NOTES](./docs/SPEC-NOTES.md#jsonparse-accepts-blobs-serde-rejects).

## [0.2.0] — 2026-09-03

First release on npm. Stages 1 and 2 of the [roadmap](./docs/ROADMAP.md): the
signable envelope and the canonical hash, then the standardized access-key
authorization and offline signature verification.

### Added — stage 2

- `AccessKeyAuthorization` and `AccessKeySchema`, with
  `parseAccessKeyAuthorization` and `formatAccessKeyAuthorization` at the JSON
  boundary and `verifyAccessKeyAuthorization` for offline verification.
- `PublicKey` and `Signature` as `"<curve>:<base58>"`, with `parsePublicKey`,
  `parseSignature`, `formatPublicKey` and `formatSignature`.
- `toImplicitAccountId`, deriving the account ID a key can claim: hex for
  ed25519, `0x` plus Keccak-256 for secp256k1.
- `toNep413Payload`, `nep413Recipient`, `nep413Prehash`,
  `offchainMessagePrehash`, and `NEP413_PREFIX_TAG`.
- `formatNep413Payload` and `parseNep413Payload` for NEP-413's own JSON, whose
  field names are camelCase and whose `nonce` is base64.
- `verifySignature` for ed25519 and secp256k1, curves required to match.
- `isValidAccountId`, a port of `near-account-id`'s validator, applied when
  reading a blob and nowhere else.
- Typed errors `ParseCurveError`, `AuthorizationParseError` and
  `Nep413PayloadParseError`.
- A second [vector generator](./tools/vectors) binary and 114 more generated
  vectors: the NEP-413 mapping and prehash, signed authorizations on both
  curves, the verification rules, the JSON parse boundary, and implicit
  account derivation.

### Notes — stage 2

- **ed25519 verification is cofactorless**, matching the reference, and is
  ported by hand rather than delegated to `@noble/curves`' `verify`, which is
  cofactored. The two disagree on public keys carrying a torsion component, and
  the library is the more permissive of the pair — a false accept in an
  authorization library. A generated vector demonstrates a signature the
  library accepts and this package rejects.
- **`deny_unknown_fields` is one level deep.** Unknown fields are rejected in
  the authorization object and accepted inside `msg`, `via` and `via.extra`.
  Measured, not assumed.
- **`via.extra` is always written and required on read**, because the schema
  enum is adjacently tagged. An authorization with no callback URL is
  `{"schema":"nep413","extra":{}}`.
- **The secp256k1 recovery byte is validated** though verification never
  recovers a key. A port that slices off the first 64 bytes accepts blobs the
  reference rejects.
- Verification proves a signature is genuine and covers every field. It does
  not check chain ID, signer, path, timestamp against a block, or the
  full-access key lookup — all of which need chain state and arrive in stage 3.

### Added — stage 1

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

### Notes — stage 1

- Timestamps are `bigint` nanoseconds. A `number` cannot hold one exactly, and
  passing one would silently encode a different instant, so it is rejected.
- Instants before the UNIX epoch have no canonical encoding, because the Borsh
  representation is a `u64`. They are rejected rather than wrapped.
- The resolution `path` is oriented bottom-up throughout, matching the spec
  rather than the reference implementation's internal convention. Both produce
  identical bytes; see
  [SPEC-NOTES](./docs/SPEC-NOTES.md#path-orientation-the-rev_path-trap).

[0.4.0]: https://github.com/jatinsahijwani/nep641-ts/releases/tag/v0.4.0
[0.3.0]: https://github.com/jatinsahijwani/nep641-ts/releases/tag/v0.3.0
[0.2.1]: https://github.com/jatinsahijwani/nep641-ts/releases/tag/v0.2.1
[0.2.0]: https://github.com/jatinsahijwani/nep641-ts/releases/tag/v0.2.0
