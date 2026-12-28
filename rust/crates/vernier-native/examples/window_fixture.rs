//! Offline QA fixture. No production endpoint, credentials, or default profile.
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    path::PathBuf,
    time::Duration,
};
use vernier_native::db::Store;

fn main() -> Result<()> {
    let work = PathBuf::from(std::env::var("VERNIER_WINDOW_FIXTURE")?);
    let root = work.join("样例 项目");
    let db = Store::open(&work.join("state"), &root)?;
    ensure!(db.sessions("", false)?.is_empty());
    db.save("model", "fixture/stream")?;
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let mut marker = std::fs::File::create_new(work.join("gateway.txt"))?;
    writeln!(marker, "http://{}/v1", listener.local_addr()?)?;
    drop(marker);
    let (mut socket, _) = listener.accept()?;
    socket.set_read_timeout(Some(Duration::from_secs(8)))?;
    let mut reader = BufReader::new(socket.try_clone()?);
    let mut req = String::new();
    reader.read_line(&mut req)?;
    ensure!(req.starts_with("POST /v1/chat/completions "));
    let mut length = 0usize;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 || line.trim().is_empty() {
            break;
        }
        let line = line.to_lowercase();
        ensure!(!line.starts_with("authorization:"));
        if let Some(s) = line.strip_prefix("content-length:") {
            length = s.trim().parse()?;
        }
    }
    ensure!((1..100000).contains(&length));
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes)?;
    let data: Value = serde_json::from_slice(&bytes)?;
    ensure!(
        data["model"] == "fixture/stream"
            && data["messages"][1]["content"]
                .as_str()
                .unwrap_or_default()
                .trim()
                == "native-window-test"
    );
    let delta = json!({"choices":[{"delta":{"content":"Rust 原生窗口已收到测试消息。"}}]});
    let end = json!({"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":19}});
    let body = format!("data: {delta}\n\ndata: {end}\n\ndata: [DONE]\n\n");
    write!(
        socket,
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )?;
    println!("Verified real GUI request with fixture stream");
    Ok(())
}
