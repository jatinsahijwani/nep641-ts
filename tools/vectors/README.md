# Test vector generator

Generates the cross-implementation test vectors this package is checked
against:

| Binary | Fixture | Stage |
| ------ | ------- | ----- |
| `nep641-vectors` | `test/fixtures/offchain-message-vectors.json` | 1 |
| `nep641-access-key-vectors` | `test/fixtures/access-key-vectors.json` | 2 |
| `nep641-resolution-vectors` | `test/fixtures/resolution-vectors.json` | 3 |
| `nep641-resolver-verdicts` | `test/fixtures/resolver-verdicts.json` | 3, 4 |

One more binary, `nep641-resolver-live`, generates nothing. It runs the
reference's resolver live against testnet, by hand, for the comparison
described in [tools/live](../live/README.md).

All **link the reference implementation directly** (`defuse-nep641`) rather
than reimplementing anything. Every value they emit — Borsh encodings, the
canonical hash, RFC-3339 rendering, NEP-413 recipients, prehashes, signature
verdicts, JSON parse verdicts — is produced by the same code a deployed
contract is verified against. That is the whole point: a test suite that only
checks a port against itself proves nothing.

They are committed so that anyone can regenerate the fixtures and confirm they
are genuine.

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
./tools/vectors/target/release/nep641-vectors \
  > test/fixtures/offchain-message-vectors.json
./tools/vectors/target/release/nep641-access-key-vectors \
  > test/fixtures/access-key-vectors.json
./tools/vectors/target/release/nep641-resolution-vectors \
  > test/fixtures/resolution-vectors.json
./tools/vectors/target/release/nep641-resolver-verdicts \
  > test/fixtures/resolver-verdicts.json
npm test
```

`npm test` should pass unchanged. If a fixture changes, either the reference
implementation changed or this package has drifted from it — in either case the
diff is the interesting part, so commit it separately from any source change.

Requires a Rust toolchain matching the reference workspace's `rust-version`,
1.95.0 or newer at the time of writing.

## Stage 1 — `offchain-message-vectors.json`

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

## Stage 2 — `access-key-vectors.json`

155 vectors in six groups, plus `nep413_prefix_tag` at the top level so the
`2^31 + 413` constant is asserted rather than written down twice.

| Group | Count | Why |
| ----- | ----: | --- |
| `nep413_payloads` | 11 | The NEP-413 mapping, its JSON form and its prehash. Includes the reference's own doctest and the `recipient` example printed in the NEP. `offchain_message_hash_hex` is emitted alongside `prehash_hex` so the two hash functions can be asserted *different* — they are SHA3-256 and SHA-256 over different preimages, and conflating them fails silently |
| `signed` | 7 | Complete authorization blobs signed with ed25519 and secp256k1, each asserted to verify inside the generator before being emitted |
| `verify_cases` | 13 | Blobs that parse but must **not** verify: curve mismatch both ways, every tampered envelope field, the secp256k1 recovery byte and malleability rules, and the four ed25519 strictness cases |
| `parse_cases` | 69 | The JSON accept/reject boundary, measured by `serde_json::from_str::<AccessKeyAuthorization>` |
| `account_id_cases` | 50 | Account ID validation, which happens on deserialization only. The 48 identifiers `near-account-id` tests itself with, plus two confirming `path` elements are validated too |
| `implicit_accounts` | 5 | Implicit account derivation on both curves |

### Signing

Signatures are produced with `ed25519-dalek` and `k256` from fixed seeds. Those
are the very crates `defuse-crypto` verifies against, not a second
implementation, and the seeds make every run byte-identical. The ed25519 key is
RFC 8032 test vector 1.

### The `verify_cases` worth knowing about

Three of these encode rules that are invisible in the spec prose:

- **`secp256k1_recovery_byte_out_of_range`** — the 65th byte is validated even
  though verification never recovers a key
  (`access_keys.rs:120-122` → `secp256k1.rs:322-333`). A port that slices off
  the first 64 bytes accepts blobs the reference rejects.
- **`ed25519_small_order_key`** — `defuse-crypto` adds an explicit `is_weak()`
  check that dalek's own non-strict `verify()` does not perform
  (`ed25519.rs:18-22`).
- **`ed25519_torsion_public_key`** — a public key carrying an order-8 torsion
  component, signed honestly. The reference's verification equation is
  *cofactorless*, so it rejects; any verifier using the *cofactored* equation —
  including `@noble/curves`' high-level `verify` — accepts. The generator
  asserts **both** halves of that claim before emitting the vector, so it
  cannot silently stop testing what it is for. This is the vector that fails if
  the ed25519 port is ever simplified to a library call.

That last case is constructed with `curve25519-dalek` rather than signed by a
wallet, because no wallet produces it. The verdict recorded in the fixture is
still the reference's own `AccessKeyAuthorization::verify()`.

### `parse_cases`

The first 28 blobs are round-tripped through `serde_json::Value` before being
recorded, so their keys are sorted. The rest, from `raw_baseline` on, are
written as text, because a `Value` cannot hold what they test: repeated keys,
key order, escapes that do not decode, and numbers no `f64` can hold. The `error`
field carries the reference's own message for diagnosis and is not asserted on
— only `parses` is.

Two of the recorded verdicts are worth reading before assuming you know them:
unknown fields inside `msg` and inside `via` are both **accepted**, because
`deny_unknown_fields` sits on `AccessKeyAuthorization` alone. See
[SPEC-NOTES](../../docs/SPEC-NOTES.md) for what that means for a resolver
trying both interpretations of a blob.

`account_id_cases` works the same way, one level out: each candidate is placed
in `msg.signer_id` (or `msg.path[0]`) and the whole blob is run through the
parser, so the verdict is the reference's own `AccountId` deserializer rather
than a restatement of its rules. The identifier lists are copied from
`near-account-id`'s private `test_data` module as *inputs* only.

## Stage 3 — `resolution-vectors.json`

44 return values of `w_resolve_auth`, each run through the reference's own
`AuthorizationResolution` deserializer. `bytes_hex` is what the contract
returned, in hex because some cases are not valid text. `resolution` is what the
reference read, or null where it refused.

## Stage 3 — `resolver-verdicts.json`

What the reference's own `RpcResolver` makes of the
[recorded testnet responses](../fixtures/README.md). The binary serves them on
localhost, so the reference judges the very bytes this package is tested on,
through its real RPC client. It needs no network. The only change made to a
response is its JSON-RPC `id`, because that client insists on a number.

`recorded` has one verdict per recording. `derived` has two, for the two places
where this package departs from the reference on purpose: a key lookup answered
for another block, and one that failed.

The reference is pinned to the recorded block with `at_block`. Left at its
default it would ask for the final block by finality, and the recordings hold
requests by hash.

A request the reference makes that was not recorded fails the run. It is not
answered with an error, because the reference would then report an RPC
failure, and that would look like a verdict.

## Stage 4 — `resolver-verdicts.json`, `nested`

What the reference makes of each verdict defined in
[`nested.json`](../fixtures/README.md#recursive-resolution), at the caps that
verdict names. They are set with `with_max_sub_authorizations` first and
`with_max_depth` second, the only order that does not panic.

The section keeps the fixture's two numbers apart. `graphs_recorded` is how
many graphs testnet answered for. `verdicts_compared` is how many resolutions
the reference was run over, split into those over recorded answers only and
those that are `derived`, where one answer was replaced with an HTTP 503
testnet never gave. A verdict marked `derived` must never be described as
recorded.

Where the reference refused, `at` names the node it blamed: the account, then
its path bottom-up, the orientation used throughout this package and the
reverse of the reference's own `rev_path`. For a cap error `limit` is the
number the reference's error carries.

The reference resolves siblings concurrently, so in a graph where two
branches can fail, which one it blames can change between runs. No graph here
admits two failures, and five consecutive runs produced identical output.

## See also

- [SPEC-NOTES](../../docs/SPEC-NOTES.md) — what these vectors pin down and why
- [README](../../README.md)
