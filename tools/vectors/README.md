# Test vector generator

Generates `test/fixtures/offchain-message-vectors.json`, the cross-implementation
test vectors this package is checked against.

This is a Rust binary that **links the reference implementation directly**
(`defuse-nep641`) rather than reimplementing anything. Every value it emits —
Borsh encoding, canonical hash, RFC-3339 rendering, NEP-413 recipient and nonce
— is produced by the same code a deployed contract is verified against. That is
the whole point: a test suite that only checks a port against itself proves
nothing.

It is committed so that anyone can regenerate the fixtures and confirm they are
genuine.

## Regenerating

The reference repositories are gitignored, so clone them first:

```sh
# from the repository root
git clone --depth 1 https://github.com/near/intents.git reference/intents
git clone --depth 1 https://github.com/near/NEPs.git reference/NEPs
```

Then build and run:

```sh
cargo build --release --manifest-path tools/vectors/Cargo.toml
./tools/vectors/target/release/nep641-vectors > test/fixtures/offchain-message-vectors.json
npm test
```

`npm test` should pass unchanged. If the fixture file changes, either the
reference implementation changed or this package has drifted from it — in
either case the diff is the interesting part, so commit it separately from any
source change.

Requires a Rust toolchain matching the reference workspace's `rust-version`,
1.95.0 or newer at the time of writing.

## What is covered

Twenty-one vectors, chosen for the cases where a port diverges silently rather
than loudly:

| Group | Why |
| ----- | --- |
| The two reference doctest messages | Anchors the file to values the reference asserts about itself |
| Empty path, and a four-element path | An empty path still encodes a zero count. Orientation errors are invisible at depth 0 and 1, where a path is its own reverse |
| Subsecond renderings from 0 to 9 digits | The trailing-zero rule. The reference's own tests cover only the 0- and 9-digit cases, which is exactly the pair that leaves it ambiguous |
| Non-UTC offset | Parsing normalises to UTC |
| Empty, multi-byte and long payloads | Length prefixes are byte counts, not character counts |
| Implicit, maximum- and minimum-length account IDs | Account IDs are encoded exactly as strings, with no validation on the write path |
| Empty and alternative `chain_id` | Chain binding |

## Fields

Each vector carries the input message, then everything the reference derives
from it:

| Field | Notes |
| ----- | ----- |
| `timestamp_nanos` | A decimal **string** — nanosecond timestamps overflow a JSON number |
| `timestamp_rfc3339` | The reference's own RFC-3339 rendering |
| `borsh_hex` | The hash preimage, after the domain separator |
| `hash_hex` | `SHA3-256(DOMAIN_SEPARATOR ‖ borsh)` |
| `json` | The serde wire form, verbatim, so field order is preserved |
| `nep413_recipient` | Timestamp truncated to whole seconds |
| `nep413_nonce_hex` | Equal to `hash_hex`; emitted so the assertion is checked rather than assumed |

Fields are used by `test/vectors.test.ts`. Adding a vector requires no change
there — the tests iterate the file.

## See also

- [SPEC-NOTES](../../docs/SPEC-NOTES.md) — what these vectors pin down and why
- [README](../../README.md)
