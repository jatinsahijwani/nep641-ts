//! Creates the testnet accounts the resolver fixtures are recorded against and
//! signs their authorization blobs.
//!
//! Writes to a public chain. Run by hand, never by the test suite. See
//! `README.md` in this directory.
//!
//! Private keys live in `.keystore/`, which is gitignored, and nowhere else.
//! What leaves it is `scenarios.json`: account IDs and signed blobs.

use std::{collections::BTreeMap, env, error::Error, fs, path::PathBuf, time::Duration};

use defuse_nep641::{
    OffchainMessage, Timestamp,
    access_keys::{AccessKeyAuthorization, AccessKeySchema, PublicKey, Signature},
};
use near_kit::{
    AccessKey, AccessKeyPermission, AccountId, Action, AddKeyAction, Final, FunctionCallPermission,
    GasKeyInfo, InMemorySigner, Near, NearToken, SecretKey, SigningKey,
};
use serde::{Deserialize, Serialize};

type Result<T, E = Box<dyn Error>> = std::result::Result<T, E>;

const RPC: &str = "https://rpc.testnet.fastnear.com";
const FAUCET: &str = "https://helper.testnet.near.org/account";
const PAYLOAD: &str = "Hello, Near!";

#[derive(Serialize, Deserialize)]
struct Keystore {
    account_id: AccountId,
    /// By role. See `ROLES`.
    keys: BTreeMap<String, String>,
}

/// `master` is the only key the faucet knows about. `absent` is never added to
/// any account, and nothing is ever sent to the account `implicit` derives.
const ROLES: [&str; 8] = [
    "master",
    "full",
    "function-call",
    "gas-full",
    "gas-function-call",
    "rotated",
    "absent",
    "implicit",
];

impl Keystore {
    fn path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(".keystore/keys.json")
    }

    fn load() -> Result<Self> {
        Ok(serde_json::from_slice(&fs::read(Self::path())?)?)
    }

    fn create(account_id: AccountId) -> Result<Self> {
        let path = Self::path();
        if path.exists() {
            return Err(format!("{} already exists", path.display()).into());
        }
        let keystore = Self {
            account_id,
            keys: ROLES
                .iter()
                .map(|role| (role.to_string(), SecretKey::generate_ed25519().to_string()))
                .collect(),
        };
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(path, serde_json::to_vec_pretty(&keystore)?)?;
        Ok(keystore)
    }

    fn key(&self, role: &str) -> SecretKey {
        self.keys[role].parse().expect("corrupt keystore")
    }

    fn relay_id(&self) -> AccountId {
        format!("relay.{}", self.account_id).parse().unwrap()
    }

    fn contract_id(&self) -> AccountId {
        format!("contract.{}", self.account_id).parse().unwrap()
    }

    fn implicit_id(&self) -> AccountId {
        use near_kit::Signer;
        InMemorySigner::implicit(self.key("implicit"))
            .account_id()
            .clone()
    }

    fn client(&self, account_id: &AccountId) -> Result<Near> {
        Ok(Near::custom(RPC, "testnet")
            .signer(InMemorySigner::from_secret_key(
                account_id.clone(),
                self.key("master"),
            )?)
            .build())
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    match env::args().skip(1).collect::<Vec<_>>().as_slice() {
        [cmd, account_id] if cmd == "faucet" => faucet(account_id.parse()?).await,
        [cmd] if cmd == "keys" => keys().await,
        [cmd, wasm] if cmd == "deploy" => deploy(fs::read(wasm)?).await,
        [cmd, wasm] if cmd == "redeploy" => redeploy(fs::read(wasm)?).await,
        [cmd] if cmd == "sign" => sign().await,
        [cmd] if cmd == "rotate" => rotate().await,
        [cmd, wasm] if cmd == "relay" => relay(fs::read(wasm)?).await,
        [cmd] if cmd == "sign-nested" => sign_nested().await,
        _ => Err(
            "usage: faucet <account_id> | keys | deploy <wasm> | redeploy <wasm> | \
             sign | rotate | relay <wasm> | sign-nested"
                .into(),
        ),
    }
}

/// Create the account. Its keystore is written first, so a key is never lost.
async fn faucet(account_id: AccountId) -> Result<()> {
    let keystore = Keystore::create(account_id)?;
    let response = reqwest::Client::new()
        .post(FAUCET)
        .json(&serde_json::json!({
            "newAccountId": keystore.account_id,
            "newAccountPublicKey": keystore.key("master").public_key().to_string(),
        }))
        .send()
        .await?;
    println!("{} {}", response.status(), response.text().await?);
    Ok(())
}

/// Add one key of every permission to the account.
async fn keys() -> Result<()> {
    let keystore = Keystore::load()?;
    let near = keystore.client(&keystore.account_id)?;

    let function_call = || FunctionCallPermission {
        allowance: None,
        receiver_id: keystore.contract_id(),
        method_names: vec![],
    };
    let gas = || GasKeyInfo {
        balance: NearToken::ZERO,
        num_nonces: 1,
    };

    for (role, permission) in [
        ("full", AccessKeyPermission::FullAccess),
        ("rotated", AccessKeyPermission::FullAccess),
        (
            "function-call",
            AccessKeyPermission::FunctionCall(function_call()),
        ),
        ("gas-full", AccessKeyPermission::GasKeyFullAccess(gas())),
        (
            "gas-function-call",
            AccessKeyPermission::GasKeyFunctionCall(gas(), function_call()),
        ),
    ] {
        near.transaction(&keystore.account_id)
            .add_action(Action::AddKey(AddKeyAction {
                public_key: keystore.key(role).public_key(),
                access_key: AccessKey {
                    nonce: 0,
                    permission,
                },
            }))
            .wait_until::<Final>()
            .await?
            .result()?;
        println!("added {role}");
    }
    Ok(())
}

/// Put the contract on a subaccount, so that the account itself has none. The
/// `full` key is added there too: precedence needs a key and a contract on the
/// same account.
async fn deploy(wasm: Vec<u8>) -> Result<()> {
    let keystore = Keystore::load()?;
    keystore
        .client(&keystore.account_id)?
        .transaction(keystore.contract_id())
        .create_account()
        .transfer(NearToken::from_near(3))
        .add_full_access_key(keystore.key("master").public_key())
        .add_full_access_key(keystore.key("full").public_key())
        .deploy(wasm)
        .wait_until::<Final>()
        .await?
        .result()?;
    println!("deployed to {}", keystore.contract_id());
    Ok(())
}

async fn redeploy(wasm: Vec<u8>) -> Result<()> {
    let keystore = Keystore::load()?;
    keystore
        .client(&keystore.contract_id())?
        .deploy(wasm)
        .wait_until::<Final>()
        .await?
        .result()?;
    println!("redeployed to {}", keystore.contract_id());
    Ok(())
}

/// The second contract account's own key, kept apart from `keys.json` so that
/// file never changes after it is created.
#[derive(Serialize, Deserialize)]
struct RelayKey {
    account_id: AccountId,
    key: String,
}

impl RelayKey {
    fn path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(".keystore/relay.json")
    }
}

/// A second account running the same contract. Recursion needs two: a path
/// made of one account repeated reads the same in both orientations.
async fn relay(wasm: Vec<u8>) -> Result<()> {
    let keystore = Keystore::load()?;
    let path = RelayKey::path();
    if path.exists() {
        return Err(format!("{} already exists", path.display()).into());
    }
    let key = SecretKey::generate_ed25519();
    let relay = RelayKey {
        account_id: keystore.relay_id(),
        key: key.to_string(),
    };
    // Written before the account exists, so the key is never lost.
    fs::write(&path, serde_json::to_vec_pretty(&relay)?)?;

    keystore
        .client(&keystore.account_id)?
        .transaction(keystore.relay_id())
        .create_account()
        .transfer(NearToken::from_near(3))
        .add_full_access_key(key.public_key())
        .deploy(wasm)
        .wait_until::<Final>()
        .await?
        .result()?;
    println!("deployed to {}", keystore.relay_id());
    Ok(())
}

/// Delete the `rotated` key. Its blob stays correctly signed.
async fn rotate() -> Result<()> {
    let keystore = Keystore::load()?;
    keystore
        .client(&keystore.account_id)?
        .delete_key(keystore.key("rotated").public_key())
        .wait_until::<Final>()
        .await?
        .result()?;
    println!("deleted rotated");
    Ok(())
}

#[derive(Serialize)]
struct Scenario {
    name: &'static str,
    note: &'static str,
    account_id: AccountId,
    authorization: String,
}

struct Blob<'a> {
    role: &'a str,
    msg: OffchainMessage,
}

async fn sign() -> Result<()> {
    let keystore = Keystore::load()?;
    let account = keystore.account_id.clone();
    let contract = keystore.contract_id();
    let implicit = keystore.implicit_id();
    let missing: AccountId = format!("missing.{account}").parse()?;

    // A minute early, as the NEP advises and the reference's own test does
    // (`resolver/access_keys.rs:168`).
    let now = Timestamp::now() - Duration::from_secs(60);
    let msg = |signer_id: &AccountId| OffchainMessage {
        chain_id: "testnet".to_string(),
        signer_id: signer_id.clone(),
        path: vec![],
        timestamp: now,
        payload: PAYLOAD.to_string(),
    };
    let full = || Blob {
        role: "full",
        msg: msg(&account),
    };

    let mut scenarios = Vec::new();
    let mut add = |name, note, account_id: &AccountId, authorization: String| {
        scenarios.push(Scenario {
            name,
            note,
            account_id: account_id.clone(),
            authorization,
        });
    };

    // Access keys.
    let full_blob = sign_blob(&keystore, full()).await?;
    add(
        "full-access-key",
        "a FullAccess key on an account with no contract",
        &account,
        full_blob.clone(),
    );
    for (name, note, role) in [
        (
            "gas-key-full-access",
            "a gas key with full access qualifies",
            "gas-full",
        ),
        (
            "function-call-key",
            "a function-call key does not",
            "function-call",
        ),
        (
            "gas-key-function-call",
            "nor does a function-call gas key",
            "gas-function-call",
        ),
        (
            "key-absent",
            "the account exists and never had this key",
            "absent",
        ),
        (
            "key-before-rotation",
            "recorded before the key was deleted",
            "rotated",
        ),
        (
            "key-after-rotation",
            "the same blob, recorded after",
            "rotated",
        ),
    ] {
        let blob = sign_blob(
            &keystore,
            Blob {
                role,
                msg: msg(&account),
            },
        )
        .await?;
        add(name, note, &account, blob);
    }

    // Accounts that do not exist.
    let blob = sign_blob(
        &keystore,
        Blob {
            role: "implicit",
            msg: msg(&implicit),
        },
    )
    .await?;
    add(
        "implicit-account",
        "does not exist, and is the one this key derives",
        &implicit,
        blob,
    );
    let blob = sign_blob(
        &keystore,
        Blob {
            role: "absent",
            msg: msg(&implicit),
        },
    )
    .await?;
    add(
        "implicit-account-of-another-key",
        "does not exist, and is derived from a different key",
        &implicit,
        blob,
    );
    let blob = sign_blob(
        &keystore,
        Blob {
            role: "full",
            msg: msg(&missing),
        },
    )
    .await?;
    add(
        "account-not-found",
        "a named account that does not exist",
        &missing,
        blob,
    );

    // Checks on the message itself.
    add(
        "signer-id-mismatch",
        "a valid blob, presented for another account",
        &contract,
        full_blob.clone(),
    );
    let mut blob = full();
    blob.msg.chain_id = "mainnet".to_string();
    add(
        "chain-id-mismatch",
        "signed for mainnet",
        &account,
        sign_blob(&keystore, blob).await?,
    );
    let mut blob = full();
    blob.msg.path = vec![contract.clone()];
    add(
        "path-mismatch",
        "signed as a sub-authorization",
        &account,
        sign_blob(&keystore, blob).await?,
    );
    let mut blob = full();
    blob.msg.timestamp = now + Duration::from_secs(60 * 60 * 24 * 365 * 10);
    add(
        "timestamp-in-future",
        "signed ten years from now",
        &account,
        sign_blob(&keystore, blob).await?,
    );
    let tampered = full_blob.replace(PAYLOAD, "Goodbye, Near!");
    add(
        "invalid-signature",
        "the payload was changed after signing",
        &account,
        tampered,
    );

    // Contracts.
    add(
        "no-contract",
        "the account has no contract",
        &account,
        "leaf x".to_string(),
    );
    add(
        "no-account",
        "the account does not exist",
        &missing,
        "leaf x".to_string(),
    );
    add(
        "no-method",
        "the contract has no w_resolve_auth",
        &"wrap.testnet".parse()?,
        "leaf x".to_string(),
    );
    for (name, note, blob) in [
        (
            "contract-leaf",
            "the contract authorizes the payload",
            "leaf Hello, \"Near\"!\n\u{1F44B}",
        ),
        (
            "contract-pending",
            "it asks for a sub-authorization",
            "pending Hello, Near!",
        ),
        (
            "contract-panic",
            "it panics, with quotes and a line break",
            "reject",
        ),
        (
            "contract-malformed",
            "it returns something else",
            "malformed",
        ),
        ("contract-out-of-gas", "it never finishes", "burn"),
        (
            "contract-trap",
            "it executes an illegal instruction",
            "trap",
        ),
    ] {
        add(name, note, &contract, blob.to_string());
    }

    // Both at once, on an account with a key and a contract.
    let blob = sign_blob(
        &keystore,
        Blob {
            role: "full",
            msg: msg(&contract),
        },
    )
    .await?;
    add(
        "key-over-contract",
        "the key is good and the contract panics",
        &contract,
        blob,
    );
    let blob = sign_blob(
        &keystore,
        Blob {
            role: "absent",
            msg: msg(&contract),
        },
    )
    .await?;
    add(
        "both-fail",
        "the key is absent and the contract panics",
        &contract,
        blob,
    );

    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("scenarios.json");
    fs::write(path, serde_json::to_string_pretty(&scenarios)? + "\n")?;
    println!("signed {} scenarios", scenarios.len());
    Ok(())
}

/// As the reference's own test does it (`resolver/access_keys.rs:172-179`).
async fn sign_blob(keystore: &Keystore, Blob { role, msg }: Blob<'_>) -> Result<String> {
    let signed = SigningKey::new(keystore.key(role))
        .sign_nep413(&msg.signer_id, &msg.clone().into())
        .await?;

    let auth = AccessKeyAuthorization {
        msg,
        via: AccessKeySchema::Nep413 { callback_url: None },
        access_key: PublicKey::from_kit(signed.public_key).expect("unsupported curve"),
        signature: Signature::from_kit(signed.signature).expect("unsupported curve"),
    };
    assert!(auth.verify());
    Ok(auth.into())
}

/// One graph to record: the top-level request a resolver is given.
#[derive(Serialize)]
struct Graph {
    name: &'static str,
    note: &'static str,
    account_id: AccountId,
    authorization: String,
}

/// One resolution to compare: a graph, the caps it is resolved with, and, for
/// a derived verdict, the one recorded answer that is replaced.
#[derive(Serialize)]
struct Verdict {
    name: &'static str,
    graph: &'static str,
    max_depth: usize,
    max_sub_authorizations: usize,
    /// Null for a verdict over recorded answers only.
    derived: Option<Derived>,
}

/// Replaces the answer to `method` for `account_id`. Never recorded: testnet
/// cannot be made to fail on demand.
#[derive(Serialize)]
struct Derived {
    note: &'static str,
    method: &'static str,
    account_id: AccountId,
    status: u16,
    body: &'static str,
}

#[derive(Serialize)]
struct NestedScenarios {
    graphs: Vec<Graph>,
    verdicts: Vec<Verdict>,
}

/// `raw` with the reply built by serde.
fn raw(value: serde_json::Value) -> String {
    format!("raw {value}")
}

fn entry(account_id: &AccountId, authorization: &str, expect: &str) -> serde_json::Value {
    serde_json::json!({
        "account_id": account_id,
        "authorization": authorization,
        "expect": expect,
    })
}

fn asks(payload: &str, pending: Vec<serde_json::Value>) -> String {
    raw(serde_json::json!({ "payload": payload, "pending": pending }))
}

/// `raw` with one pending entry whose `payload` and `expect` are given as JSON
/// text, so their exact bytes are chosen here and not by a serializer.
fn asks_verbatim(
    payload: &str,
    account_id: &AccountId,
    authorization: &str,
    expect: &str,
) -> String {
    format!(
        r#"raw {{"payload":{payload},"pending":[{{"account_id":{},"authorization":{},"expect":{expect}}}]}}"#,
        serde_json::to_string(account_id).unwrap(),
        serde_json::to_string(authorization).unwrap(),
    )
}

/// Graphs for recursive resolution. R is `contract.*`, S is `relay.*`, both
/// running the fixture contract; K is the account itself, with a full-access
/// key and no contract.
async fn sign_nested() -> Result<()> {
    let keystore = Keystore::load()?;
    let k = keystore.account_id.clone();
    let r = keystore.contract_id();
    let s = keystore.relay_id();
    let now = Timestamp::now() - Duration::from_secs(60);

    // The `full` key, signing for K at the given bottom-up path.
    let key_blob = async |path: Vec<AccountId>, payload: &str| {
        sign_blob(
            &keystore,
            Blob {
                role: "full",
                msg: OffchainMessage {
                    chain_id: "testnet".to_string(),
                    signer_id: k.clone(),
                    path,
                    timestamp: now,
                    payload: payload.to_string(),
                },
            },
        )
        .await
    };
    let p = PAYLOAD;
    let leaf = format!("leaf {p}");
    let mut graphs = Vec::new();
    let mut add = |name, note, account_id: &AccountId, authorization: String| {
        graphs.push(Graph {
            name,
            note,
            account_id: account_id.clone(),
            authorization,
        });
    };

    // Depth and path orientation.
    add(
        "depth-1-key",
        "R asks K, which signs with path [R]",
        &r,
        asks(p, vec![entry(&k, &key_blob(vec![r.clone()], p).await?, p)]),
    );
    let to_k = key_blob(vec![s.clone(), r.clone()], p).await?;
    add(
        "depth-2-path",
        "R asks S, S asks K, which signs with path [S, R]",
        &r,
        asks(p, vec![entry(&s, &asks(p, vec![entry(&k, &to_k, p)]), p)]),
    );
    let reversed = key_blob(vec![r.clone(), s.clone()], p).await?;
    add(
        "depth-2-reversed-path",
        "as depth-2-path, but K signed the path top-level first, [R, S]",
        &r,
        asks(
            p,
            vec![entry(&s, &asks(p, vec![entry(&k, &reversed, p)]), p)],
        ),
    );
    let to_k = key_blob(vec![s.clone(), s.clone(), r.clone()], p).await?;
    let s2 = asks(p, vec![entry(&k, &to_k, p)]);
    let s1 = asks(p, vec![entry(&s, &s2, p)]);
    add(
        "chain-3",
        "R asks S, S asks S, S asks K, which signs with path [S, S, R]",
        &r,
        asks(p, vec![entry(&s, &s1, p)]),
    );

    // Count.
    add(
        "fan-3",
        "R asks three at once: S, S again with the same blob, and K",
        &r,
        asks(
            p,
            vec![
                entry(&s, &leaf, p),
                entry(&s, &leaf, p),
                entry(&k, &key_blob(vec![r.clone()], p).await?, p),
            ],
        ),
    );

    // `expect`.
    add(
        "expect-mismatch",
        "R expects a different payload from the one S authorizes",
        &r,
        asks(p, vec![entry(&s, &leaf, "Hello, Near?")]),
    );
    add(
        "expect-escaped",
        "expect is written with a \\u escape, S returns the same character as raw UTF-8",
        &r,
        asks_verbatim(
            r#""café""#,
            &s,
            r#"raw {"payload":"café"}"#,
            r#""caf\u00e9""#,
        ),
    );
    add(
        "expect-nfd",
        "expect is precomposed U+00E9, S returns e followed by combining U+0301, both raw UTF-8",
        &r,
        asks_verbatim(
            "\"caf\u{e9}\"",
            &s,
            "raw {\"payload\":\"cafe\u{301}\"}",
            "\"caf\u{e9}\"",
        ),
    );
    add(
        "expect-json-whitespace",
        "expect is {\"a\":1}, S returns {\"a\": 1}: the same JSON value, different text",
        &r,
        asks(
            "{\"a\":1}",
            vec![entry(
                &s,
                &raw(serde_json::json!({ "payload": "{\"a\": 1}" })),
                "{\"a\":1}",
            )],
        ),
    );
    add(
        "expect-astral",
        "expect is an escaped surrogate pair, S returns the same character as raw UTF-8",
        &r,
        asks_verbatim(
            "\"\u{1F600}\"",
            &s,
            "raw {\"payload\":\"\u{1F600}\"}",
            r#""\ud83d\ude00""#,
        ),
    );
    add(
        "expect-key-leaf",
        "expect is written with a \\u escape, K's signed payload has the raw character",
        &r,
        asks_verbatim(
            r#""café""#,
            &k,
            &key_blob(vec![r.clone()], "café").await?,
            r#""caf\u00e9""#,
        ),
    );

    // Siblings, and failures below the top level.
    add(
        "siblings",
        "R asks K and S at once, and both authorize",
        &r,
        asks(
            p,
            vec![
                entry(&k, &key_blob(vec![r.clone()], p).await?, p),
                entry(&s, &leaf, p),
            ],
        ),
    );
    let tampered = key_blob(vec![r.clone()], p)
        .await?
        .replace(PAYLOAD, "Goodbye, Near!");
    add(
        "sub-both-failed",
        "R asks K with a blob changed after signing, and K has no contract",
        &r,
        asks(p, vec![entry(&k, &tampered, p)]),
    );
    add(
        "sub-contract-rejected",
        "R asks S, which panics",
        &r,
        asks(p, vec![entry(&s, "reject", p)]),
    );
    add("cycle", "R asks R, forever", &r, format!("cycle {p}"));

    let verdict = |name, graph, max_depth, max_sub_authorizations| Verdict {
        name,
        graph,
        max_depth,
        max_sub_authorizations,
        derived: None,
    };
    let unavailable = |note, method, account_id: &AccountId| Derived {
        note,
        method,
        account_id: account_id.clone(),
        status: 503,
        body: "Service Unavailable",
    };
    let verdicts = vec![
        verdict("depth-1-key", "depth-1-key", 1, 1),
        verdict("depth-2-path", "depth-2-path", 2, 2),
        verdict("depth-2-path-default-limits", "depth-2-path", 0, 0),
        verdict("depth-2-reversed-path", "depth-2-reversed-path", 2, 2),
        verdict("chain-3-at-depth-cap", "chain-3", 3, 3),
        verdict("chain-3-over-depth-cap", "chain-3", 2, 3),
        verdict("fan-3-at-count-cap", "fan-3", 1, 3),
        verdict("fan-3-over-count-cap", "fan-3", 1, 2),
        verdict("expect-mismatch", "expect-mismatch", 1, 1),
        verdict("expect-escaped", "expect-escaped", 1, 1),
        verdict("expect-nfd", "expect-nfd", 1, 1),
        verdict("expect-json-whitespace", "expect-json-whitespace", 1, 1),
        verdict("expect-astral", "expect-astral", 1, 1),
        verdict("expect-key-leaf", "expect-key-leaf", 1, 1),
        verdict("siblings", "siblings", 1, 2),
        Verdict {
            derived: Some(unavailable(
                "S's view call answers HTTP 503, K's key still authorizes",
                "EXPERIMENTAL_call_function",
                &s,
            )),
            ..verdict("siblings-relay-unavailable", "siblings", 1, 2)
        },
        Verdict {
            derived: Some(unavailable(
                "K's key lookup answers HTTP 503, S still authorizes",
                "EXPERIMENTAL_view_access_key",
                &k,
            )),
            ..verdict("siblings-key-lookup-unavailable", "siblings", 1, 2)
        },
        verdict("sub-both-failed", "sub-both-failed", 1, 1),
        verdict("sub-contract-rejected", "sub-contract-rejected", 1, 1),
        verdict("cycle-stopped-by-depth-cap", "cycle", 3, 3),
    ];

    let scenarios = NestedScenarios { graphs, verdicts };
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("nested-scenarios.json");
    fs::write(path, serde_json::to_string_pretty(&scenarios)? + "\n")?;
    println!(
        "signed {} graphs, {} verdicts",
        scenarios.graphs.len(),
        scenarios.verdicts.len()
    );
    Ok(())
}
