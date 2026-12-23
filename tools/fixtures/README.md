# Testnet fixture recorder

Produces `test/fixtures/testnet/`: what a NEAR testnet node really answers to
each request a resolver makes. The test suite replays those files and never
touches the network. Nothing here runs as part of `npm test`.

| Piece | What it does |
| ----- | ------------ |
| `contract/` | A minimal contract that answers `w_resolve_auth` in every way a resolver has to handle |
| `src/main.rs` | Creates the accounts and keys, deploys the contract, signs the blobs |
| `scenarios.json` | Its output: one account ID and one blob per scenario |
| `nested-scenarios.json` | Its output for recursive resolution: the graphs, and the verdicts to compare over them |
| `record.ts` | Sends every request each scenario needs and saves the answers verbatim |

Blobs are signed the way the reference's own test signs them
(`resolver/access_keys.rs:164-179`), through the reference's types.

## Accounts

### `contract.nep641-fixtures.testnet`

**Test fixture. Authorizes any payload. The `cycle` command returns a
self-referential pending entry and will not terminate against a resolver
without caps. Do not use.**

It holds the contract in `contract/`, which accepts whatever it is asked to.
Its parent, `nep641-fixtures.testnet`, has the keys and no contract.

### `relay.nep641-fixtures.testnet`

**Test fixture. Authorizes any payload. The `cycle` command returns a
self-referential pending entry and will not terminate against a resolver
without caps. Do not use.**

The same contract, on a second account. Recursion needs two: a path that
repeats one account reads the same in both orientations, so it cannot show
which one a resolver used. Its key is in `.keystore/relay.json`, apart from the
others.

Both accounts return the warning above from a view method, `fixture_warning`.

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
| `nested.json` | Every request a resolver can make for each graph in `nested-scenarios.json`, all pinned to a single block |

Each response `body` is the exact text received. `shared` holds the requests
that do not depend on the scenario. One of them, the block requested by its own
hash, is sent only by the reference, which fetches the block a second time
(`resolver/access_keys.rs:54`).

A healthy node never answers for the wrong block, so there is no recording of
that. The tests derive one by changing only the block hash in a real response.

### Recursive resolution

`nested.json` keeps two numbers apart, and so should anything quoting it:

- `graphs_recorded`: how many graphs testnet answered for.
- `verdicts_defined`: how many resolutions are compared over them. There are
  more verdicts than graphs, because one graph is resolved under several caps:
  at a cap and over it are the same recording. Of those, `derived` verdicts
  replace one recorded answer with an HTTP 503 that testnet never gave. A
  node cannot be made to fail on demand, so a failing sibling is **derived,
  not recorded**, and each says which answer it replaces.

The requests are found by walking each graph in `record.ts`, one at a time and
with no caps, not by running the resolver under test. What gets recorded
therefore does not depend on the code it checks. If a resolver asks for
something the walk did not, the replay says so.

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

$setup relay $wasm
$setup sign-nested
npx tsx tools/fixtures/record.ts nested
```

`sign` and `sign-nested` write separate files. `sign` re-signs every 0.3.0
scenario with a new timestamp, so run it only when recording those again:
the committed recordings hold the blobs it wrote last time.

This writes to a public chain. The recordings cannot be reproduced exactly:
each run pins a new block, and nodes discard old ones after a few days.
