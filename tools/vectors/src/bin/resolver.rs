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
    sync::{Arc, Mutex},
    thread,
};

use defuse_nep641::resolver::{AccessKeyError, ContractError, ResolveErrorKind, RpcResolver};
use near_kit::{AccountId, CryptoHash, RpcClient};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const LOOKUP: &str = "EXPERIMENTAL_view_access_key";

/// Requests the reference made that nobody recorded. Without this, the replay
/// would drop the connection and the reference would report an RPC error,
/// which looks like a verdict. Any entry here fails the run instead.
static UNRECORDED: Mutex<Vec<String>> = Mutex::new(Vec::new());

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

    let Some(exchange) = exchanges
        .iter()
        .find(|e| e.request.method == request["method"] && e.request.params == request["params"])
    else {
        UNRECORDED.lock().unwrap().push(request.to_string());
        write!(
            stream,
            "HTTP/1.1 599 Not Recorded\r\nconnection: close\r\ncontent-length: 0\r\n\r\n"
        )?;
        return Ok(());
    };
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
    let (verdict, _) = resolve_with(&name, scenario, exchanges, None).await?;
    Ok(Verdict {
        name,
        payload: verdict.payload,
        error: verdict.error,
    })
}

/// What the reference made of one resolution, and where it failed.
struct Outcome {
    payload: Option<String>,
    error: Option<&'static str>,
}

/// The failing node, bottom-up like everything in this package: the account,
/// then its path from the direct parent to the top level. Plus the number a
/// cap error carries.
#[derive(Serialize)]
struct At {
    account_id: AccountId,
    path: Vec<AccountId>,
    limit: Option<usize>,
}

async fn resolve_with(
    name: &str,
    scenario: &Scenario,
    exchanges: Vec<Exchange>,
    limits: Option<(usize, usize)>,
) -> Result<(Outcome, Option<At>)> {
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
    let mut resolver = RpcResolver::new(RpcClient::new(serve(exchanges)?))
        .await?
        .at_block(hash);
    if let Some((max_depth, max_sub_authorizations)) = limits {
        // In this order: `with_max_depth` panics if it exceeds the count cap
        // already set (`resolver/mod.rs:109-113`).
        resolver = resolver
            .with_max_sub_authorizations(max_sub_authorizations)
            .with_max_depth(max_depth);
    }

    let result = resolver
        .resolve_auth(scenario.account_id.clone(), &scenario.authorization)
        .await;
    let unrecorded = std::mem::take(&mut *UNRECORDED.lock().unwrap());
    if !unrecorded.is_empty() {
        return Err(format!("{name}: the reference asked for {unrecorded:?}").into());
    }

    Ok(match result {
        Ok(payload) => (
            Outcome {
                payload: Some(payload),
                error: None,
            },
            None,
        ),
        Err(err) => {
            let limit = match err.kind {
                ResolveErrorKind::MaxDepthExceeded(n)
                | ResolveErrorKind::TooManySubAuthorizations(n) => Some(n),
                _ => None,
            };
            (
                Outcome {
                    payload: None,
                    error: Some(variant(&err.kind)),
                },
                Some(At {
                    account_id: err.account_id,
                    path: err.rev_path.into_iter().rev().collect(),
                    limit,
                }),
            )
        }
    })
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
        ResolveErrorKind::InvalidPayload { .. } => "InvalidPayload",
        ResolveErrorKind::JSON(_) => "JSON",
        ResolveErrorKind::MaxDepthExceeded(_) => "MaxDepthExceeded",
        ResolveErrorKind::Rpc(_) => "Rpc",
        ResolveErrorKind::TooManySubAuthorizations(_) => "TooManySubAuthorizations",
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

    let nested = nested(testnet).await?;
    let limits = limits(testnet).await?;
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "recorded": recorded,
            "derived": derived,
            "nested": nested,
            "limits": limits,
        }))?
    );
    Ok(())
}

#[derive(Deserialize)]
struct NestedSession {
    shared: Vec<Exchange>,
    graphs: Vec<Scenario>,
    verdicts: Vec<NestedCase>,
}

#[derive(Deserialize)]
struct NestedCase {
    name: String,
    graph: String,
    max_depth: usize,
    max_sub_authorizations: usize,
    derived: Option<Derived>,
}

/// One recorded answer replaced by another. Never something testnet said.
#[derive(Deserialize)]
struct Derived {
    method: String,
    account_id: AccountId,
    status: u16,
    body: String,
}

#[derive(Serialize)]
struct NestedVerdict {
    name: String,
    graph: String,
    max_depth: usize,
    max_sub_authorizations: usize,
    /// True when one answer was replaced, so the verdict is not over
    /// recorded answers alone.
    derived: bool,
    payload: Option<String>,
    error: Option<&'static str>,
    at: Option<At>,
}

/// Every verdict defined in `nested.json`, at the caps it names.
async fn nested(testnet: &str) -> Result<Value> {
    let session: NestedSession =
        serde_json::from_str(&fs::read_to_string(format!("{testnet}/nested.json"))?)?;
    let mut verdicts = Vec::new();
    for case in &session.verdicts {
        let graph = session
            .graphs
            .iter()
            .find(|g| g.name == case.graph)
            .ok_or_else(|| format!("no graph {}", case.graph))?;
        let mut exchanges = [session.shared.clone(), graph.exchanges.clone()].concat();
        if let Some(derived) = &case.derived {
            let mut replaced = 0;
            for e in exchanges.iter_mut().filter(|e| {
                e.request.method == derived.method
                    && e.request.params["account_id"] == json!(derived.account_id)
            }) {
                e.status = derived.status;
                e.body = derived.body.clone();
                replaced += 1;
            }
            if replaced != 1 {
                return Err(format!("{}: replaced {replaced} answers, not 1", case.name).into());
            }
        }
        let (outcome, at) = resolve_with(
            &case.name,
            graph,
            exchanges,
            Some((case.max_depth, case.max_sub_authorizations)),
        )
        .await?;
        verdicts.push(NestedVerdict {
            name: case.name.clone(),
            graph: case.graph.clone(),
            max_depth: case.max_depth,
            max_sub_authorizations: case.max_sub_authorizations,
            derived: case.derived.is_some(),
            payload: outcome.payload,
            error: outcome.error,
            at,
        });
    }
    let derived = verdicts.iter().filter(|v| v.derived).count();
    Ok(json!({
        "graphs_recorded": session.graphs.len(),
        "verdicts_compared": {
            "over_recorded_answers": verdicts.len() - derived,
            "derived": derived,
        },
        "verdicts": verdicts,
    }))
}

/// Where the reference's builder refuses a pair of caps. It panics
/// (`resolver/mod.rs:109-113`); this package throws a `RangeError` instead,
/// and the test checks the two agree on every pair here. The setters are
/// called in the one order that can succeed.
async fn limits(testnet: &str) -> Result<Value> {
    let session: NestedSession =
        serde_json::from_str(&fs::read_to_string(format!("{testnet}/nested.json"))?)?;
    let resolver = RpcResolver::new(RpcClient::new(serve(session.shared)?)).await?;

    let quiet = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let mut cases = Vec::new();
    for max_sub_authorizations in 0..=4 {
        for max_depth in 0..=4 {
            let attempt = resolver.clone();
            // Nothing from inside the closure is used after a panic.
            let panics = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
                attempt
                    .with_max_sub_authorizations(max_sub_authorizations)
                    .with_max_depth(max_depth)
            }))
            .is_err();
            cases.push(json!({
                "max_depth": max_depth,
                "max_sub_authorizations": max_sub_authorizations,
                "panics": panics,
            }));
        }
    }
    std::panic::set_hook(quiet);
    Ok(Value::Array(cases))
}
