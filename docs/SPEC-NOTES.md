# Spec notes

Observations from porting [NEP-641][nep641] to TypeScript: things the spec does
not say, places where the prose and the reference implementation disagree, and
the decisions that had to be made as a result.

This package is ported from the Rust reference implementation, not from the
spec prose. **Where the two disagree, the code wins** — it is what deployed
contracts are verified against — and the disagreement is recorded here.

If you are implementing NEP-641 in another language, this is the document to
read. Everything below was verified against source; nothing is inferred from
the prose alone.

## Citations

Two reference trees, pinned at the commits these notes were written against:

| Tree | Repository | Commit |
| ---- | ---------- | ------ |
| `intents/` | [`near/intents`](https://github.com/near/intents) | `ec1e75adb964a6688d5b93777521340224fd19ce` (2026-08-13) |
| `nep-0641.md` | [`near/NEPs`](https://github.com/near/NEPs) | `e5be32dd19fa08775088e7647d7b332b5535ddc5` (2026-08-12) |

Line numbers are cited as `path:line` and are only meaningful at those commits.
Both trees are gitignored; see the [generator README](../tools/vectors/README.md)
for how to obtain them.

Findings marked **verified against reference vectors** are checked on every
`npm test` run by `test/vectors.test.ts`, against output from a binary that
links the reference crate directly. Findings marked **read from source** are
not yet exercised by code here.

---

## Contents

- [Borsh layout of `OffchainMessage`](#borsh-layout-of-offchainmessage)
- [`path` is always Borsh-encoded](#path-is-always-borsh-encoded)
- [Timestamp has three representations](#timestamp-has-three-representations)
- [Pre-epoch timestamps are unrepresentable](#pre-epoch-timestamps-are-unrepresentable)
- [RFC-3339 subsecond formatting](#rfc-3339-subsecond-formatting)
- [Path orientation: the `rev_path` trap](#path-orientation-the-rev_path-trap)
- [A JavaScript-specific hazard: `u64` and `number`](#a-javascript-specific-hazard-u64-and-number)
- [Findings recorded for later stages](#findings-recorded-for-later-stages)
- [Summary of disagreements](#summary-of-disagreements)

---

## Borsh layout of `OffchainMessage`

**Status:** verified against reference vectors.

`OffchainMessage` derives `BorshSerialize` with no field-level overrides except
on `timestamp` (`intents/crates/signatures/nep641/src/message.rs:21-25`), so
fields serialize in declaration order:

| # | Field | Rust type | Borsh encoding |
| - | ----- | --------- | -------------- |
| 1 | `chain_id` | `String` | u32 LE byte length, then UTF-8 |
| 2 | `signer_id` | `AccountId` | u32 LE byte length, then UTF-8 |
| 3 | `path` | `Vec<AccountId>` | u32 LE element count, then each element |
| 4 | `timestamp` | `Timestamp` | u64 LE nanoseconds |
| 5 | `payload` | `String` | u32 LE byte length, then UTF-8 |

`AccountId` is worth stating explicitly because it looks like it might be
special and is not. Its Borsh implementation delegates straight to the inner
`Box<str>` (`near-account-id-2.6.0/src/borsh.rs:9-13`), making it byte-identical
to a `String`. There is no length quirk and no validation on the write path —
validation happens only on *de*serialization
(`near-account-id-2.6.0/src/borsh.rs:21-32`).

The canonical hash prefixes a domain separator to the hasher state before the
Borsh bytes (`message.rs:216-227`), with the separator defined at
`message.rs:94`:

```text
SHA3-256( b"NEAR_NEP641_OFFCHAIN_MESSAGE/V1" || borsh(msg) )
```

This layout is not taken on trust. It reproduces both hashes asserted in the
reference doctests exactly — see `test/hash.test.ts`.

## `path` is always Borsh-encoded

**Status:** verified against reference vectors. Answers a question the spec
leaves genuinely open.

`path` carries `skip_serializing_if = "Vec::is_empty"`, which makes it easy to
assume it vanishes from the canonical hash when empty. It does not.

The attribute is nested inside a `cfg_attr(feature = "serde", ...)` block
(`message.rs:48-52`) and therefore applies **only to JSON**. The Borsh
`cfg_attr` block (`message.rs:21-25`) carries no field-level attribute for
`path` at all.

So a top-level message with an empty path still contributes its four-byte
little-endian count of zero to the hash preimage. The spec reproduces the
`skip_serializing_if` annotation in its type listing
(`nep-0641.md:235`) without saying which encoding it governs, so a reader
working from the prose alone has no way to tell.

The generated vectors confirm both halves of this at once. For the `path_empty`
case the reference emits

```json
{"chain_id":"mainnet","signer_id":"wallet.near","timestamp":"...","payload":"..."}
```

with no `path` key at all, while its Borsh encoding of the same message is

```text
07000000 6d61696e6e6574                    chain_id  "mainnet"
0b000000 77616c6c65742e6e656172            signer_id "wallet.near"
00000000                                   path      present, empty
15cdd70c1fd8c818                           timestamp
0c000000 48656c6c6f2c204e65617221          payload   "Hello, Near!"
```

Absent from JSON, present in Borsh, in the same message.

## Timestamp has three representations

**Status:** verified.

The spec names two ("RFC-3339 string in JSON, `u64` nanoseconds in Borsh",
`nep-0641.md:239`). There are three, and conflating any two is a bug.

| Context | Representation | Source |
| ------- | -------------- | ------ |
| Borsh (the canonical hash) | u64 LE **nanoseconds** | `message.rs:69-82` |
| JSON wire | RFC-3339 string, full nanosecond precision | `defuse-time/src/lib.rs:17-25`, `:213-218` |
| NEP-413 `recipient` | RFC-3339 **truncated to whole seconds** | `message.rs:273-281` |

The third is the one the spec's field comment does not prepare you for. The
`recipient` string is built with `self.timestamp.truncate_subsecs()`
(`message.rs:280`), which zeroes the nanosecond field
(`defuse-time/src/lib.rs:130-135`). The spec does document this in the NEP-413
mapping table (`nep-0641.md:331`) and explains the reasoning — truncation is
cosmetic, to reduce UI clutter, and full precision stays bound through the
`nonce`, which is the canonical hash over the untruncated value.

The practical consequence: **the `recipient` a user sees and the `timestamp`
that is hashed are not the same value.** Truncating before hashing, or hashing
before building the recipient without truncating, both produce signatures no
contract will accept.

This package makes the distinction unavoidable by storing `timestamp` as a
`bigint` of nanoseconds and requiring an explicit conversion at each boundary.

## Pre-epoch timestamps are unrepresentable

**Status:** verified. Not mentioned anywhere in the spec.

The Borsh conversion chain is `Timestamp` → `as_nanos() -> i128`
(`defuse-time/src/lib.rs:139-141`) → `u64::try_from`
(`defuse-time/src/borsh.rs:93-96`, applied at `:24-28`). The final conversion
is fallible, and for any timestamp before 1970-01-01T00:00:00Z it fails: Rust
returns an `io::Error` and the message cannot be serialized or hashed at all.

`Timestamp` itself is perfectly capable of representing pre-epoch instants —
`defuse-time` round-trips negative nanosecond values in its own tests
(`defuse-time/src/lib.rs:244-254`) — so the restriction is introduced solely by
the `u64` chosen for the Borsh representation.

The spec says only "UNIX timestamp at the time of signing", with no stated
range.

**Decision:** reject negative nanoseconds with a typed error at the boundary
rather than let JavaScript's `BigInt.asUintN` wrap silently. A wrapped value
would produce a plausible-looking hash that no contract would ever accept,
failing at the wallet rather than at the call site. This matters more in
TypeScript than in Rust, where the type system makes the failure unavoidable.

In practice no legitimate signing client is affected: the timestamp is "now,
minus about 60 seconds" (`nep-0641.md:255`).

## RFC-3339 subsecond formatting

**Status:** read from the formatter implementation, then verified against
reference vectors.

The JSON representation goes through `Display`, which uses the `time` crate's
well-known `Rfc3339` format (`defuse-time/src/lib.rs:213-218`). The subsecond
rule is not something you can guess, and getting it wrong breaks JSON
round-tripping of any `AccessKeyAuthorization`:

1. If the nanosecond component is **zero, no fractional part is emitted at
   all** — not `.0`, not `.000000000`. The formatter guards on non-zero before
   writing the decimal point (`time-0.3.54/src/formatting/formattable.rs:868-875`).
2. Otherwise the nanoseconds are padded to nine digits and **trailing zeros are
   stripped**, keeping at least one digit
   (`time-0.3.54/src/num_fmt.rs:387-440`).

So:

| Nanoseconds | Rendered |
| ----------- | -------- |
| `0` | `2026-08-05T07:28:00Z` |
| `100000000` | `2026-08-05T07:28:00.1Z` |
| `123456789` | `2026-08-05T07:28:00.123456789Z` |
| `120000000` | `2026-08-05T07:28:00.12Z` |

The reference's own tests show only the first and third cases
(`defuse-time/src/lib.rs:292-301`), which is exactly the pair that leaves the
trailing-zero rule ambiguous — both are consistent with "always nine digits or
none". The 1-to-8 digit cases had to be read out of the formatter, and are now
pinned by generated vectors (`ts_one_digit`, `ts_two_digits`,
`ts_milliseconds`) that put the reference's actual output in the fixture file.

This is worth dwelling on as a porting hazard. An implementation that always
emits nine digits passes every test the reference ships, and still produces a
JSON envelope that differs from the reference's for any timestamp whose
nanosecond component ends in a zero — which is *every* timestamp a JavaScript
client produces, since `Date.now()` is millisecond-precision and leaves the low
six digits zero.

Because `recipient` is always truncated to whole seconds, it always takes case
1 and never carries a fractional part.

Parsing is more permissive than formatting: offsets are accepted and normalized
to UTC (`defuse-time/src/lib.rs:303-320`), so `2026-06-25T09:53:42.123456789-04:00`
and `2026-06-25T13:53:42.123456789Z` parse to the same instant. This package
matches that on the parse side and always emits the `Z` form.

## Path orientation: the `rev_path` trap

**Status:** verified. The single most consequential porting decision here.

The spec states one orientation for `path`, bottom-up — direct parent first,
top-level resolver last — and applies it to both the `w_resolve_auth` argument
and the signed `OffchainMessage.path`, which contracts compare for plain
equality (`nep-0641.md:214`). Its own pseudo-code descends by *prepending*:

```text
sub_path = [account] + path             # prepend parent ID (bottom-up)
```

— `nep-0641.md:410`

The Rust reference uses the **opposite internal convention**. It stores the
path top-level-first, names it `rev_path`, and descends by *appending*:

```rust
rev_path.push(account_id);              // resolver/mod.rs:219
```

It then reverses at the two boundaries where orientation becomes observable —
serialization:

```rust
#[serde_as(as = "Reversed")]
#[serde(rename = "path")]
pub rev_path: &'a [AccountId],          // client.rs:22-24
```

and signed-path comparison:

```rust
if !auth.msg.path.iter().eq(rev_path.iter().rev()) {   // resolver/access_keys.rs:39
```

Both approaches emit identical bytes. The NEP explicitly permits either:
"Resolvers may keep the path top-down internally for cheap appends and reverse
on serialization" (`nep-0641.md:87`).

**Why this is a trap.** The field is named `path` in the type and `rev_path` in
the resolver, and they hold opposite orientations. A port that follows the Rust
resolver's structure while naming its variable `path` — the obvious thing to do
— emits a reversed path. Nothing catches it: the JSON is well-formed, the types
are right, the contract simply reports an invalid path or an invalid signature.
Worse, it is invisible at depth 0 and 1, where a path of length 0 or 1 is its
own reverse. **The first failing case is depth 2**, which is exactly the case a
test suite is least likely to cover.

**Decision:** use the spec's bottom-up orientation everywhere — in the type, in
memory, and on the wire — and descend by prepending (`[account, ...path]`).
There is no reversal anywhere in this package, so there is no reversal to
misplace. The cost is allocating a new array per descent instead of pushing;
paths are bounded by the depth cap and are typically length 0 to 2, so this is
irrelevant in practice. The Rust reference's choice makes sense in Rust, where
`Vec::push` avoids a reallocation on a hot path; that trade-off does not carry
over.

## A JavaScript-specific hazard: `u64` and `number`

**Status:** verified. Not a spec issue at all — a porting trap specific to
JavaScript, recorded here because anyone else porting NEP-641 to JavaScript
will hit it.

The `borsh` npm package accepts a plain `number` wherever the schema says
`u64`, and converts it without complaint:

```js
serialize("u64", 1785914880123456789n)  // 15cdd70c1fd8c818  — correct
serialize("u64",  1785914880123456789)  // 00cdd70c1fd8c818  — silently wrong
```

The two differ in the first byte. The `number` literal has already been rounded
to the nearest double before the encoder ever sees it, so what gets encoded is
a different instant, and the result is a perfectly well-formed message with a
plausible-looking canonical hash that no contract will ever accept.

Every realistic nanosecond timestamp is past `Number.MAX_SAFE_INTEGER`
(9007199254740991, about 1970-04-15 in nanoseconds), so this is not an edge
case — it is what happens to any implementation that reaches for `number`
first.

This package types `timestamp` as `bigint`, which stops it at compile time for
TypeScript callers, and additionally checks the runtime type when serializing,
since JavaScript callers get no such protection. The check lives in
`src/codec/schema.ts`.

## Findings recorded for later stages

**Status:** read from source, not yet exercised by code here. Recorded now so
they are not rediscovered later; each will be confirmed against generated
vectors when its stage lands.

### NEP-413 prehash and prefix tag

`SHA-256(borsh((u32 tag, Nep413Payload)))` where the tag is `2147484061`
= 2³¹ + 413 (`intents/crates/signatures/nep413/src/lib.rs:30-38`, asserted at
`:52`). The tuple's `u32` is written little-endian ahead of the payload fields.
Matches `nep-0641.md:325`.

### `nonce` is dual-represented, exactly like `timestamp`

Raw 32 bytes in Borsh, **base64** in JSON
(`serde_with::base64::Base64`, `nep413/src/lib.rs:74`). The spec describes
`nonce` as "the canonical hash of `msg`" (`nep-0641.md:330`) without stating
the JSON encoding anywhere. A reader guessing hex — reasonable, since the spec
writes hashes as hex — produces a blob no resolver will parse.

### `AccessKeySchema` always emits `extra`

`#[serde(tag = "schema", content = "extra")]` (`access_keys.rs:73-78`) is
serde's adjacently-tagged representation, which emits the content field
unconditionally. With no callback URL the wire form is therefore
`{"schema":"nep413","extra":{}}`, not `{"schema":"nep413"}`. The spec shows
only the populated form (`nep-0641.md:320`). To be confirmed empirically in
stage 2 rather than assumed.

### Key and signature sizes

| Type | Bytes | Source |
| ---- | ----: | ------ |
| ed25519 public key | 32 | `crypto/src/ed25519.rs:95-98` |
| ed25519 signature | 64 | `crypto/src/ed25519.rs:173-176` |
| secp256k1 public key | 64 | `crypto/src/secp256k1.rs:188-191` |
| secp256k1 recoverable signature | 65 | `crypto/src/secp256k1.rs:273-276` |

The secp256k1 public key is **uncompressed with the leading `0x04` stripped**,
which is NEAR's convention and not the SEC1 default — 64 bytes, not 65. The
signature is recoverable, so 65 bytes including the recovery id. Wire form for
both is `"<curve>:<base58>"` with exact-length checking
(`access_keys.rs:193-210`, `:253-270`).

### The `max_depth` / `max_sub_auths` coupling

`with_max_depth` asserts `max_depth <= max_sub_auths` and panics otherwise
(`resolver/mod.rs:109-113`), making the two builder setters order-dependent:
calling `with_max_depth` before `with_max_sub_authorizations` panics regardless
of the values. The spec describes the two caps
(`nep-0641.md:375`) with no coupling between them.

The constraint is sound — depth cannot exceed the total count, since each level
of depth consumes at least one sub-authorization — but expressing it as an
order-dependent assertion is a Rust builder-pattern artefact, not part of the
standard. This package takes a single validated options object instead, so the
constraint holds without an ordering rule.

Both caps default to **zero**, permitting top-level authorizations only
(`resolver/mod.rs:47-48`), matching `nep-0641.md:128`. Recursion is opt-in.

### Error precedence when both interpretations fail

The access-key error surfaces only when the blob parsed as an
`AccessKeyAuthorization` *and* then failed a key check. A JSON parse failure
becomes `ResolveErrorKind::JSON`, not `::AccessKey`, and so falls through to
the contract error (`resolver/mod.rs:331-336`). Matches `nep-0641.md:361`.

This is the right behaviour and worth stating: a blob that was never meant to
be an access-key authorization should not produce a confusing access-key error
message.

---

## Summary of disagreements

| # | Topic | Spec | Rust | Taken | Verified |
| - | ----- | ---- | ---- | ----- | -------- |
| 1 | Internal `path` orientation | bottom-up, prepend (`:410`) | top-level-first, reverse on serialize (`client.rs:22-24`) | **Spec.** Wire bytes identical; no reversal to misplace. | by vector |
| 2 | Pre-epoch timestamps | unmentioned | unrepresentable (`u64`) | **Rust.** Reject with a typed error. | by source |
| 3 | `extra` with no callback URL | populated form only (`:320`) | always emitted | **Rust.** | stage 2 |
| 4 | `max_depth` / `max_sub_auths` | independent (`:375`) | order-dependent assertion (`resolver/mod.rs:109-113`) | **Rust's constraint**, expressed as a validated options object. | stage 3 |
| 5 | `nonce` JSON encoding | unstated (`:330`) | base64 (`nep413/src/lib.rs:74`) | **Rust.** | stage 2 |
| 6 | `path` in Borsh | ambiguous (`:235`) | always encoded | **Rust.** | by vector |
| 7 | Subsecond rendering | unmentioned | trailing zeros stripped | **Rust.** | by vector |

None of these are errors in the NEP. Items 1 and 4 are implementation freedoms
the spec grants or does not constrain; the rest are details that only become
visible at the byte level, which is precisely what a reference implementation
is for.

If the NEP were to be revised, the three worth a sentence each are 6, 7 and 2 —
whether `path` is encoded when empty, how subsecond digits are rendered, and
what range a timestamp may take. All three are decisions an implementer must
get exactly right, and all three are currently discoverable only by reading
Rust.

[nep641]: https://github.com/near/NEPs/blob/master/neps/nep-0641.md
