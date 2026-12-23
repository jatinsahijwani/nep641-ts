//! The reference's own resolver, run live against testnet on the scenarios
//! `npm run live -- --list` prints. For the manual comparison described in
//! `tools/live/README.md`; nothing runs it automatically.
//!
//! Reads the scenario list on stdin and prints one verdict per scenario, in
//! the shape `npm run live -- --against` reads.
//!
//! The reference talks to the endpoint through a local proxy that waits out
//! rate limiting, as `npm run live` does in its transport. Without it a 429
//! during the key lookup is reported as the contract's error, because an RPC
//! error there falls through (`resolver/mod.rs:331-336`), and the verdict can
//! flip: an accepted authorization is refused as a contract panic.

use std::{
    error::Error,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::Duration,
};

use defuse_nep641::resolver::{AccessKeyError, ContractError, ResolveErrorKind, RpcResolver};
use near_kit::{AccountId, RpcClient};
use serde::{Deserialize, Serialize};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Deserialize)]
struct Scenario {
    name: String,
    account_id: AccountId,
    authorization: String,
    max_depth: usize,
    max_sub_authorizations: usize,
}

#[derive(Serialize)]
struct Verdict {
    name: String,
    payload: Option<String>,
    error: Option<&'static str>,
    /// The failing node, bottom-up, as `resolver-verdicts.json` has it.
    at: Option<At>,
}

#[derive(Serialize)]
struct At {
    account_id: AccountId,
    path: Vec<AccountId>,
}

fn variant(kind: &ResolveErrorKind) -> &'static str {
    match kind {
        ResolveErrorKind::AccessKey(err) => match err {
            AccessKeyError::FromTheFuture => "AccessKey::FromTheFuture",
            AccessKeyError::InvalidChainId => "AccessKey::InvalidChainId",
            AccessKeyError::InvalidPath => "AccessKey::InvalidPath",
            AccessKeyError::InvalidSignerId(_) => "AccessKey::InvalidSignerId",
            AccessKeyError::InvalidSignature => "AccessKey::InvalidSignature",
            AccessKeyError::NoFullAccess(_) => "AccessKey::NoFullAccess",
            _ => "AccessKey::Other",
        },
        ResolveErrorKind::Contract(err) => match err {
            ContractError::NoResolve => "Contract::NoResolve",
            ContractError::Panic(_) => "Contract::Panic",
            _ => "Contract::Other",
        },
        ResolveErrorKind::InvalidPayload { .. } => "InvalidPayload",
        ResolveErrorKind::JSON(_) => "JSON",
        ResolveErrorKind::MaxDepthExceeded(_) => "MaxDepthExceeded",
        ResolveErrorKind::Rpc(_) => "Rpc",
        ResolveErrorKind::TooManySubAuthorizations(_) => "TooManySubAuthorizations",
        _ => "Other",
    }
}

/// Forward every request to `endpoint`, retrying while it answers 429.
/// Returns the proxy's URL and the count of 429s waited out.
fn proxy(endpoint: String) -> Result<(String, Arc<AtomicUsize>)> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let url = format!("http://{}", listener.local_addr()?);
    let waited = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&waited);
    thread::spawn(move || {
        let client = reqwest::blocking::Client::new();
        for stream in listener.incoming() {
            let (client, endpoint, counter) =
                (client.clone(), endpoint.clone(), Arc::clone(&counter));
            thread::spawn(move || forward(stream.unwrap(), &client, &endpoint, &counter).unwrap());
        }
    });
    Ok((url, waited))
}

fn forward(
    mut stream: TcpStream,
    client: &reqwest::blocking::Client,
    endpoint: &str,
    waited: &AtomicUsize,
) -> Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut length = 0;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line)?;
        let line = line.trim().to_ascii_lowercase();
        if let Some(value) = line.strip_prefix("content-length:") {
            length = value.trim().parse()?;
        }
        if line.is_empty() {
            break;
        }
    }
    if length == 0 {
        return Ok(());
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    let (status, text) = loop {
        let response = client
            .post(endpoint)
            .header("content-type", "application/json")
            .body(body.clone())
            .send()?;
        if response.status().as_u16() == 429 {
            waited.fetch_add(1, Ordering::Relaxed);
            thread::sleep(Duration::from_secs(15));
            continue;
        }
        break (response.status().as_u16(), response.text()?);
    };
    write!(
        stream,
        "HTTP/1.1 {status} Forwarded\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{text}",
        text.len(),
    )?;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let endpoint = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "https://rpc.testnet.fastnear.com".to_string());
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let scenarios: Vec<Scenario> = serde_json::from_str(&input)?;

    let (url, waited) = proxy(endpoint)?;
    let base = RpcResolver::new(RpcClient::new(url)).await?;
    let mut verdicts = Vec::new();
    for scenario in scenarios {
        // In the one order that does not panic (`resolver/mod.rs:109-113`).
        let resolver = base
            .clone()
            .with_max_sub_authorizations(scenario.max_sub_authorizations)
            .with_max_depth(scenario.max_depth);
        tokio::time::sleep(Duration::from_millis(250)).await;
        let result = resolver
            .resolve_auth(scenario.account_id.clone(), &scenario.authorization)
            .await;
        let verdict = match result {
            Ok(payload) => Verdict {
                name: scenario.name,
                payload: Some(payload),
                error: None,
                at: None,
            },
            Err(err) => Verdict {
                name: scenario.name,
                payload: None,
                error: Some(variant(&err.kind)),
                at: Some(At {
                    account_id: err.account_id,
                    path: err.rev_path.into_iter().rev().collect(),
                }),
            },
        };
        eprintln!("{}", verdict.name);
        verdicts.push(verdict);
    }
    eprintln!(
        "waited out {} rate-limited answers",
        waited.load(Ordering::Relaxed)
    );
    println!("{}", serde_json::to_string_pretty(&verdicts)?);
    Ok(())
}
