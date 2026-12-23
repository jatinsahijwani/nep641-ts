//! **Test fixture. Authorizes any payload. The `cycle` command returns a
//! self-referential pending entry and will not terminate against a resolver
//! without caps. Do not use.**
//!
//! The smallest contract that answers `w_resolve_auth` in every way a resolver
//! has to handle. It exists to be recorded, and authorizes anything it is
//! asked to: **never deploy it to an account that matters.** The same text is
//! returned on chain by `fixture_warning`.
//!
//! The blob is a command, optionally followed by a space and an argument:
//!
//! | Blob | Answer |
//! | ---- | ------ |
//! | `leaf <payload>` | authorizes `<payload>` |
//! | `pending <payload>` | authorizes it if this same contract resolves `leaf <payload>` |
//! | `raw <json>` | returns `<json>` byte for byte, so the caller chooses the exact bytes, escapes included |
//! | `cycle <payload>` | authorizes it if this same contract resolves `cycle <payload>`: a cycle only a cap can end |
//! | `malformed` | JSON that is not an `AuthorizationResolution` |
//! | `burn` | loops until the gas runs out |
//! | `trap` | executes an illegal instruction |
//! | anything else | panics |

use near_sdk::{
    env, near,
    serde_json::{self, json, Value},
    AccountId,
};

const WARNING: &str = "Test fixture. Authorizes any payload. The `cycle` command returns a \
    self-referential pending entry and will not terminate against a resolver without caps. \
    Do not use.";

#[near(contract_state)]
#[derive(Default)]
pub struct Contract {}

/// Returned as the SDK would return a `Value`, so that the commands that
/// predate `raw` answer with exactly the bytes they always did.
fn reply(value: Value) {
    env::value_return(&serde_json::to_vec(&value).unwrap());
}

/// A pending entry that asks this same contract to resolve `authorization`.
fn ask_self(payload: &str, authorization: String) -> Value {
    json!({
        "payload": payload,
        "pending": [{
            "account_id": env::current_account_id(),
            "authorization": authorization,
            "expect": payload,
        }],
    })
}

#[near]
impl Contract {
    pub fn fixture_warning(&self) -> String {
        WARNING.to_string()
    }

    pub fn w_resolve_auth(&self, path: Vec<AccountId>, authorization: String) {
        // Nothing here is signed, so there is nothing to compare the path with.
        let _ = path;

        let (command, payload) = authorization
            .split_once(' ')
            .unwrap_or((authorization.as_str(), ""));

        match command {
            "leaf" => reply(json!({ "payload": payload })),
            "pending" => reply(ask_self(payload, format!("leaf {payload}"))),
            "cycle" => reply(ask_self(payload, format!("cycle {payload}"))),
            "raw" => env::value_return(payload.as_bytes()),
            "malformed" => reply(json!({ "authorized": true })),
            "burn" => loop {
                env::sha256_array(authorization.as_bytes());
            },
            #[cfg(target_arch = "wasm32")]
            "trap" => core::arch::wasm32::unreachable(),
            // Quotes and a line break on purpose: they show whether an RPC
            // field carries the message itself or an escaped copy of it.
            _ => env::panic_str(&format!(
                "unknown command \"{command}\"\nnothing authorized"
            )),
        }
    }
}
