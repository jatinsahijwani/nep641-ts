# Testnet fixture recorder

Produces `test/fixtures/testnet/`: what a NEAR testnet node really answers to
each request a resolver makes. The test suite replays those files and never
touches the network. Nothing here runs as part of `npm test`.

| Piece | What it does |
| ----- | ------------ |
| `contract/` | A minimal contract that answers `w_resolve_auth` in every way a resolver has to handle |
| `src/main.rs` | Creates the accounts and keys, deploys the contract, signs the blobs |
| `scenarios.json` | Its output: one account ID and one blob per scenario |
| `record.ts` | Sends every request each scenario needs and saves the answers verbatim |

Blobs are signed the way the reference's own test signs them
(`resolver/access_keys.rs:164-179`), through the reference's types.

## Accounts

### `contract.nep641-fixtures.testnet`

**Test fixture. Authorizes any payload. Do not use.**

It holds the contract in `contract/`, which accepts whatever it is asked to.
Its parent, `nep641-fixtures.testnet`, has the keys and no contract.

## Keys

Private keys are generated into `.keystore/`, which is gitignored. The setup
tool reads keys from there and nowhere else: `near-kit` is built without its
default features, which include the system keychain and a reader for
`~/.near-credentials`. They are throwaway testnet keys, but a published one
would let anyone change the accounts under the next recording.

## The recordings

| File | Contents |
| ---- | -------- |
| `before-rotation.json` | Every scenario but one, all pinned to a single block |
| `after-rotation.json` | `key-after-rotation`, once the key was deleted |
| `errors.json` | Answers no scenario produces, and two from `query`, which the resolver does not use |

Each response `body` is the exact text received. `shared` holds the requests
that do not depend on the scenario. One of them, the block requested by its own
hash, is sent only by the reference, which fetches the block a second time
(`resolver/access_keys.rs:54`).

A healthy node never answers for the wrong block, so there is no recording of
that. The tests derive one by changing only the block hash in a real response.

## Recording again

Clone the reference first, as described in
[tools/vectors](../vectors/README.md#regenerating). Then, with an account name
nobody has taken:

```sh
cargo build --release --manifest-path tools/fixtures/Cargo.toml
(cd tools/fixtures/contract && cargo build --release)

setup=tools/fixtures/target/release/nep641-fixture-setup
wasm=tools/fixtures/contract/target/wasm32-unknown-unknown/release/nep641_fixture_contract.wasm

$setup faucet <name>.testnet
$setup keys
$setup deploy $wasm
$setup sign
npx tsx tools/fixtures/record.ts before-rotation
$setup rotate
npx tsx tools/fixtures/record.ts after-rotation
npx tsx tools/fixtures/record.ts errors
```

This writes to a public chain. The recordings cannot be reproduced exactly:
each run pins a new block, and nodes discard old ones after a few days.
