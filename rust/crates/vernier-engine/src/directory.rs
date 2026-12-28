use crate::{MAX_REPLY, Reply};
use serde_json::json;
use std::fs;
use std::path::{Component, Path};

fn redirected(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

// The operator grant is checked by the host. Do not recurse or follow reparse points.
pub fn scan(name: &str) -> Reply {
    let directory = Path::new(name);
    if !directory.is_absolute()
        || directory
            .components()
            .any(|part| part == Component::ParentDir)
    {
        return Err("invalid-directory");
    }
    for path in directory.ancestors() {
        let meta = fs::symlink_metadata(path).map_err(|_| "unavailable")?;
        if !meta.is_dir() || redirected(&meta) {
            return Err("redirected");
        }
    }
    let before = fs::canonicalize(directory).map_err(|_| "unavailable")?;
    let mut entries = Vec::new();
    let mut size = 0;
    for entry in fs::read_dir(&before).map_err(|_| "unavailable")? {
        let entry = entry.map_err(|_| "read")?;
        let kind = entry.file_type().map_err(|_| "type")?;
        if !kind.is_dir() && !kind.is_file() {
            continue;
        }
        #[cfg(windows)]
        if redirected(&entry.metadata().map_err(|_| "metadata")?) {
            continue;
        }
        let name = entry.file_name().into_string().map_err(|_| "encoding")?;
        size += name.len() + 16;
        if size > MAX_REPLY || entries.len() >= 250000 {
            return Err("directory-limit");
        }
        entries.push((name, kind.is_dir()));
    }
    if fs::canonicalize(directory).ok().as_ref() != Some(&before) {
        return Err("changed");
    }
    Ok(json!(entries))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_single_physical_directory() {
        assert_eq!(scan("../"), Err("invalid-directory"));
        let rows = scan(env!("CARGO_MANIFEST_DIR")).unwrap();
        assert!(
            rows.as_array()
                .unwrap()
                .iter()
                .any(|entry| entry == &json!(["src", true]))
        );
        assert!(
            rows.as_array()
                .unwrap()
                .iter()
                .any(|entry| entry == &json!(["Cargo.toml", false]))
        );
    }
}
