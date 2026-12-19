//! Generates `test/fixtures/resolver-verdicts.json`: what the reference's
//! `RpcResolver` makes of the recorded testnet responses.
//!
//! The recordings are served on localhost to the real resolver, through its
//! real RPC client. So both implementations judge the same bytes, and nothing
//! here needs the network.
//!
//! See `README.md` in this directory for how to run it.

use std::{
    error::Error,
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::Arc,
    thread,
};

use defuse_nep641::resolver::{AccessKeyError, ContractError, ResolveErrorKind, RpcResolver};
use near_kit::{AccountId, CryptoHash, RpcClient};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const LOOKUP: &str = "EXPERIMENTAL_view_access_key";

#[derive(Deserialize)]
struct Session {
    shared: Vec<Exchange>,
    scenarios: Vec<Scenario>,
}

#[derive(Deserialize)]
struct Scenario {
    name: String,
    account_id: AccountId,
    authorization: String,
    exchanges: Vec<Exchange>,
}

#[derive(Deserialize, Clone)]
struct Exchange {
    request: Request,
    status: u16,
    body: String,
}

#[derive(Deserialize, Clone)]
struct Request {
    method: String,
    params: Value,
}

#[derive(Serialize)]
struct Verdict {
    name: String,
    /// The resolved payload, or null if the reference refused.
    payload: Option<String>,
    /// The variant of the reference's error.
    error: Option<&'static str>,
}

/// Serve the recorded answers until the process exits. Returns the URL.
fn serve(exchanges: Vec<Exchange>) -> Result<String> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let url = format!("http://{}", listener.local_addr()?);
    let exchanges = Arc::new(exchanges);
    thread::spawn(move || {
        for stream in listener.incoming() {
            let exchanges = Arc::clone(&exchanges);
            thread::spawn(move || answer(stream.unwrap(), &exchanges).unwrap());
        }
    });
    Ok(url)
}

fn answer(mut stream: std::net::TcpStream, exchanges: &[Exchange]) -> Result<()> {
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
        return Ok(()); // a connection opened and not used
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    let request: Value = serde_json::from_slice(&body)?;

    let exchange = exchanges
        .iter()
        .find(|e| e.request.method == request["method"] && e.request.params == request["params"])
        .unwrap_or_else(|| panic!("not recorded: {request}"));
    // The client insists on numeric ids. Nothing else is changed.
    let body = exchange
        .body
        .replace(r#""id":"nep641""#, &format!(r#""id":{}"#, request["id"]));
    write!(
        stream,
        "HTTP/1.1 {} Recorded\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
        exchange.status,
        body.len(),
    )?;
    Ok(())
}

async fn resolve(name: String, scenario: &Scenario, exchanges: Vec<Exchange>) -> Result<Verdict> {
    let block = exchanges
        .iter()
        .find(|e| e.request.params == json!({ "finality": "final" }))
        .ok_or("no final block")?;
    let block: Value = serde_json::from_str(&block.body)?;
    let hash: CryptoHash = block["result"]["header"]["hash"]
        .as_str()
        .ok_or("no hash")?
        .parse()?;

    // Pinned by hash from the start, as this package does. By default the
    // reference asks for "final" twice, and may get two blocks.
    let resolver = RpcResolver::new(RpcClient::new(serve(exchanges)?))
        .await?
        .at_block(hash);

    Ok(
        match resolver
            .resolve_auth(scenario.account_id.clone(), &scenario.authorization)
            .await
        {
            Ok(payload) => Verdict {
                name,
                payload: Some(payload),
                error: None,
            },
            Err(err) => Verdict {
                name,
                payload: None,
                error: Some(variant(&err.kind)),
            },
        },
    )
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
            _ => unimplemented!("{err}"),
        },
        ResolveErrorKind::Contract(err) => match err {
            ContractError::NoResolve => "Contract::NoResolve",
            ContractError::Panic(_) => "Contract::Panic",
            _ => unimplemented!("{err}"),
        },
        ResolveErrorKind::JSON(_) => "JSON",
        ResolveErrorKind::MaxDepthExceeded(_) => "MaxDepthExceeded",
        ResolveErrorKind::Rpc(_) => "Rpc",
        _ => unimplemented!("{kind}"),
    }
}

/// Change the answer to the key lookup.
fn alter(exchanges: &[Exchange], change: impl Fn(&mut Exchange)) -> Vec<Exchange> {
    let mut exchanges = exchanges.to_vec();
    exchanges
        .iter_mut()
        .filter(|e| e.request.method == LOOKUP)
        .for_each(change);
    exchanges
}

#[tokio::main]
async fn main() -> Result<()> {
    let testnet = concat!(env!("CARGO_MANIFEST_DIR"), "/../../test/fixtures/testnet");
    let mut recorded = Vec::new();
    let mut derived = Vec::new();

    for file in ["before-rotation", "after-rotation"] {
        let session: Session =
            serde_json::from_str(&fs::read_to_string(format!("{testnet}/{file}.json"))?)?;

        for scenario in &session.scenarios {
            let exchanges = [session.shared.clone(), scenario.exchanges.clone()].concat();
            recorded.push(resolve(scenario.name.clone(), scenario, exchanges.clone()).await?);

            if scenario.name != "full-access-key" {
                continue;
            }
            // Where this package departs from the reference on purpose.
            let stale = alter(&exchanges, |e| {
                let mut body: Value = serde_json::from_str(&e.body).unwrap();
                body["result"]["block_hash"] = json!("11111111111111111111111111111111");
                e.body = body.to_string();
            });
            derived.push(resolve("stale-key-lookup".into(), scenario, stale).await?);
            let down = alter(&exchanges, |e| {
                e.status = 503;
                e.body = "down".into();
            });
            derived.push(resolve("key-lookup-unavailable".into(), scenario, down).await?);
        }
    }

    println!(
        "{}",
        serde_json::to_string_pretty(&json!({ "recorded": recorded, "derived": derived }))?
    );
    Ok(())
}
