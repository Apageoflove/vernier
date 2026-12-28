//! All model-requested file changes go through the same preview and approval path.
//! Intended for trusted local worktrees. This is not a sandbox for hostile concurrent processes.
use crate::db::Store;
use anyhow::{Context, Result, bail, ensure};
use rusqlite::params;
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

pub const MAX: usize = 256 * 1024;
pub struct Change {
    pub path: String,
    pub old: Option<String>,
    pub new: String,
}
pub struct Artifact {
    pub id: i64,
    pub sid: String,
    pub change: Change,
    pub state: String,
}

fn valid(s: &str) -> bool {
    let lower = s.to_lowercase();
    !s.is_empty()
        && !s.starts_with('.')
        && !s.ends_with([' ', '.'])
        && !s.contains(['\\', ':', '*', '?', '<', '>', '|', '"', '~'])
        && !s.chars().any(char::is_control)
        && !matches!(
            lower.split('.').next(),
            Some(
                "con"
                    | "nul"
                    | "prn"
                    | "aux"
                    | "node_modules"
                    | "target"
                    | "credentials"
                    | "id_rsa"
                    | "id_ed25519"
            )
        )
        && ![
            "token",
            "secret",
            "password",
            "apikey",
            "api_key",
            "credential",
        ]
        .iter()
        .any(|x| lower.contains(x))
        && ![
            ".pem", ".key", ".p12", ".pfx", ".env", ".sqlite", ".sqlite3", ".db",
        ]
        .iter()
        .any(|x| lower.ends_with(x))
}
fn safe_meta(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if m.is_file() && m.nlink() != 1 {
            return false;
        }
    }
    !m.is_symlink()
}
fn validate_root(root: &Path) -> Result<()> {
    ensure!(
        root.is_dir() && root.parent().is_some() && root.canonicalize()? == root,
        "需要明确且稳定的项目路径"
    );
    #[cfg(windows)]
    {
        let s = root.to_string_lossy().to_ascii_lowercase();
        let sys = std::env::var("SystemDrive")
            .unwrap_or_else(|_| "C:".into())
            .to_ascii_lowercase();
        let s = s.trim_start_matches(r"\\?\");
        ensure!(
            s.starts_with(|c: char| c.is_ascii_alphabetic())
                && s.get(1..3) == Some(":\\")
                && !s.starts_with("c:")
                && !s.starts_with(&sys),
            "禁止系统盘或共享目录"
        );
    }
    #[cfg(unix)]
    ensure!(
        ![
            "/bin",
            "/sbin",
            "/boot",
            "/dev",
            "/proc",
            "/sys",
            "/lib",
            "/lib64",
            "/etc",
            "/usr",
            "/run",
            "/root",
            "/var/lib",
            "/opt",
            "/System",
            "/Applications",
            "/Library"
        ]
        .iter()
        .any(|p| root.starts_with(p)),
        "禁止系统目录"
    );
    ensure!(
        !std::env::current_exe()?.canonicalize()?.starts_with(root),
        "禁止修改运行目录"
    );
    Ok(())
}
impl Store {
    fn resolve(&self, rel: &str) -> Result<PathBuf> {
        let root = Path::new(&self.project);
        validate_root(root)?;
        ensure!(
            rel.len() <= 1024 && rel.split('/').all(valid),
            "路径受保护，请用项目内的相对路径"
        );
        let mut cur = root.to_path_buf();
        let mut parts = rel.split('/').peekable();
        while let Some(name) = parts.next() {
            cur.push(name);
            match cur.symlink_metadata() {
                Ok(m) => ensure!(
                    safe_meta(&m)
                        && (if parts.peek().is_some() {
                            m.is_dir()
                        } else {
                            m.is_file() || m.is_dir()
                        })
                        && cur.canonicalize()?.starts_with(root),
                    "不支持链接、设备或重定向路径"
                ),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && parts.peek().is_none() => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(cur)
    }
    pub fn list(&self, rel: &str) -> Result<Vec<String>> {
        let path = if rel.is_empty() || rel == "." {
            let p = Path::new(&self.project);
            validate_root(p)?;
            p.into()
        } else {
            self.resolve(rel)?
        };
        let mut names = Vec::new();
        for row in fs::read_dir(path)?.take(2048) {
            let row = row?;
            let Some(name) = row.file_name().to_str().map(String::from) else {
                continue;
            };
            if valid(&name) && safe_meta(&row.path().symlink_metadata()?) {
                names.push(if row.file_type()?.is_dir() {
                    format!("{name}/")
                } else {
                    name
                });
            }
        }
        names.sort();
        names.truncate(256);
        Ok(names)
    }
    pub fn contents(&self, rel: &str) -> Result<Option<String>> {
        let p = self.resolve(rel)?;
        if !p.try_exists()? {
            return Ok(None);
        }
        ensure!(p.is_file(), "请选择文本文件");
        let f = fs::File::open(&p)?;
        ensure!(
            safe_meta(&f.metadata()?) && self.resolve(rel)? == p,
            "文件已变更"
        );
        let mut s = String::new();
        f.take(MAX as u64 + 1).read_to_string(&mut s)?;
        ensure!(
            s.len() <= MAX && !s.contains('\0'),
            "不支持二进制或超过 256 KiB 的文件"
        );
        Ok(Some(s))
    }
    pub fn prepare(&self, rel: &str, new: &str, find: Option<&str>) -> Result<Change> {
        let old = self.contents(rel)?;
        let text = if let Some(needle) = find {
            let s = old.as_deref().context("找不到待改文件")?;
            ensure!(
                !needle.is_empty() && s.matches(needle).count() == 1,
                "需要唯一且非空的原文"
            );
            s.replacen(needle, new, 1)
        } else {
            new.to_string()
        };
        ensure!(
            !text.contains('\0') && text.len() <= MAX && old.as_ref() != Some(&text),
            "内容无效或没有变化"
        );
        Ok(Change {
            path: rel.into(),
            old,
            new: text,
        })
    }
    fn replace(&self, change: &Change) -> Result<()> {
        let dest = self.resolve(&change.path)?;
        let mut temp = tempfile::NamedTempFile::new_in(dest.parent().context("父目录无效")?)?;
        temp.write_all(change.new.as_bytes())?;
        if change.old.is_some() {
            temp.as_file()
                .set_permissions(dest.metadata()?.permissions())?;
        }
        temp.as_file().sync_all()?;
        ensure!(
            self.contents(&change.path)? == change.old,
            "文件在审批后已改变，保留人工修改"
        );
        if change.old.is_some() {
            temp.persist(dest)?;
        } else {
            temp.persist_noclobber(dest)?;
        }
        ensure!(
            self.contents(&change.path)?.as_deref() == Some(&change.new),
            "写后校验失败"
        );
        Ok(())
    }
    pub fn apply(
        &self,
        sid: &str,
        c: Change,
        approve: impl FnOnce(&Change) -> bool,
    ) -> Result<i64> {
        self.title(sid)?;
        ensure!(approve(&c), "用户拒绝写入");
        ensure!(self.contents(&c.path)? == c.old, "审批期间文件已改变");
        self.db.execute(
            "INSERT INTO patches(project,sid,path,old,new,state) VALUES(?,?,?,?,?,'pending')",
            params![self.project, sid, c.path, c.old, c.new],
        )?;
        let n = self.db.last_insert_rowid();
        let result = self.replace(&c);
        self.db.execute(
            "UPDATE patches SET state=? WHERE id=?",
            params![if result.is_ok() { "saved" } else { "conflict" }, n],
        )?;
        result?;
        Ok(n)
    }
    pub fn artifacts(&self) -> Result<Vec<Artifact>> {
        let mut s=self.db.prepare("SELECT id,sid,path,old,new,state FROM patches WHERE project=? ORDER BY id DESC LIMIT 100")?;
        Ok(s.query_map([&self.project], |r| {
            Ok(Artifact {
                id: r.get(0)?,
                sid: r.get(1)?,
                change: Change {
                    path: r.get(2)?,
                    old: r.get(3)?,
                    new: r.get(4)?,
                },
                state: r.get(5)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
    }
    pub fn undo(&self, n: i64) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        let a = self
            .artifacts()?
            .into_iter()
            .find(|a| a.id == n && a.state == "saved")
            .context("找不到可撤销的记录")?;
        let Some(original) = a.change.old else {
            bail!("保留新建文件，撤销仅适用于修改")
        };
        self.replace(&Change {
            path: a.change.path,
            old: Some(a.change.new),
            new: original,
        })?;
        tx.execute("UPDATE patches SET state='reverted' WHERE id=?", [n])?;
        tx.commit()?;
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_paths_and_conflicts() -> Result<()> {
        let home = tempfile::tempdir()?;
        let dir = tempfile::tempdir()?;
        let s = Store::open(home.path(), dir.path())?;
        let id = s.new_session("t")?;
        for p in [
            "",
            "../file",
            "a/../b",
            ".git/config",
            ".env",
            "secret.key",
            "a:b",
            r"D:\file",
            "/x",
            "NUL",
            "a.",
            "a//b",
        ] {
            assert!(s.prepare(p, "no", None).is_err(), "{p}");
        }
        let path = dir.path().join("测试 a.txt");
        let prep = || s.prepare("测试 a.txt", "ok", None);
        assert!(s.apply(&id, prep()?, |_| false).is_err());
        assert!(!path.exists());
        assert!(s.artifacts()?.is_empty());
        s.apply(&id, prep()?, |_| true)?;
        assert_eq!(fs::read_to_string(&path)?, "ok");
        assert!(s.prepare("测试 a.txt", "new", Some("missing")).is_err());
        let edit = || s.prepare("测试 a.txt", "x", Some("ok"));
        let n = s.apply(&id, edit()?, |_| true)?;
        s.undo(n)?;
        assert_eq!(fs::read_to_string(&path)?, "ok");
        assert!(
            s.apply(&id, edit()?, |_| {
                fs::write(&path, "manual").unwrap();
                true
            })
            .is_err()
        );
        let n = s.apply(&id, prep()?, |_| true)?;
        fs::write(&path, "manual+1")?;
        assert!(s.undo(n).is_err());
        assert_eq!(fs::read_to_string(&path)?, "manual+1");
        assert_eq!(s.list("")?.len(), 1);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(home.path(), dir.path().join("jump"))?;
            assert!(s.prepare("jump/out", "bad", None).is_err());
            fs::hard_link(&path, dir.path().join("alias"))?;
            assert!(s.contents("alias").is_err());
        }
        Ok(())
    }
}
