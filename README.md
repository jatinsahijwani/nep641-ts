# nep641

A TypeScript implementation of [NEP-641][nep641], *Offchain Authorizations for
Smart Contracts*.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

## What this is

NEP-641 defines `w_resolve_auth`, a view-function convention that lets any NEAR
contract attest to offchain authorizations — dApp logins, offchain action
approvals — without the account needing a NEAR access key. It standardizes:

- the resolution interface `w_resolve_auth(path, authorization) -> { payload, pending }`;
- recursive, caller-side resolution through `pending` sub-authorizations;
- a signable envelope, `OffchainMessage`, binding `chain_id`, `signer_id`,
  `path`, `timestamp` and `payload`, plus its canonical hash;
- a full-access-key authorization built on [NEP-413][nep413], so ordinary
  keyed accounts resolve through the same procedure.

This package is the client half of that standard: the message envelope, the
canonical hash, the NEP-413 mapping, and the recursive offchain resolver.

## Why it exists

NEP-641 reached **Final** status with a complete Rust reference
implementation, but its Reference Implementation section ends with:

> TypeScript resolver (wallet-selector / NEAR Connect integration): TBD.
>
> — [`neps/nep-0641.md`][nep641], Reference Implementation

That `TBD` is the gap. Every browser wallet, dApp frontend and Node backend
that wants to *produce* or *verify* a NEP-641 authorization needs this half,
and until it exists the standard is only reachable from Rust.

This package is ported from the [Rust reference implementation][rust-ref]
rather than from the spec prose. Where the two disagree, the code wins and the
disagreement is written down in [SPEC-NOTES](./docs/SPEC-NOTES.md).

## Status

Stage 1 of four. **Not yet published to npm** — the API is still moving.

| Stage | Scope | Status |
| ----: | ----- | ------ |
| 1 | `OffchainMessage` and the canonical hash | Complete |
| 2 | `AccessKeyAuthorization` and the NEP-413 mapping | Planned |
| 3 | `RpcResolver`: block pinning, key/contract resolution | Planned |
| 4 | Recursive pending resolution, `expect` checks, limits | Planned |

See the [roadmap](./docs/ROADMAP.md) for what each stage contains and which
questions are still open.

## Install

```sh
npm install nep641
```

## Usage

Building an `OffchainMessage` and computing its canonical hash — the value a
signature commits to under every scheme:

```ts
import {
  offchainMessageHash,
  rfc3339ToNanos,
  type OffchainMessage,
} from "nep641";
import { bytesToHex } from "@noble/hashes/utils";

const msg: OffchainMessage = {
  chainId: "mainnet",
  signerId: "extension.near",
  // bottom-up: direct parent first, top-level resolver last
  path: ["wallet.near"],
  // UNIX nanoseconds; set it ~60s early to absorb clock skew
  timestamp: rfc3339ToNanos("2026-08-05T07:28:00.123456789Z"),
  payload: "Hello, Near!",
};

console.log(bytesToHex(offchainMessageHash(msg)));
// ac9fc5df2a1da51c4e0446185c8e5b58b65f37d12c544d144fa8f026239962ae
```

The hash is

```text
SHA3-256(b"NEAR_NEP641_OFFCHAIN_MESSAGE/V1" || borsh(msg))
```

and the value above is asserted byte for byte against the Rust reference
implementation. See [test vectors](#test-vectors).

### A note on `timestamp`

`timestamp` is a `bigint` of UNIX **nanoseconds**, not a `number` and not a
string. Nanosecond timestamps exceed `Number.MAX_SAFE_INTEGER`, and the Borsh
encoding the hash is taken over is a `u64` of nanoseconds — so nanoseconds are
the representation that loses nothing. Use `rfc3339ToNanos` / `nanosToRfc3339`
to move between that and the RFC-3339 string used on the JSON wire.

The same field genuinely has three representations in this standard, and
conflating any two of them is a bug. They are enumerated in
[SPEC-NOTES § Timestamp](./docs/SPEC-NOTES.md#timestamp-has-three-representations).

## Test vectors

Correctness here is byte-level, so tests assert against values produced by the
Rust reference implementation, never against this package's own output.

Vectors come from two places:

1. **Reference doctests** — hashes asserted in
   `crates/signatures/nep641/src/message.rs`, cited by file and line in the
   tests that use them.
2. **Generated** — [`tools/vectors/`](./tools/vectors) is a small Rust binary
   that links the reference crate and prints canonical hashes for a table of
   edge cases. Its output is committed under `test/fixtures/`; see the
   [generator README](./tools/vectors/README.md) to reproduce it.

## Compatibility

ESM only. Runs unmodified on Node 18+ and in browsers — no Node built-ins, no
polyfills, no bundler configuration. The
[architecture notes](./docs/ARCHITECTURE.md#browser-and-node-compatibility)
explain how that is kept true.

## Documentation

| Document | What is in it |
| -------- | ------------- |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | Module map, resolution flow, dependency rationale, compatibility |
| [docs/ROADMAP.md](./docs/ROADMAP.md) | The four stages, current progress, open questions |
| [docs/SPEC-NOTES.md](./docs/SPEC-NOTES.md) | Porting observations: ambiguities, spec/code disagreements, decisions and why |
| [CHANGELOG.md](./CHANGELOG.md) | Release history |

[SPEC-NOTES](./docs/SPEC-NOTES.md) is the one to read if you are implementing
NEP-641 yourself in any language — it records the things the spec does not say.

## Contributing

Issues and pull requests are welcome, particularly from wallet authors with a
concrete integration in mind. If you are reporting a byte-level disagreement
with the Rust reference, please include the message that reproduces it.

## License

[MIT](./LICENSE)

[nep641]: https://github.com/near/NEPs/blob/master/neps/nep-0641.md
[nep413]: https://github.com/near/NEPs/blob/master/neps/nep-0413.md
[rust-ref]: https://github.com/near/intents/tree/main/crates/signatures/nep641
