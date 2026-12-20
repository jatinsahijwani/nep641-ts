//! **Test fixture. Authorizes any payload. Do not use.**
//!
//! The smallest contract that answers `w_resolve_auth` in every way a resolver
//! has to handle. It exists to be recorded, and authorizes anything it is
//! asked to: **never deploy it to an account that matters.**
//!
//! The blob is a command, optionally followed by a space and an argument:
//!
//! | Blob | Answer |
//! | ---- | ------ |
//! | `leaf <payload>` | authorizes `<payload>` |
//! | `pending <payload>` | authorizes it if this same contract resolves `leaf <payload>` |
//! | `malformed` | JSON that is not an `AuthorizationResolution` |
//! | `burn` | loops until the gas runs out |
//! | `trap` | executes an illegal instruction |
//! | anything else | panics |

use near_sdk::{
    env, near,
    serde_json::{json, Value},
    AccountId,
};

#[near(contract_state)]
#[derive(Default)]
pub struct Contract {}

#[near]
impl Contract {
    pub fn w_resolve_auth(&self, path: Vec<AccountId>, authorization: String) -> Value {
        // Nothing here is signed, so there is nothing to compare the path with.
        let _ = path;

        let (command, payload) = authorization
            .split_once(' ')
            .unwrap_or((authorization.as_str(), ""));

        match command {
            "leaf" => json!({ "payload": payload }),
            "pending" => json!({
                "payload": payload,
                "pending": [{
                    "account_id": env::current_account_id(),
                    "authorization": format!("leaf {payload}"),
                    "expect": payload,
                }],
            }),
            "malformed" => json!({ "authorized": true }),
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
