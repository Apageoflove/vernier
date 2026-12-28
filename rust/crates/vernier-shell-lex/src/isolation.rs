use crate::{ShellDialect, dialect_of_tool, lex_shell};
use std::collections::HashSet;

pub struct ShellPolicy {
    direct: HashSet<String>,
}

impl ShellPolicy {
    pub fn new(commands: Vec<String>) -> Self {
        Self {
            direct: commands.into_iter().collect(),
        }
    }

    pub fn needs_isolation(&self, command: &[u16], dialect: &[u16]) -> bool {
        let scan = lex_shell(command, dialect);
        let powershell = dialect_of_tool(dialect) == ShellDialect::PowerShell;
        !scan.certain
            || scan.segments.iter().any(|segment| {
                let Some(head) = segment.words.first() else {
                    return !segment.operators.is_empty();
                };
                let Ok(name) = String::from_utf16(&head.value) else {
                    return true;
                };
                let name = name.to_lowercase();
                !(self.direct.contains(&name) || powershell && name == "get-date")
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_heads_must_be_static_and_in_scope() {
        let policy = ShellPolicy::new(vec!["echo".into()]);
        let check = |line: &str, shell: &str| {
            policy.needs_isolation(
                &line.encode_utf16().collect::<Vec<_>>(),
                &shell.encode_utf16().collect::<Vec<_>>(),
            )
        };
        assert!(!check("ECHO '测试'; Get-Date", "powershell"));
        assert!(check("echo ok | get-date", "bash"));
        assert!(check("echo ok; other", "powershell"));
        assert!(check("echo $x", "bash"));
        assert!(check(">", "bash"));
        assert!(policy.needs_isolation(&[0xd800], &[]));
    }
}
