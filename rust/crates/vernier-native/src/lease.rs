//! Kernel-managed locks are released on process death, including while waiting on the gateway.
//! Keep the descriptor for the whole turn. Wall clock time is never used to guess abandonment.
use crate::db::Store;
use anyhow::{Context, Result, ensure};
use rusqlite::params;
use std::{
    fs::{File, TryLockError},
    path::Path,
};
impl Store {
    pub(crate) fn lease(&self, sid: &str) -> Result<Option<File>> {
        ensure!(
            !sid.is_empty() && sid.len() <= 40 && sid.bytes().all(|x| x.is_ascii_digit()),
            "无效会话编号"
        );
        self.title(sid)?;
        let root = Path::new(self.db.path().context("数据库路径不可用")?)
            .parent()
            .context("配置目录不存在")?;
        let path = root.join(format!("session-{sid}.lock"));
        ensure!(!path.is_symlink(), "会话锁异常");
        let f = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)?;
        match f.try_lock() {
            Ok(()) => Ok(Some(f)),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }
    pub(crate) fn recover(&self) -> Result<()> {
        let rows=self.db.prepare("SELECT seq,sid FROM turns JOIN sessions ON sessions.id=turns.sid WHERE project=? AND status='running'")?
            .query_map([&self.project],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for (n, sid) in rows {
            if let Some(_guard) = self.lease(&sid)? {
                self.db.execute("UPDATE turns SET status='disconnected',log=log||? WHERE seq=? AND sid=? AND status='running'",
                    params!["上次程序在回复完成前退出。请检查文件和产物记录，操作不会自动重放。\n",n,sid])?;
            }
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn concurrent_owner_then_crash() -> Result<()> {
        let root = tempfile::tempdir()?;
        let home = tempfile::tempdir()?;
        let open = || Store::open(home.path(), root.path());
        let s = open()?;
        let sid = s.new_session("A")?;
        assert!(s.lease("../abc").is_err());
        let lease = s.lease(&sid)?.unwrap();
        let n = s.begin(&sid, "任务", "fixture")?;
        let other = open()?;
        assert_eq!(other.history(&sid)?[0].status, "running");
        assert!(other.lease(&sid)?.is_none());
        drop(lease);
        let next = open()?;
        assert_eq!(next.history(&sid)?[0].status, "disconnected");
        assert!(s.finish(n, "stale", "done", "", 0).is_err());
        let _new = next.lease(&sid)?.unwrap();
        let m = next.begin(&sid, "继续", "fixture")?;
        next.finish(m, "ok", "done", "", 0)?;
        assert!(next.history(&sid)?[0].log.contains("不会自动重放"));
        Ok(())
    }
}
