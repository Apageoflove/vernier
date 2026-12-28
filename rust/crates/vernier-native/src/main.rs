#![forbid(unsafe_code)]
use anyhow::{Context, Result, bail, ensure};
use std::{
    env,
    io::{self, IsTerminal, Write},
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
};
use vernier_native::{
    agent::{Event, Run},
    db::Store,
    gateway::{DEFAULT, Gateway},
};
const HELP: &str = "VERNIER · Rust native R19
vernier [gui | models | sessions | show ID | handoff ID | export ID | import FILE]
vernier ask MODEL_ID TEXT [SESSION_ID] [--tools]
vernier notes [QUERY] | note TITLE BODY | artifacts | undo CHECKPOINT
vernier [--project DIR] [--home DIR] COMMAND
Environment: VERNIER_HOME, VERNIER_PROJECT, VERNIER_BASE_URL, VERNIER_API_KEY.
Tools require interactive per-call consent. Only trusted local projects are supported.";
fn option(args: &mut Vec<String>, name: &str) -> Result<Option<PathBuf>> {
    if let Some(i) = args.iter().position(|s| s == name) {
        ensure!(i + 1 < args.len(), "{name} requires a path");
        args.remove(i);
        return Ok(Some(PathBuf::from(args.remove(i))));
    }
    Ok(None)
}
fn home() -> Result<PathBuf> {
    if let Some(p) = env::var_os("VERNIER_HOME") {
        return Ok(p.into());
    }
    if cfg!(windows) {
        return Ok(env::current_exe()?
            .parent()
            .context("应用目录不可用")?
            .join("VERNIER-data"));
    }
    if let Some(d) = env::var_os("XDG_DATA_HOME") {
        return Ok(PathBuf::from(d).join("vernier-native"));
    }
    Ok(
        PathBuf::from(env::var_os("HOME").context("请指定 VERNIER_HOME")?)
            .join(".local/share/vernier-native"),
    )
}
fn arg(args: &[String], i: usize) -> Result<&str> {
    args.get(i).map(String::as_str).context(HELP)
}
fn main() -> Result<()> {
    let mut args: Vec<_> = env::args().skip(1).collect();
    let data = option(&mut args, "--home")?.unwrap_or(home()?);
    let project = option(&mut args, "--project")?
        .or_else(|| env::var_os("VERNIER_PROJECT").map(PathBuf::from))
        .unwrap_or(env::current_dir()?);
    let url = env::var("VERNIER_BASE_URL").unwrap_or_else(|_| DEFAULT.into());
    let key = env::var("VERNIER_API_KEY").ok().filter(|s| !s.is_empty());
    let cmd = args.first().map_or("gui", String::as_str);
    match cmd {
        "--version" | "version" => {
            println!("VERNIER R19 · Rust {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        "--help" | "help" | "-h" => {
            println!("{HELP}");
            return Ok(());
        }
        "models" => {
            for id in Gateway::new(&url, key)?.models()? {
                println!("{id}")
            }
            return Ok(());
        }
        #[cfg(feature = "desktop")]
        "gui" => return vernier_native::ui::open(data, project, url, key),
        #[cfg(not(feature = "desktop"))]
        "gui" => bail!("命令行构建不含桌面组件，请使用 --help"),
        _ => {}
    }
    let s = Store::open(&data, &project)?;
    match cmd {
        "sessions" => {
            for a in s.sessions("", false)? {
                println!("{}\t{}", a.id, a.title)
            }
        }
        "show" => {
            for t in s.history(arg(&args, 1)?)? {
                println!("{}\n{}\n{}\n{}", t.user, t.assistant, t.status, t.log)
            }
        }
        "export" => println!("{}", s.export(arg(&args, 1)?)?),
        "handoff" => println!("{}", s.handoff(arg(&args, 1)?)?),
        "import" => {
            let p = Path::new(arg(&args, 1)?);
            ensure!(
                p.is_file() && p.metadata()?.len() <= vernier_native::db::LIMIT as u64,
                "请选择 4 MiB 以内的对话"
            );
            println!("{}", s.import(&std::fs::read_to_string(p)?)?)
        }
        "notes" => {
            for (n, title, body) in s.notes(args.get(1).map_or("", String::as_str))? {
                println!("{n}  {title}\n{body}")
            }
        }
        "note" => println!("{}", s.note(arg(&args, 1)?, arg(&args, 2)?)?),
        "artifacts" => {
            for a in s.artifacts()? {
                println!("{}\t{}\t{}\t{}", a.id, a.sid, a.state, a.change.path)
            }
        }
        "undo" => s.undo(arg(&args, 1)?.parse()?)?,
        "ask" => {
            let model_id = arg(&args, 1)?;
            let text = arg(&args, 2)?;
            let enable = args
                .get(3..)
                .is_some_and(|x| x.iter().any(|a| a == "--tools"));
            let tools = enable && io::stdin().is_terminal() && io::stderr().is_terminal();
            ensure!(tools || !enable, "工具需要交互式终端逐次授权");
            let api = Gateway::new(&url, key)?;
            let sid = if let Some(id) = args.get(3).filter(|s| *s != "--tools") {
                id.to_owned()
            } else {
                s.new_session("新会话")?
            };
            eprintln!("session {sid}");
            let r = Run {
                sid: &sid,
                text,
                model_id,
                crops: &[],
                budget: 16,
                cancel: &AtomicBool::new(false),
                tools,
            };
            let out = s.run(r, &api, |ev| {
                match ev {
                    Event::Trace(line) => eprintln!("{line:?}"),
                    Event::Approve {
                        action,
                        path,
                        change,
                    } => {
                        eprintln!("Allow {action:?} {path:?} for this call?");
                        if let Some(c) = change {
                            eprintln!("before {:?}\nafter {:?}", c.old, c.new)
                        }
                        eprint!("Type yes to approve > ");
                        let _ = io::stderr().flush();
                        let mut line = String::new();
                        return io::stdin().read_line(&mut line).is_ok() && line.trim() == "yes";
                    }
                    Event::Text(_) => {}
                }
                false
            })?;
            println!("{}", out.answer);
            eprintln!("{} · {} tokens", out.status, out.tokens);
            ensure!(
                matches!(out.status.as_str(), "done" | "unverified"),
                "任务未完成"
            );
        }
        _ => bail!("{HELP}"),
    }
    Ok(())
}
