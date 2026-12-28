use anyhow::Result;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    process::{Command, Stdio},
    time::Duration,
};

fn respond(mut s: TcpStream, i: usize) -> Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut reader = BufReader::new(s.try_clone()?);
    let mut path = String::new();
    reader.read_line(&mut path)?;
    let mut length = 0;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line)?;
        if n == 0 || line.trim().is_empty() {
            break;
        }
        if let Some(value) = line.to_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse()?;
        }
    }
    let (mime, body) = if i == 0 {
        assert!(path.starts_with("GET /v1/models "));
        (
            "application/json",
            json!({"data":[{"id":"fixture/stream"}]}).to_string(),
        )
    } else {
        assert!(path.starts_with("POST /v1/chat/completions "));
        let mut bytes = vec![0; length];
        reader.read_exact(&mut bytes)?;
        let doc: Value = serde_json::from_slice(&bytes)?;
        assert_eq!(doc["model"], "fixture/stream");
        assert_eq!(doc["stream"], true);
        assert!(doc.get("tools").is_none());
        if i == 2 {
            assert!(doc.to_string().contains("校验码甲"));
        }
        let data = json!({"choices":[{"delta":{"content":"校验码甲"}}]});
        let end =
            json!({"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":12}});
        (
            "text/event-stream",
            if i == 3 {
                format!("data: {data}\n\n")
            } else {
                format!("data: {data}\n\ndata: {end}\n\ndata: [DONE]\n\n")
            },
        )
    };
    write!(
        s,
        "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )?;
    Ok(())
}
#[test]
fn standalone_no_node_restore_and_stream_failure() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("含 空格");
    std::fs::create_dir(&root)?;
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let url = format!("http://{}/v1", listener.local_addr()?);
    let server = std::thread::spawn(move || -> Result<()> {
        for i in 0..4 {
            respond(listener.accept()?.0, i)?;
        }
        Ok(())
    });
    let cli = |args: &[&str], ok: bool| -> Result<String> {
        let result = Command::new(env!("CARGO_BIN_EXE_vernier"))
            .env("PATH", "")
            .env_remove("VERNIER_API_KEY")
            .env("VERNIER_PROJECT", &root)
            .env("VERNIER_HOME", dir.path().join("state"))
            .env("VERNIER_BASE_URL", &url)
            .current_dir(&root)
            .args(args)
            .stdin(Stdio::null())
            .output()?;
        assert_eq!(
            result.status.success(),
            ok,
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        Ok(String::from_utf8(result.stdout)?)
    };
    assert!(cli(&["models"], true)?.contains("fixture/stream"));
    let ask = ["ask", "fixture/stream", "测试"];
    assert!(cli(&ask, true)?.contains("校验码甲"));
    let sessions = cli(&["sessions"], true)?;
    let sid = sessions.split_whitespace().next().unwrap();
    assert!(cli(&["ask", ask[1], "继续", sid], true)?.contains("校验码甲"));
    assert!(cli(&["ask", ask[1], "中断", sid], false)?.contains("不完整"));
    server.join().unwrap()?;
    let doc: Value = serde_json::from_str(&cli(&["export", sid], true)?)?;
    assert_eq!(doc["turns"].as_array().unwrap().len(), 3);
    let file = dir.path().join("session.json");
    std::fs::write(&file, doc.to_string())?;
    let new = cli(&["import", file.to_str().unwrap()], true)?;
    assert_ne!(new.trim(), sid);
    assert!(cli(&["handoff", new.trim()], true)?.contains("校验码甲"));
    cli(&["ask", ask[1], "unsafe", "--tools"], false)?;
    Ok(())
}
