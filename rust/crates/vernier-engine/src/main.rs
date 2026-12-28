#![forbid(unsafe_code)]
mod directory;
use serde_json::{Value, json};
use std::io::{self, BufRead, Read, Write};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use vernier_kernel::{context, index::Plan};

const FRAME: u64 = 2 * 1024 * 1024;
const MAX_REPLY: usize = 16 * 1024 * 1024;
type Reply = Result<Value, &'static str>;

// Jobs are data only. There is no network listener, control shell, or file-writing method.
fn dispatch(request: &Value, workers: usize) -> Reply {
    match request["op"].as_str() {
        Some("health") => Ok(json!({"protocol":1,"workers":workers,"pid":std::process::id()})),
        Some("scan") => directory::scan(request["directory"].as_str().ok_or("invalid-directory")?),
        Some("project") => {
            let width = request["width"]
                .as_u64()
                .filter(|width| (1..=4096).contains(width))
                .ok_or("dimensions")? as usize;
            let bits = request["bits"].as_array().ok_or("vectors")?;
            if bits.is_empty() || !bits.len().is_multiple_of(width) || bits.len() / width > 128 {
                return Err("batch");
            }
            let plan = Plan::new(width).ok_or("dimensions")?;
            let mut signatures = Vec::with_capacity(bits.len() / width);
            for row in bits.chunks_exact(width) {
                let values = row
                    .iter()
                    .map(|value| {
                        value
                            .as_u64()
                            .and_then(|number| u32::try_from(number).ok())
                            .map(f32::from_bits)
                            .ok_or("encoding")
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                signatures.push(plan.project(&values).ok_or("vector")?);
            }
            Ok(json!(signatures))
        }
        Some("compact") => {
            let header = request["header"].as_str().ok_or("header")?;
            let budget = request["budget"]
                .as_u64()
                .filter(|value| *value > 0 && *value <= 9_007_199_254_740_991)
                .ok_or("budget")?;
            let rows = request["turns"].as_array().ok_or("turns")?;
            if rows.len() > 32768 {
                return Err("turns");
            }
            let lines = rows
                .iter()
                .map(|row| row.as_str().ok_or("line"))
                .collect::<Result<Vec<_>, _>>()?;
            let units = lines
                .iter()
                .map(|line| line.encode_utf16().collect::<Vec<_>>())
                .collect::<Vec<_>>();
            let kept = context::keep(
                &header.encode_utf16().collect::<Vec<_>>(),
                units.iter().map(Vec::as_slice),
                budget as usize,
            );
            let text = header.to_owned() + &lines[..kept].join("\n");
            Ok(
                json!({"kept":kept,"bytes":text.len(),"text":text,"overBudget":text.len()>budget as usize}),
            )
        }
        _ => Err("unknown-operation"),
    }
}

fn send(id: u64, result: Reply) -> io::Result<()> {
    let response = match result {
        Ok(value) => json!({"id":id,"result":value}),
        Err(error) => json!({"id":id,"error":error}),
    };
    let mut encoded = serde_json::to_vec(&response)?;
    if encoded.len() > MAX_REPLY {
        encoded = serde_json::to_vec(&json!({"id":id,"error":"response-limit"}))?;
    }
    encoded.push(b'\n');
    let mut stdout = io::stdout().lock();
    stdout.write_all(&encoded)?;
    stdout.flush()
}

fn serve(input: impl BufRead, workers: usize) -> io::Result<()> {
    let (tx, rx) = mpsc::sync_channel::<(u64, Value)>(8);
    let receiver = Arc::new(Mutex::new(rx));
    thread::scope(|scope| {
        for _ in 0..workers {
            let queue = receiver.clone();
            scope.spawn(move || {
                loop {
                    let next = queue.lock().expect("queue").recv();
                    let Ok((id, request)) = next else { break };
                    let result = std::panic::catch_unwind(|| dispatch(&request, workers))
                        .unwrap_or(Err("job-failed"));
                    if send(id, result).is_err() {
                        break;
                    }
                }
            });
        }
        drop(receiver);
        let mut input = input;
        let mut last = 0;
        loop {
            let mut line = Vec::new();
            if input
                .by_ref()
                .take(FRAME + 1)
                .read_until(b'\n', &mut line)?
                == 0
            {
                break;
            }
            if line.len() as u64 > FRAME || line.last() != Some(&b'\n') {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid or oversized request",
                ));
            }
            let Ok(request) = serde_json::from_slice::<Value>(&line) else {
                send(0, Err("json"))?;
                continue;
            };
            let Some(id) = request["id"]
                .as_u64()
                .filter(|id| *id > last && *id <= 9_007_199_254_740_991)
            else {
                send(0, Err("sequence"))?;
                continue;
            };
            last = id;
            tx.send((id, request))
                .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))?;
        }
        drop(tx);
        Ok(())
    })
}

fn main() -> io::Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args == ["--version"] {
        println!("vernier-engine 1");
        return Ok(());
    }
    if args != ["--stdio"] {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected --stdio",
        ));
    }
    let workers = thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(1)
        .clamp(1, 4);
    serve(io::stdin().lock(), workers)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn constrained_operations() {
        assert_eq!(
            dispatch(&json!({"op":"execute"}), 2),
            Err("unknown-operation")
        );
        assert_eq!(
            dispatch(&json!({"op":"project","bits":[1],"width":0}), 2),
            Err("dimensions")
        );
        assert_eq!(
            dispatch(&json!({"op":"project","bits":[0],"width":1}), 2),
            Err("vector")
        );
        let compact = dispatch(
            &json!({"op":"compact","budget":7,"header":"中","turns":["😀","x"]}),
            2,
        )
        .unwrap();
        assert_eq!(compact["text"], "中😀");
        assert_eq!(compact["kept"], 1);
    }
    #[test]
    fn malformed_frames_close_without_hanging() {
        assert!(serve(&b"{}"[..], 2).is_err());
        assert!(serve(vec![b'x'; FRAME as usize + 1].as_slice(), 2).is_err());
        assert!(serve(&b""[..], 2).is_ok());
    }
}
