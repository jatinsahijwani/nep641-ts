# Architecture

How this package is put together and why. For what is implemented when, see the
[roadmap](./ROADMAP.md); for byte-level porting decisions, see
[SPEC-NOTES](./SPEC-NOTES.md). The [README](../README.md) is the hub.

## Design constraints

Three constraints shape everything below.

1. **Byte-exactness.** A canonical hash that differs from the Rust reference by
   one byte is worse than useless: it produces signatures that no contract will
   accept, and it fails at the wallet, not at compile time. Every serialization
   decision is traceable to a line of Rust.
2. **It has to run in a browser.** The primary consumer is a wallet or a dApp
   frontend. No Node built-ins, no polyfills, no bundler configuration.
3. **A small, auditable dependency surface.** This code sits on the signing
   path. Every dependency is one a reviewer has to trust.

## Module map

```
src/
  index.ts            Public barrel. The only supported entry point.
  message.ts          OffchainMessage + path/depth helpers.       [spec: OffchainMessage]
  timestamp.ts        bigint nanoseconds <-> RFC-3339.
  hash.ts             DOMAIN_SEPARATOR + canonical hash.          [spec: Canonical hash]
  errors.ts           Typed error hierarchy.
  codec/
    borsh.ts          The only module that imports `borsh`.
    schema.ts         The OffchainMessage Borsh schema.
```

Bracketed names are the [NEP-641][nep641] sections each module implements.

Modules planned for later stages — `keys.ts`, `nep413.ts`, `access-keys.ts`,
`json.ts` and `resolver/` — are described in the [roadmap](./ROADMAP.md).

### `codec/` and why `borsh` is quarantined

Everything that touches Borsh lives behind `codec/borsh.ts`, which is the only
file in the package importing the `borsh` package. It exposes a two-function
surface (`serialize`, `deserialize`) over the handful of schema shapes actually
used.

The reason is that the canonical hash needs exactly five Borsh primitives:
`u32` length prefixes, `u64` little-endian, UTF-8 strings, `Vec`, and struct
field ordering. That is perhaps forty lines of hand-written code. Keeping the
dependency behind one module means it can be inlined later — dropping a
dependency from the signing path — without touching a single call site.

`codec/schema.ts` holds the `OffchainMessage` schema and nothing else, so the
mapping from Rust struct to wire bytes sits in one readable place with its
citations attached.

## The canonical hash

The one thing stage 1 exists to compute:

```text
SHA3-256( b"NEAR_NEP641_OFFCHAIN_MESSAGE/V1" || borsh(msg) )
```

The domain separator is prefixed to the hasher state, then the Borsh encoding
is appended. Field order and encoding follow the Rust struct declaration
exactly:

| # | Field | Borsh encoding |
| - | ----- | -------------- |
| 1 | `chainId` | u32 LE byte length, then UTF-8 |
| 2 | `signerId` | u32 LE byte length, then UTF-8 |
| 3 | `path` | u32 LE element count, then each element as above |
| 4 | `timestamp` | u64 LE nanoseconds |
| 5 | `payload` | u32 LE byte length, then UTF-8 |

Two details that are easy to get wrong, both covered in
[SPEC-NOTES](./SPEC-NOTES.md): `path` is **always** encoded, including its
count prefix when empty; and `timestamp` is nanoseconds here but an RFC-3339
string on the JSON wire.

## Resolution flow, end to end

Stages 2 through 4 build the offchain resolver. The full flow, for reference
while reading the module map:

```
resolveAuth(topAccountId, authorization)
  |
  |  Pin the block once. Every view call and key lookup below runs against
  |  this one hash, so the whole graph is read from a single chain state.
  +-- block = fetch final block
  |
  +-- resolveSingle(account, path, auth, block)
  |     |
  |     +-- concurrently:
  |     |     A. parse as AccessKeyAuthorization, check chain_id / signer_id /
  |     |        path / signature / timestamp, then look up the key at `block`
  |     |        and require FullAccess
  |     |     B. view-call w_resolve_auth({ path, authorization }) at `block`
  |     |
  |     +-- A wins if it succeeded: a full-access key already controls the
  |     |   account on-chain, always terminates the branch, and is the last
  |     |   resort for a broken contract
  |     +-- otherwise B
  |     +-- if both failed: report A's error when the blob parsed as an
  |         AccessKeyAuthorization but failed a key check, else B's
  |
  +-- for each entry in `pending`:
        check depth and total sub-authorization caps
        descend with path = [account, ...path]       (bottom-up)
        require resolved payload === entry.expect    (per-edge invariant)
```

Siblings resolve concurrently; a parent and its child cannot. The per-edge
`expect` equality check is the protocol's principal invariant — it is what
stops a sub-contract authorizing something its signers never approved.

### Path orientation

`path` is oriented **bottom-up**: direct parent first, top-level resolver last.
An empty path means the message is a top-level authorization.

This package uses that single orientation everywhere — in the type, in memory,
and on the wire — and descends by prepending. The Rust reference instead keeps
the path reversed internally and flips it during serialization. Both produce
identical bytes; this is the most consequential porting decision in the package
and it is documented, with citations, in
[SPEC-NOTES § Path orientation](./SPEC-NOTES.md#path-orientation-the-rev_path-trap).

## Dependencies

Each one is on the signing path, so each has to earn its place.

| Package | Why it is here |
| ------- | -------------- |
| [`@noble/hashes`](https://github.com/paulmillr/noble-hashes) | SHA3-256 for the canonical hash. Later: SHA-256 for the NEP-413 prehash and Keccak-256 for secp256k1 implicit account derivation. Audited, zero-dependency, works in browsers. The Web Crypto API is not an option: it has no SHA-3, and its async interface would make hashing infectious across the whole API. |
| [`borsh`](https://github.com/near/borsh-js) | The canonical hash is defined over a Borsh encoding. Quarantined behind `codec/borsh.ts`, see above. |
| `@noble/curves` *(stage 2)* | ed25519 and secp256k1 signature verification. Same author and guarantees as `@noble/hashes`. |
| `@scure/base` *(stage 2)* | base58 for `"ed25519:..."` key and signature strings, base64 for the NEP-413 `nonce`. Constant-time-ish, no `Buffer`. |

No runtime dependency pulls in a transitive dependency. Development
dependencies — TypeScript, vitest, tsx — never ship.

## Browser and Node compatibility

The package is ESM-only and targets ES2022. It runs unmodified on Node 18+ and
in current browsers.

What keeps that true:

- **No Node built-ins.** No `Buffer`, no `node:crypto`, no `node:util`. Bytes
  are `Uint8Array`; text conversion uses the global `TextEncoder`/`TextDecoder`,
  which have been standard in Node since v11 and in browsers for far longer.
- **`bigint` rather than `number`** for nanosecond timestamps, which exceed
  `Number.MAX_SAFE_INTEGER`. `bigint` needs ES2020; the ES2022 target covers it.
- **No top-level await, no dynamic import** of anything conditional, so the
  package tree-shakes and bundles without configuration.
- **`sideEffects: false`**, so a consumer importing only `offchainMessageHash`
  does not pay for the resolver.
- **Hashing is synchronous.** `@noble/hashes` is pure JavaScript, so
  `offchainMessageHash` returns a value rather than a promise. Only the resolver
  is async, and only because it makes network calls.

The resolver in stages 3 and 4 uses `fetch`, which is global in Node 18+ and in
browsers. It accepts an injected fetch implementation for testing and for
callers behind a proxy.

[nep641]: https://github.com/near/NEPs/blob/master/neps/nep-0641.md
