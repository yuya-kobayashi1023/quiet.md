//! Settings と Workspace metadata。
//!
//! - App settings: OS の App Data 配下（`architecture/interfaces.md` §10）
//! - Workspace metadata: `.quiet/workspace.json`（U-012）
//!
//! 2 つは別 transaction。metadata が壊れても Markdown 本文へ影響しない（§13）。

use crate::errors::{NativeError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

pub const WORKSPACE_DIR: &str = ".quiet";
pub const WORKSPACE_FILE: &str = "workspace.json";
pub const WORKSPACE_METADATA_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMetadata {
    /// 将来の migration 用（NFR §10）。
    pub version: u32,
    #[serde(default)]
    pub archived: Vec<String>,
    /// ピン止め（ADR-020）。Archive と同じく相対パスで持つ。
    #[serde(default)]
    pub pinned: Vec<String>,
    #[serde(default)]
    pub last_opened: Option<String>,
    /// フォルダの展開状態（U-024）。
    #[serde(default)]
    pub expanded_folders: Vec<String>,
}

impl Default for WorkspaceMetadata {
    fn default() -> Self {
        Self {
            version: WORKSPACE_METADATA_VERSION,
            archived: Vec::new(),
            pinned: Vec::new(),
            last_opened: None,
            expanded_folders: Vec::new(),
        }
    }
}

impl WorkspaceMetadata {
    /// Rename に追随して、相対パスで持つ参照を書き換える（ADR-020 §6、2026-09-18 改訂）。
    ///
    /// `archived` / `pinned` は完全一致した要素だけを置き換え、順序は保つ。
    /// `from` を含まない field はそのまま。
    pub fn relocate(&mut self, from: &str, to: &str) {
        for entry in self.archived.iter_mut() {
            if entry == from {
                *entry = to.to_string();
            }
        }
        for entry in self.pinned.iter_mut() {
            if entry == from {
                *entry = to.to_string();
            }
        }
        if self.last_opened.as_deref() == Some(from) {
            self.last_opened = Some(to.to_string());
        }
    }
}

fn metadata_path(root: &Path) -> PathBuf {
    root.join(WORKSPACE_DIR).join(WORKSPACE_FILE)
}

/// Workspace metadata を読む。
///
/// 壊れていても、未知の version でも Markdown 本文には影響させない。既定値へ倒して続行する。
pub fn load_workspace_metadata(root: &Path) -> WorkspaceMetadata {
    let path = metadata_path(root);
    match std::fs::read_to_string(&path) {
        Ok(text) => match serde_json::from_str::<WorkspaceMetadata>(&text) {
            Ok(meta) if meta.version == WORKSPACE_METADATA_VERSION => meta,
            Ok(meta) => {
                log::warn!(
                    "unsupported workspace metadata version {}, falling back to defaults",
                    meta.version
                );
                WorkspaceMetadata::default()
            }
            Err(e) => {
                log::warn!("workspace metadata is broken, falling back to defaults: {e}");
                WorkspaceMetadata::default()
            }
        },
        Err(_) => WorkspaceMetadata::default(),
    }
}

pub fn save_workspace_metadata(root: &Path, meta: &WorkspaceMetadata) -> Result<()> {
    let dir = root.join(WORKSPACE_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| NativeError::from_io(&e, &dir))?;
    let text = serde_json::to_string_pretty(meta).map_err(|e| NativeError::IoError {
        message: e.to_string(),
    })?;
    crate::filesystem::atomic::write_atomic(&metadata_path(root), text.as_bytes())?;
    Ok(())
}

/// App settings は Frontend が形を決める。Rust 側は JSON をそのまま預かる。
///
/// 設定項目が増えるたびに Rust の型を追うのは無駄なので、ここでは検証しない。
pub fn load_app_settings(dir: &Path) -> Value {
    let path = dir.join("settings.json");
    match std::fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).unwrap_or(Value::Null),
        Err(_) => Value::Null,
    }
}

pub fn save_app_settings(dir: &Path, settings: &Value) -> Result<()> {
    std::fs::create_dir_all(dir).map_err(|e| NativeError::from_io(&e, dir))?;
    let text = serde_json::to_string_pretty(settings).map_err(|e| NativeError::IoError {
        message: e.to_string(),
    })?;
    crate::filesystem::atomic::write_atomic(&dir.join("settings.json"), text.as_bytes())?;
    Ok(())
}

/// Crash recovery 用の snapshot（U-014）。
///
/// Markdown 本体とは別ファイルに置き、正常 save で消す。
pub fn recovery_path(dir: &Path, doc_path: &Path) -> PathBuf {
    let key = blake3::hash(doc_path.display().to_string().as_bytes()).to_hex();
    dir.join("recovery").join(format!("{key}.json"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoverySnapshot {
    pub path: String,
    pub content: String,
    pub saved_at: u64,
}

pub fn write_recovery(dir: &Path, snapshot: &RecoverySnapshot) -> Result<()> {
    let path = recovery_path(dir, Path::new(&snapshot.path));
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| NativeError::from_io(&e, parent))?;
    }
    let text = serde_json::to_string(snapshot).map_err(|e| NativeError::IoError {
        message: e.to_string(),
    })?;
    crate::filesystem::atomic::write_atomic(&path, text.as_bytes())?;
    Ok(())
}

pub fn clear_recovery(dir: &Path, doc_path: &Path) {
    let _ = std::fs::remove_file(recovery_path(dir, doc_path));
}

pub fn list_recovery(dir: &Path) -> Vec<RecoverySnapshot> {
    let recovery_dir = dir.join("recovery");
    let entries = match std::fs::read_dir(&recovery_dir) {
        Ok(e) => e,
        Err(_) => return Vec::new(),
    };
    entries
        .filter_map(|e| e.ok())
        .filter_map(|e| std::fs::read_to_string(e.path()).ok())
        .filter_map(|text| serde_json::from_str::<RecoverySnapshot>(&text).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("quiet-md-test-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn loads_metadata_written_before_pinned_existed() {
        let root = temp_dir("settings-no-pinned");
        std::fs::create_dir_all(root.join(WORKSPACE_DIR)).unwrap();
        std::fs::write(
            metadata_path(&root),
            r#"{"version":1,"archived":["old.md"],"lastOpened":null,"expandedFolders":["a"]}"#,
        )
        .unwrap();

        let meta = load_workspace_metadata(&root);

        assert_eq!(meta.archived, vec!["old.md".to_string()]);
        assert_eq!(meta.pinned, Vec::<String>::new());
        assert_eq!(meta.expanded_folders, vec!["a".to_string()]);
    }

    #[test]
    fn round_trips_pinned() {
        let root = temp_dir("settings-pinned");
        let meta = WorkspaceMetadata {
            pinned: vec!["notes/todo.md".to_string()],
            ..WorkspaceMetadata::default()
        };
        save_workspace_metadata(&root, &meta).unwrap();

        assert_eq!(
            load_workspace_metadata(&root).pinned,
            vec!["notes/todo.md".to_string()]
        );
    }

    #[test]
    fn relocate_rewrites_archived_pinned_and_last_opened() {
        let mut meta = WorkspaceMetadata {
            archived: vec!["keep.md".to_string(), "old.md".to_string()],
            pinned: vec!["old.md".to_string()],
            last_opened: Some("old.md".to_string()),
            ..WorkspaceMetadata::default()
        };

        meta.relocate("old.md", "new.md");

        assert_eq!(
            meta.archived,
            vec!["keep.md".to_string(), "new.md".to_string()]
        );
        assert_eq!(meta.pinned, vec!["new.md".to_string()]);
        assert_eq!(meta.last_opened, Some("new.md".to_string()));
    }

    #[test]
    fn relocate_is_a_no_op_when_from_is_absent() {
        let mut meta = WorkspaceMetadata {
            archived: vec!["a.md".to_string()],
            pinned: vec!["b.md".to_string()],
            last_opened: Some("c.md".to_string()),
            ..WorkspaceMetadata::default()
        };

        meta.relocate("missing.md", "new.md");

        assert_eq!(meta.archived, vec!["a.md".to_string()]);
        assert_eq!(meta.pinned, vec!["b.md".to_string()]);
        assert_eq!(meta.last_opened, Some("c.md".to_string()));
    }

    #[test]
    fn relocate_preserves_order_among_sibling_entries() {
        let mut meta = WorkspaceMetadata {
            pinned: vec![
                "a.md".to_string(),
                "sub/b.md".to_string(),
                "c.md".to_string(),
            ],
            ..WorkspaceMetadata::default()
        };

        meta.relocate("sub/b.md", "sub/renamed.md");

        assert_eq!(
            meta.pinned,
            vec![
                "a.md".to_string(),
                "sub/renamed.md".to_string(),
                "c.md".to_string(),
            ]
        );
    }

    #[test]
    fn ac_o_4_corrupt_empty_and_unknown_version_workspace_json_fall_back_to_defaults_without_touching_markdown()
    {
        let cases = [
            ("corrupt-json", "{not valid json"),
            ("empty-file", ""),
            ("missing-version", r#"{"archived":["a.md"],"lastOpened":"note.md"}"#),
            (
                "unknown-future-version",
                r#"{"version":999,"archived":["a.md"],"lastOpened":"note.md"}"#,
            ),
            (
                "unknown-zero-version",
                r#"{"version":0,"archived":["a.md"],"lastOpened":"note.md"}"#,
            ),
        ];

        for (label, payload) in cases {
            let root = temp_dir(&format!("settings-ac-o-4-{label}"));
            let top_note = root.join("note.md");
            let nested_dir = root.join("sub");
            let nested_note = nested_dir.join("deep.md");
            std::fs::create_dir_all(&nested_dir).unwrap();
            let top_bytes = "# Top note\r\n本文\r\n".as_bytes();
            let nested_bytes = "# Nested\nkeep me untouched\n".as_bytes();
            std::fs::write(&top_note, top_bytes).unwrap();
            std::fs::write(&nested_note, nested_bytes).unwrap();

            std::fs::create_dir_all(root.join(WORKSPACE_DIR)).unwrap();
            std::fs::write(metadata_path(&root), payload).unwrap();

            let loaded = load_workspace_metadata(&root);
            assert_eq!(
                loaded,
                WorkspaceMetadata::default(),
                "case {label} should fall back to defaults"
            );
            assert_eq!(
                std::fs::read(&top_note).unwrap(),
                top_bytes,
                "case {label} must not modify top-level markdown"
            );
            assert_eq!(
                std::fs::read(&nested_note).unwrap(),
                nested_bytes,
                "case {label} must not modify nested markdown"
            );

            let _ = std::fs::remove_dir_all(&root);
        }
    }

    #[test]
    fn ac_o_5_saved_workspace_json_contains_version() {
        let root = temp_dir("settings-ac-o-5-version");
        let meta = WorkspaceMetadata {
            last_opened: Some("notes/welcome.md".to_string()),
            ..WorkspaceMetadata::default()
        };
        save_workspace_metadata(&root, &meta).unwrap();

        let raw = std::fs::read_to_string(metadata_path(&root)).unwrap();
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["version"], serde_json::json!(WORKSPACE_METADATA_VERSION));
        assert_eq!(parsed["lastOpened"], serde_json::json!("notes/welcome.md"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn ac_o_3_ac_h_11_round_trips_settings_theme_palette_and_last_opened() {
        let app_dir = temp_dir("settings-ac-o-3-app");
        let root = temp_dir("settings-ac-o-3-ws");

        let app_settings = serde_json::json!({
            "theme": "dark",
            "palette": "ocean",
            "fontSize": 16,
            "openLastNoteOnLaunch": true,
            "lastWorkspace": root.display().to_string(),
        });
        save_app_settings(&app_dir, &app_settings).unwrap();
        assert_eq!(load_app_settings(&app_dir), app_settings);

        // 壊れた settings.json でも panic せず Null を返す。
        std::fs::write(app_dir.join("settings.json"), "{corrupt").unwrap();
        assert_eq!(load_app_settings(&app_dir), Value::Null);
        std::fs::write(app_dir.join("settings.json"), "").unwrap();
        assert_eq!(load_app_settings(&app_dir), Value::Null);

        let meta = WorkspaceMetadata {
            archived: vec!["old.md".to_string()],
            pinned: vec!["pinned.md".to_string()],
            last_opened: Some("docs/spec.md".to_string()),
            expanded_folders: vec!["docs".to_string()],
            ..WorkspaceMetadata::default()
        };
        save_workspace_metadata(&root, &meta).unwrap();
        assert_eq!(load_workspace_metadata(&root), meta);

        let _ = std::fs::remove_dir_all(&app_dir);
        let _ = std::fs::remove_dir_all(&root);
    }
}
