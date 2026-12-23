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
  message.ts          OffchainMessage, path/depth helpers,        [spec: OffchainMessage]
                      account ID validation.
  timestamp.ts        bigint nanoseconds <-> RFC-3339.
  hash.ts             DOMAIN_SEPARATOR + canonical hash.          [spec: Canonical hash]
  keys.ts             "<curve>:<base58>" keys and signatures,     [spec: Access-key authorization]
                      implicit account derivation.
  verify.ts           The only module that imports `@noble/curves`.
  nep413.ts           Payload mapping + prehash.                  [spec: NEP-413 mapping]
  access-keys.ts      AccessKeyAuthorization, JSON boundary,      [spec: Access-key authorization]
                      signature verification.
  errors.ts           Typed error hierarchy.
  json.ts             What `JSON.parse` discards and serde does not.
  codec/
    borsh.ts          The only module that imports `borsh`.
    schema.ts         The OffchainMessage and NEP-413 schemas.
  resolver/
    resolver.ts       RpcResolver: pinning, precedence, the walk.  [spec: Caller-side resolution algorithm]
    access-key.ts     Resolution through a full-access key.       [spec: Verification procedure]
    contract.ts       Resolution through `w_resolve_auth`.        [spec: Method]
    resolution.ts     What `w_resolve_auth` returns.              [spec: Types]
    rpc.ts            The RPC requests, and what answers mean.    [spec: Block consistency]
    failure.ts        ResolveError and its taxonomy.
    attempt.ts        Types shared by the two attempts.
    transport.ts      The interface the caller implements.
```

Bracketed names are the [NEP-641][nep641] sections each module implements.

### The network boundary

The resolver never opens a connection itself. It is given an `RpcTransport`, a
function from a JSON-RPC request to the HTTP status and the unparsed body, and
`httpTransport` makes one from a URL the caller chooses.

The boundary is that low on purpose. Which error is reported depends on fields
deep in the body, and on the status when the body has none. A higher-level
interface would leave each integrator's client library to preserve them, and most
fold them into errors of their own. It also means the tests replay exact
responses. `rpc.ts` is the only module that interprets one.

### Why `verify.ts` is separate from `keys.ts`

`keys.ts` decodes and encodes; `verify.ts` does cryptography. Splitting them
keeps `@noble/curves` behind a single import, the same quarantine `codec/`
applies to `borsh`, and it keeps the one hand-ported piece of the package — the
cofactorless ed25519 equation — in a file whose whole purpose is to be read
against the Rust.

### The three hashes, and where each lives

| Hash | Module | Purpose |
| ---- | ------ | ------- |
| SHA3-256 | `hash.ts` | the canonical message hash |
| SHA-256 | `nep413.ts` | the NEP-413 prehash a wallet signs |
| Keccak-256 | `keys.ts` | secp256k1 implicit account IDs |

They are deliberately in three different modules with three unrelated names.
All three produce 32 bytes, none of them validates its preimage, and SHA3-256
and Keccak-256 differ only in a padding byte. See
[SPEC-NOTES](./SPEC-NOTES.md#three-hash-functions-live-in-this-code-path).

### `codec/` and why `borsh` is quarantined

Everything that touches Borsh lives behind `codec/borsh.ts`, which is the only
file in the package importing the `borsh` package. It exposes a two-function
surface (`serialize`, `deserialize`) over the handful of schema shapes actually
used.

The reason is that NEP-641 needs a handful of Borsh primitives: `u32` length
prefixes, `u64` little-endian, UTF-8 strings, `Vec`, fixed-length byte arrays,
`Option`, and struct field ordering. That is perhaps sixty lines of
hand-written code. Keeping the dependency behind one module means it can be
inlined later — dropping a dependency from the signing path — without touching
a single call site.

`codec/schema.ts` holds the two Borsh schemas — `OffchainMessage` and the
NEP-413 prehash preimage — and nothing else, so the mapping from Rust struct to
wire bytes sits in one readable place with its citations attached. It is also
the only file in the package where snake_case appears.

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
  +-- if this node was a pending entry:
  |     require resolved payload === entry.expect    (per-edge invariant)
  |
  +-- if `pending` is not empty:
        refuse if path.length >= maxDepth            (charged to this node)
        add its length to the running total; refuse if over maxSubAuthorizations
        resolve every entry at once, each with
          path = [account, ...path]                  (bottom-up)
        the first failure anywhere ends the resolution
```

Siblings resolve concurrently; a parent and its child cannot. Once the result
is known no new request starts, so a resolution makes at most
`1 + 2 × (1 + maxSubAuthorizations)` requests. The per-edge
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
| [`@noble/hashes`](https://github.com/paulmillr/noble-hashes) | All three hashes: SHA3-256 for the canonical hash, SHA-256 for the NEP-413 prehash, Keccak-256 for secp256k1 implicit account derivation. Plus SHA-512 inside ed25519 verification. Audited, zero-dependency, works in browsers. The Web Crypto API is not an option: it has no SHA-3 or Keccak, and its async interface would make hashing infectious across the whole API. |
| [`borsh`](https://github.com/near/borsh-js) | The canonical hash is defined over a Borsh encoding. Quarantined behind `codec/borsh.ts`, see above. |
| [`@noble/curves`](https://github.com/paulmillr/noble-curves) | ed25519 and secp256k1 signature verification. Same author and guarantees as `@noble/hashes`. Quarantined behind `verify.ts`. Note that its high-level `ed25519.verify` is *not* what this package calls — see [SPEC-NOTES](./SPEC-NOTES.md#ed25519-verification-is-cofactorless). |
| [`@scure/base`](https://github.com/paulmillr/scure-base) | base58 for `"ed25519:..."` key and signature strings, base64 for the NEP-413 `nonce` on the wire. No `Buffer`. |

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

`httpTransport` uses `fetch`, which is global in Node 18+ and in browsers, and
accepts another implementation in its place. A caller who supplies an
`RpcTransport` does not need `fetch` at all.

[nep641]: https://github.com/near/NEPs/blob/master/neps/nep-0641.md
