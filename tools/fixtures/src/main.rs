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
        _ => Err(
            "usage: faucet <account_id> | keys | deploy <wasm> | redeploy <wasm> | sign | rotate"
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
