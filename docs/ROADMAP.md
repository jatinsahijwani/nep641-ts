# Roadmap

Four stages, ordered so that each one is independently useful and each rests on
a layer already verified against the Rust reference. See
[ARCHITECTURE](./ARCHITECTURE.md) for how the modules fit together and
[SPEC-NOTES](./SPEC-NOTES.md) for the porting decisions behind them. The
[README](../README.md) is the hub.

## Stage 1 — `OffchainMessage` and the canonical hash

**Complete.**

The signable envelope and the hash every signature scheme ultimately commits
to:

```text
SHA3-256(b"NEAR_NEP641_OFFCHAIN_MESSAGE/V1" || borsh(msg))
```

- [x] `OffchainMessage` type, bottom-up `path`, `bigint` nanosecond `timestamp`
- [x] `isTopLevel`, `depth`, `topLevelId`
- [x] RFC-3339 ⇄ nanosecond conversion, including the subsecond trailing-zero
      rule and rejection of pre-epoch timestamps
- [x] Borsh serialization, quarantined behind `codec/`
- [x] `offchainMessageHash`, asserted against reference vectors

**Why first:** every later stage depends on these bytes being right. Stage 2's
NEP-413 `nonce` *is* this hash.

---

## Stage 2 — `AccessKeyAuthorization` and the NEP-413 mapping

**Complete.**

The standardized blob for accounts governed by full-access keys, and the
deterministic mapping onto a [NEP-413][nep413] payload that existing wallets
can already sign without modification.

- [x] `AccessKeyAuthorization`, `AccessKeySchema` **adjacently**-tagged wire
      form — `{"schema": "nep413", "extra": {...}}`, with `extra` always
      written and required on read
- [x] `PublicKey` / `Signature` as `"<curve>:<base58>"`, exact-length checked,
      using the reference's strict case-sensitive parser
- [x] JSON boundary: camelCase domain types ⇄ snake_case wire, with
      `deny_unknown_fields` enforced exactly one level deep as the reference
      does, and account IDs validated on read only
- [x] NEP-413 payload mapping:
  - `message` ← `msg.payload`
  - `nonce` ← the canonical hash from stage 1
  - `recipient` ← `"<chain_id>: <signer_id>[ -> id]... @ <timestamp>"`,
    timestamp truncated to whole seconds
  - `callback_url` ← `via.extra.callback_url`
- [x] NEP-413 prehash: `SHA-256(borsh((u32 tag, payload)))`, tag `2^31 + 413`
- [x] ed25519 and secp256k1 verification, curves required to match. The ed25519
      equation is ported by hand because it is **cofactorless**, which the
      obvious library call is not — see
      [SPEC-NOTES](./SPEC-NOTES.md#ed25519-verification-is-cofactorless)
- [x] Implicit account derivation: hex for ed25519, `0x` + Keccak-256[12..32]
      for secp256k1

**Deliverable:** a wallet can construct a NEP-641 authorization and a verifier
can check its signature entirely offline. Everything except the on-chain key
lookup.

---

## Stage 3 — `RpcResolver`

**In progress.** The resolver is complete. Payload formatting is left.

Resolution of a *single* authorization against chain state.

- [x] Block pinning: one block hash fetched once and used for every call, so the
      walk is atomic against a single chain state
- [x] Concurrent access-key and contract resolution per node
- [x] Full-access-key precedence over contract resolution
- [x] Access-key verification against `view_access_key`: `FullAccess` (including
      gas-key full access) only; function-call keys rejected; existing account
      with the key absent rejected; non-existent account accepted only for its
      own implicit-deriving key
- [x] Error precedence when both interpretations fail
- [x] Verification that each RPC response refers to the block that was
      requested, errors included
- [x] Error taxonomy, structured around three categories a wallet team asked
      for — temporary, account or permissions, invalid request — with the
      design note in [ERRORS](./ERRORS.md)
- [x] Tests that replay recorded testnet responses, and compare the outcome with
      the reference's own resolver
- [ ] `JsonPayload` formatting that matches `serde_json::to_string_pretty`
      byte for byte, with vectors covering escaping, non-ASCII and control
      characters. Payloads are compared as bytes, so this has to be measured
      rather than assumed — see
      [SPEC-NOTES](./SPEC-NOTES.md#jsonpayload-formatting-has-not-been-ported-yet)

---

## Stage 4 — Recursive resolution

**Complete.** Released in 0.4.0.

The full graph walk.

- [x] Recursive descent through `pending`, path extended bottom-up
- [x] Per-edge `expect` equality, compared as decoded strings, failing the
      whole resolution immediately on mismatch
- [x] Depth and total sub-authorization caps, both defaulting to zero
      (top-level only) as the reference resolver does, refused together with a
      `RangeError` wherever the reference's builder panics
- [x] Concurrent sibling resolution; no request starts once the result is
      known, so work is bounded by the count cap
- [x] Cycle safety via the caps
- [x] Tests that replay graphs recorded from testnet, and compare the outcome
      with the reference's own resolver

**Deliverable:** `resolveAuth(accountId, authorization)` end to end, covering
multisigs and extension wallets.

---

## Open questions

Genuinely undecided. Input welcome — please open an issue.

### Offline verification

Stage 2 makes signature verification possible without RPC, but a full offline
resolution also needs the access-key lookup, which is inherently chain state.
Two directions, neither obviously right:

- **Caller-supplied state.** The caller passes a snapshot of the keys and the
  block header; the library stays pure and testable. Correct but pushes the
  hard part onto the caller.
- **Local WASM execution** of `w_resolve_auth`, as the NEP's *Future
  Possibilities* suggests via [`fast-near`][fast-near]. Removes the per-node
  round trip, but deployed contract bytecode is part of account state and
  cannot be cached unconditionally, so the contract hash must be checked per
  account anyway.

### Where this package should ultimately live

Right now this is an independent implementation of a Final NEP whose
TypeScript half is marked `TBD`. It would serve the ecosystem better inside
`near/wallet-selector`, NEAR Connect, or alongside the Rust reference in
`near/intents`. Donating it upstream is the preferred outcome; the package is
structured to make that easy — no organization-specific naming, permissive
license, no hidden dependencies.

### Wallet integration surface

The NEP names wallet-selector and NEAR Connect specifically. Whether this
package should ship adapters for them, or stay a protocol library that adapters
depend on, depends on what wallet authors actually want. The current bias is
protocol library only — one job, done exactly.

### Uninitialized deterministic accounts

A [NEP-616][nep616] account that exists only as a `StateInit` derivation cannot
answer view calls, so its *contract* authorizations cannot resolve at all yet.
Access-key authorizations for implicit accounts are exempt and will work. This
is a protocol-level gap pending RPC support for view calls against
pre-initialized state, not something this package can solve.

[nep413]: https://github.com/near/NEPs/blob/master/neps/nep-0413.md
[nep616]: https://github.com/near/NEPs/blob/master/neps/nep-0616.md
[fast-near]: https://github.com/vgrichina/fast-near
