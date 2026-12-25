//! Settings と Workspace metadata。
//!
//! - App settings: OS の App Data 配下（`architecture/interfaces.md` §10）
//! - Workspace metadata: `.quiet/workspace.json`（U-012）
//!
//! 2 つは別 transaction。metadata が壊れても Markdown 本文へ影響しない（§13）。

use crate::errors::{NativeError, Result};
use crate::filesystem::DiskRevision;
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
    /// この本文が元にしたディスクの版（#76）。原本がこの版から変わっていれば、Frontend は
    /// 復元した本文の保存をこの版で照合し、競合にする（保存済みの新版を古い控えで上書きしない）。
    /// v0.1.9 までの snapshot には無いので既定値（None）で読む。
    #[serde(default)]
    pub base: Option<DiskRevision>,
}

pub fn write_recovery(dir: &Path, snapshot: &RecoverySnapshot) -> Result<()> {
    let path = recovery_path(dir, Path::new(&snapshot.path));
    write_snapshot_at(&path, snapshot)
}

fn write_snapshot_at(path: &Path, snapshot: &RecoverySnapshot) -> Result<()> {
    let text = serde_json::to_string(snapshot).map_err(|e| NativeError::IoError {
        message: e.to_string(),
    })?;
    crate::filesystem::atomic::write_atomic(path, text.as_bytes())?;
    Ok(())
}

/// 正常 save のあとに snapshot を消す（AC-O-2）。
///
/// 元から無ければ成功。消せなかったら呼び出し元へ返す（#76）。捨てると、消えたと思った
/// 古い snapshot が次回の起動で復元候補として出る。
pub fn clear_recovery(dir: &Path, doc_path: &Path) -> Result<()> {
    let path = recovery_path(dir, doc_path);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(NativeError::from_io(&e, &path)),
    }
}

/// その文書の snapshot を 1 件読む。無い・読めない・別の文書のもの（hash の衝突）なら None。
pub fn read_recovery(dir: &Path, doc_path: &Path) -> Option<RecoverySnapshot> {
    let text = std::fs::read_to_string(recovery_path(dir, doc_path)).ok()?;
    let snapshot = serde_json::from_str::<RecoverySnapshot>(&text).ok()?;
    if Path::new(&snapshot.path) == doc_path {
        Some(snapshot)
    } else {
        None
    }
}

/// 明示的に破棄した snapshot を残しておく件数（ADR-035）。
pub const DISCARDED_RECOVERY_LIMIT: usize = 50;

/// 別窓の退避・付け替え・掃除で名前の採番が重ならないよう直列化する。
static DISCARDED_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn next_discarded_target(
    discarded: &Path,
    stamp: u64,
    key: &str,
    reserved: &[PathBuf],
) -> PathBuf {
    let mut target = discarded.join(format!("{stamp}-{key}.json"));
    let mut n = 1usize;
    while target.symlink_metadata().is_ok() || reserved.contains(&target) {
        target = discarded.join(format!("{stamp}-{key}-{n}.json"));
        n += 1;
    }
    target
}

/// ユーザーが破棄を選んだ snapshot を、消さずに `recovery/discarded/` へ退避する（ADR-035）。
///
/// 復元の候補からは外れるが、本文は App Data に残る。退避に失敗したら元の snapshot を
/// 消さずにエラーを返す（文章を失う方向へは倒さない）。古いものから
/// `DISCARDED_RECOVERY_LIMIT` 件を超えた分だけ消す。
pub fn discard_recovery(dir: &Path, doc_path: &Path) -> Result<()> {
    let source = recovery_path(dir, doc_path);
    if !source.exists() {
        return Ok(());
    }
    store_discarded(dir, doc_path, |target, _| {
        std::fs::rename(&source, target).map_err(|e| NativeError::from_io(&e, &source))
    })
}

/// 「自分の変更を残す」で選んだ外部版だけを退避する。原稿の控えは一時置き場にも使わない。
pub fn backup_external_revision(dir: &Path, doc_path: &Path, expected: DiskRevision) -> Result<()> {
    // 照合したバイト列そのものを残す。BOM・改行も含め、照合後の読み直しはしない。
    let content = std::fs::read_to_string(doc_path).map_err(|e| NativeError::from_io(&e, doc_path))?;
    if crate::filesystem::hash_bytes(content.as_bytes()) != expected.content_hash {
        return Err(NativeError::Conflict {
            path: doc_path.display().to_string(),
        });
    }
    store_discarded(dir, doc_path, |target, saved_at| {
        write_snapshot_at(
            target,
            &RecoverySnapshot {
                path: doc_path.display().to_string(),
                content,
                saved_at,
                base: Some(expected),
            },
        )
    })
}

/// 渡された本文を直接 `recovery/discarded/` に退避する（ADR-040）。原稿の控えは一時置き場にも使わない。
pub fn set_aside_body(
    dir: &Path,
    doc_path: &Path,
    content: String,
    base: Option<DiskRevision>,
) -> Result<()> {
    store_discarded(dir, doc_path, |target, saved_at| {
        write_snapshot_at(
            target,
            &RecoverySnapshot {
                path: doc_path.display().to_string(),
                content,
                saved_at,
                base,
            },
        )
    })
}

/// 別窓の退避と名前の採番・掃除が重ならないよう直列化する。
fn store_discarded(
    dir: &Path,
    doc_path: &Path,
    store: impl FnOnce(&Path, u64) -> Result<()>,
) -> Result<()> {
    let _guard = DISCARDED_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let discarded = dir.join("recovery").join("discarded");
    std::fs::create_dir_all(&discarded).map_err(|e| NativeError::from_io(&e, &discarded))?;
    let stem = recovery_path(dir, doc_path)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let target = next_discarded_target(&discarded, stamp, &stem, &[]);
    store(&target, stamp)?;
    // 時計が戻った場合や同時刻の退避でも、いま残した版を掃除しない。
    prune_discarded(&discarded, DISCARDED_RECOVERY_LIMIT, &target);
    Ok(())
}

/// Rename に追随して、`recovery/discarded/` の退避ファイルを新しいパスの鍵と
/// `snapshot.path` へ atomic write で付け替える（#138）。
///
/// 不変条件: どの失敗経路でも、すでに退避された本文は消さず（旧パス側または新パス側の
/// どちらかに必ず残り）、`to` 側の既存退避も上書きしない。
/// まず全件を新パス側へ原子的に書き切ってから旧ファイルを消す。途中で失敗したら今回
/// 新設した分だけを戻し、旧ファイルは 1 件も消さずにエラーを返す。
pub fn relocate_discarded(dir: &Path, from: &Path, to: &Path) -> Result<()> {
    relocate_discarded_with(dir, from, to, write_snapshot_at)
}

fn relocate_discarded_with(
    dir: &Path,
    from: &Path,
    to: &Path,
    mut write: impl FnMut(&Path, &RecoverySnapshot) -> Result<()>,
) -> Result<()> {
    let from_str = from.display().to_string();
    let to_str = to.display().to_string();
    if from_str == to_str {
        return Ok(());
    }

    let _guard = DISCARDED_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut entries = list_discarded(dir, from);
    if entries.is_empty() {
        return Ok(());
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    let discarded = dir.join("recovery").join("discarded");
    let new_key = blake3::hash(to_str.as_bytes()).to_hex();
    let mut written: Vec<PathBuf> = Vec::with_capacity(entries.len());

    for (_, stamp, snapshot) in &entries {
        let target = next_discarded_target(&discarded, *stamp, new_key.as_str(), &written);
        let mut updated = snapshot.clone();
        updated.path = to_str.clone();
        if let Err(e) = write(&target, &updated) {
            for created in written.iter().rev() {
                if let Err(back) = std::fs::remove_file(created) {
                    log::warn!(
                        "退避本文の付け替え中断後の片付けに失敗しました: {}: {}",
                        created.display(),
                        back.kind()
                    );
                }
            }
            return Err(e);
        }
        written.push(target);
    }

    for (old_file, _, _) in entries {
        if let Err(e) = std::fs::remove_file(&old_file) {
            log::warn!(
                "付け替え済みの旧退避ファイルを削除できませんでした: {}: {}",
                old_file.display(),
                e.kind()
            );
        }
    }

    Ok(())
}

/// その文書の退避を、ファイルと退避した時刻の組で返す（順序は決めない。ADR-037 §4）。
/// 読めないもの・別の文書のものは外す。退避には触れない。
pub fn list_discarded(dir: &Path, doc_path: &Path) -> Vec<(PathBuf, u64, RecoverySnapshot)> {
    let key = blake3::hash(doc_path.display().to_string().as_bytes()).to_hex();
    let Ok(entries) = std::fs::read_dir(dir.join("recovery").join("discarded")) else {
        return Vec::new();
    };
    entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let file = e.path();
            if file.extension().and_then(|s| s.to_str()) != Some("json") {
                return None;
            }
            // 名前は `{時刻}-{鍵}[-連番].json`。鍵が違えば本文を読まない。
            let (stamp, rest) = file.file_stem()?.to_str()?.split_once('-')?;
            let at = stamp.parse().ok()?;
            let key_matches = rest == key.as_str()
                || rest
                    .strip_prefix(key.as_str())
                    .is_some_and(|suffix| suffix.starts_with('-'));
            if !key_matches {
                return None;
            }
            let text = std::fs::read_to_string(&file).ok()?;
            let snapshot = serde_json::from_str::<RecoverySnapshot>(&text).ok()?;
            (Path::new(&snapshot.path) == doc_path).then_some((file, at, snapshot))
        })
        .collect()
}

/// 名前の先頭が退避した時刻なので、その時刻の古いものから消す。
fn prune_discarded(discarded: &Path, keep: usize, newest: &Path) {
    let Ok(entries) = std::fs::read_dir(discarded) else {
        return;
    };
    let mut files: Vec<PathBuf> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .collect();
    if files.len() <= keep {
        return;
    }
    files.sort_by_key(|p| {
        let name = p
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let stamp: u128 = name
            .split('-')
            .next()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        (p == newest, stamp, name)
    });
    let excess = files.len() - keep;
    for path in files.into_iter().take(excess) {
        let _ = std::fs::remove_file(path);
    }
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

    fn snapshot(path: &str, content: &str) -> RecoverySnapshot {
        RecoverySnapshot {
            path: path.to_string(),
            content: content.to_string(),
            saved_at: 1,
            base: None,
        }
    }

    #[test]
    fn reads_v019_recovery_without_rewriting_the_note() {
        // v0.1.9 (c574ee9) の出力を現行の recovery_path / write_recovery を通さず作る。
        let dir = temp_dir("recovery-v019");
        let doc = dir.join("日本語.md");
        let original = "\u{feff}# 原本\r\n";
        std::fs::write(&doc, original).unwrap();
        let path = doc.display().to_string();
        let key = blake3::hash(path.as_bytes()).to_hex();
        let recovery = dir.join("recovery");
        std::fs::create_dir(&recovery).unwrap();
        let file = recovery.join(format!("{key}.json"));
        let json = serde_json::json!({
            "path": path,
            "content": "# 原本\n書きかけ",
            "savedAt": 1_790_000_000_123_u64,
        });
        std::fs::write(&file, json.to_string()).unwrap();

        let snapshot = read_recovery(&dir, &doc).unwrap();
        assert_eq!(snapshot.path, path);
        assert_eq!(snapshot.content, "# 原本\n書きかけ");
        assert_eq!(snapshot.saved_at, 1_790_000_000_123);
        assert_eq!(snapshot.base, None);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), json.to_string());
        discard_recovery(&dir, &doc).unwrap();
        assert!(!file.exists());
        assert_eq!(std::fs::read_to_string(&doc).unwrap(), original);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn recovery_snapshot_is_read_back_by_document_path() {
        let dir = temp_dir("recovery-read");
        let doc = Path::new("C:/notes/a.md");
        assert!(read_recovery(&dir, doc).is_none());

        write_recovery(&dir, &snapshot("C:/notes/a.md", "unsaved")).unwrap();

        assert_eq!(read_recovery(&dir, doc).unwrap().content, "unsaved");
        assert!(read_recovery(&dir, Path::new("C:/notes/b.md")).is_none());
    }

    /// AC-O-2: 正常 save のあとに呼ぶ clear_recovery で、snapshot はディスクから消える。
    #[test]
    fn cleared_recovery_snapshot_is_gone() {
        let dir = temp_dir("recovery-clear");
        let doc = Path::new("C:/notes/a.md");
        write_recovery(&dir, &snapshot("C:/notes/a.md", "unsaved")).unwrap();

        clear_recovery(&dir, doc).unwrap();

        assert!(read_recovery(&dir, doc).is_none());
        assert!(list_recovery(&dir).is_empty());
        assert!(!recovery_path(&dir, doc).exists());
        // 元から無いなら成功（保存のたびに呼ぶため）。
        clear_recovery(&dir, doc).unwrap();
    }

    /// #76: 消せなかったことを呼び出し元へ返す。黙って捨てると、古い snapshot が残ったまま
    /// 消えたものとして扱われる。
    #[test]
    fn failed_recovery_clear_is_reported() {
        let dir = temp_dir("recovery-clear-fail");
        let doc = Path::new("C:/notes/a.md");
        // remove_file はディレクトリを消せない（OS を問わず NotFound 以外のエラー）。
        std::fs::create_dir_all(recovery_path(&dir, doc)).unwrap();

        assert!(clear_recovery(&dir, doc).is_err());
        assert!(recovery_path(&dir, doc).exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// #76: 元にした版を書いて読み戻せる。
    #[test]
    fn recovery_snapshot_keeps_its_base_revision() {
        let dir = temp_dir("recovery-base");
        let doc = Path::new("C:/notes/a.md");
        let base = DiskRevision {
            modified_at: 10,
            size: 3,
            content_hash: "abc".to_string(),
        };
        write_recovery(
            &dir,
            &RecoverySnapshot {
                base: Some(base.clone()),
                ..snapshot("C:/notes/a.md", "unsaved")
            },
        )
        .unwrap();

        assert_eq!(read_recovery(&dir, doc).unwrap().base, Some(base));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// ADR-035: 破棄を選んでも本文は消さず、復元の候補から外して退避する。
    #[test]
    fn discarded_recovery_snapshot_is_kept_aside_not_deleted() {
        let dir = temp_dir("recovery-discard");
        let doc = Path::new("C:/notes/a.md");
        write_recovery(&dir, &snapshot("C:/notes/a.md", "書きかけ")).unwrap();

        discard_recovery(&dir, doc).unwrap();

        assert!(read_recovery(&dir, doc).is_none());
        assert!(list_recovery(&dir).is_empty());
        let kept: Vec<_> = std::fs::read_dir(dir.join("recovery").join("discarded"))
            .unwrap()
            .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap())
            .collect();
        assert_eq!(kept.len(), 1);
        assert!(kept[0].contains("書きかけ"));
        // 無いものを破棄しても失敗しない。
        discard_recovery(&dir, doc).unwrap();
    }

    #[test]
    fn external_backup_preserves_live_snapshot_and_checks_revision() {
        let dir = temp_dir("external-backup");
        let doc = dir.join("a.md");
        let path = doc.to_str().unwrap();
        let original = "\u{feff}外部版 B\r\n";
        std::fs::write(&doc, original).unwrap();
        let revision = crate::filesystem::current_revision(&doc).unwrap();
        write_recovery(&dir, &snapshot(path, "未保存の A")).unwrap();
        let live = recovery_path(&dir, &doc);
        let before = std::fs::read(&live).unwrap();
        let discarded = dir.join("recovery/discarded");

        // 退避先を作れない。原稿の控えにも原本にも触れない。
        std::fs::write(&discarded, "blocked").unwrap();
        assert!(backup_external_revision(&dir, &doc, revision.clone()).is_err());
        assert_eq!(std::fs::read(&live).unwrap(), before);
        assert_eq!(std::fs::read_to_string(&doc).unwrap(), original);
        std::fs::remove_file(&discarded).unwrap();

        backup_external_revision(&dir, &doc, revision.clone()).unwrap();
        std::fs::write(&doc, "外部版 C").unwrap();
        assert!(matches!(
            backup_external_revision(&dir, &doc, revision.clone()),
            Err(NativeError::Conflict { .. })
        ));
        let backups: Vec<_> = std::fs::read_dir(discarded)
            .unwrap()
            .map(|e| {
                let data = std::fs::read(e.unwrap().path()).unwrap();
                serde_json::from_slice::<RecoverySnapshot>(&data).unwrap()
            })
            .collect();
        assert_eq!(backups.len(), 1);
        assert_eq!(backups[0].path, path);
        assert_eq!(backups[0].content, original);
        assert_eq!(backups[0].base, Some(revision));
        assert_eq!(std::fs::read(&live).unwrap(), before);
        assert_eq!(std::fs::read_to_string(&doc).unwrap(), "外部版 C");
    }

    /// ADR-040: 原稿の控えを 1 バイトも動かさずに、別の本文を退避する。失敗しても同じ。
    #[test]
    fn set_aside_body_never_touches_live_snapshot() {
        let dir = temp_dir("set-aside-body");
        let doc = Path::new("C:/notes/a.md");
        let base = DiskRevision {
            modified_at: 10,
            size: 3,
            content_hash: "abc".to_string(),
        };
        write_recovery(&dir, &snapshot("C:/notes/a.md", "追記のある原稿")).unwrap();
        let live = recovery_path(&dir, doc);
        let before = std::fs::read(&live).unwrap();
        let discarded = dir.join("recovery/discarded");

        std::fs::write(&discarded, "blocked").unwrap();
        assert!(set_aside_body(&dir, doc, "M".to_string(), None).is_err());
        assert_eq!(std::fs::read(&live).unwrap(), before);
        std::fs::remove_file(&discarded).unwrap();

        set_aside_body(&dir, doc, "M".to_string(), Some(base.clone())).unwrap();
        assert_eq!(std::fs::read(&live).unwrap(), before);
        let kept: Vec<_> = std::fs::read_dir(&discarded)
            .unwrap()
            .map(|e| {
                let data = std::fs::read(e.unwrap().path()).unwrap();
                serde_json::from_slice::<RecoverySnapshot>(&data).unwrap()
            })
            .collect();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].path, "C:/notes/a.md");
        assert_eq!(kept[0].content, "M");
        assert_eq!(kept[0].base, Some(base));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn discarded_recovery_snapshots_keep_only_the_newest() {
        let dir = temp_dir("recovery-prune");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();
        for i in 0..5u32 {
            std::fs::write(discarded.join(format!("{}-k.json", 100 + i)), "{}").unwrap();
        }

        prune_discarded(&discarded, 3, &discarded.join("104-k.json"));

        let mut names: Vec<_> = std::fs::read_dir(&discarded)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, vec!["102-k.json", "103-k.json", "104-k.json"]);

        // 時計が戻り、新しい退避に古い時刻が付いても、直後の掃除では消さない。
        let latest = discarded.join("099-k.json");
        std::fs::write(&latest, "{}").unwrap();
        prune_discarded(&discarded, 3, &latest);
        assert!(latest.exists());
        assert!(!discarded.join("102-k.json").exists());
    }

    #[test]
    fn ac_s_13_relocate_discarded_moves_key_and_path_without_touching_others() {
        let dir = temp_dir("relocate-discarded-ok");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();

        let from = Path::new("C:/notes/a.md");
        let to = Path::new("C:/notes/renamed.md");
        let other = Path::new("C:/notes/other.md");
        let base = DiskRevision {
            modified_at: 42,
            size: 5,
            content_hash: "abc".into(),
        };

        let old_key = blake3::hash(from.display().to_string().as_bytes()).to_hex();
        let new_key = blake3::hash(to.display().to_string().as_bytes()).to_hex();
        let other_key = blake3::hash(other.display().to_string().as_bytes()).to_hex();

        write_snapshot_at(
            &discarded.join(format!("1000-{old_key}.json")),
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "DRAFT_M_1".into(),
                saved_at: 1000,
                base: Some(base.clone()),
            },
        )
        .unwrap();
        write_snapshot_at(
            &discarded.join(format!("2000-{old_key}.json")),
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "\u{feff}EXTERNAL_CRLF\r\n".into(),
                saved_at: 2000,
                base: None,
            },
        )
        .unwrap();
        write_snapshot_at(
            &discarded.join(format!("1500-{other_key}.json")),
            &RecoverySnapshot {
                path: other.display().to_string(),
                content: "OTHER_DOC".into(),
                saved_at: 1500,
                base: None,
            },
        )
        .unwrap();
        // 同じ鍵でも壊れた JSON には触れない（消さない）。
        let corrupt = discarded.join(format!("3000-{old_key}.json"));
        std::fs::write(&corrupt, "{corrupt").unwrap();

        relocate_discarded(&dir, from, to).unwrap();

        assert!(list_discarded(&dir, from).is_empty());
        assert!(!discarded.join(format!("1000-{old_key}.json")).exists());
        assert!(!discarded.join(format!("2000-{old_key}.json")).exists());
        assert!(corrupt.exists());

        let mut moved = list_discarded(&dir, to);
        moved.sort_by_key(|(_, at, _)| *at);
        assert_eq!(moved.len(), 2);
        assert_eq!(moved[0].0, discarded.join(format!("1000-{new_key}.json")));
        assert_eq!(moved[0].1, 1000);
        assert_eq!(moved[0].2.path, to.display().to_string());
        assert_eq!(moved[0].2.content, "DRAFT_M_1");
        assert_eq!(moved[0].2.saved_at, 1000);
        assert_eq!(moved[0].2.base, Some(base));

        assert_eq!(moved[1].0, discarded.join(format!("2000-{new_key}.json")));
        assert_eq!(moved[1].1, 2000);
        assert_eq!(moved[1].2.path, to.display().to_string());
        assert_eq!(moved[1].2.content, "\u{feff}EXTERNAL_CRLF\r\n");

        let others = list_discarded(&dir, other);
        assert_eq!(others.len(), 1);
        assert_eq!(others[0].2.content, "OTHER_DOC");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ac_s_13_relocate_discarded_handles_same_timestamp_collision_and_case_rename() {
        let dir = temp_dir("relocate-discarded-collision");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();

        let from = Path::new("C:/notes/a.md");
        let to = Path::new("C:/notes/A.md");
        let old_key = blake3::hash(from.display().to_string().as_bytes()).to_hex();
        let new_key = blake3::hash(to.display().to_string().as_bytes()).to_hex();

        // 移動先に同一タイムスタンプの退避が既にある状態。
        let existing_target = discarded.join(format!("1000-{new_key}.json"));
        write_snapshot_at(
            &existing_target,
            &RecoverySnapshot {
                path: to.display().to_string(),
                content: "EXISTING_AT_TO".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();
        write_snapshot_at(
            &discarded.join(format!("1000-{old_key}.json")),
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "MOVED_FROM_A".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();

        // 同一パス文字列は no-op。
        relocate_discarded(&dir, from, from).unwrap();
        assert_eq!(list_discarded(&dir, from).len(), 1);

        // 大小文字のみの Rename でも鍵と path を付け替え、既存の同名退避を上書きしない。
        relocate_discarded(&dir, from, to).unwrap();

        assert!(list_discarded(&dir, from).is_empty());
        let mut after: Vec<String> = list_discarded(&dir, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        after.sort();
        assert_eq!(after, vec!["EXISTING_AT_TO", "MOVED_FROM_A"]);
        assert!(existing_target.exists());
        assert!(discarded.join(format!("1000-{new_key}-1.json")).exists());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ac_s_13_relocate_discarded_partial_failure_keeps_all_old_files_and_cleans_new() {
        let dir = temp_dir("relocate-discarded-partial-fail");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();

        let from = Path::new("C:/notes/a.md");
        let to = Path::new("C:/notes/b.md");
        let old_key = blake3::hash(from.display().to_string().as_bytes()).to_hex();
        let new_key = blake3::hash(to.display().to_string().as_bytes()).to_hex();

        write_snapshot_at(
            &discarded.join(format!("1000-{old_key}.json")),
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "OLD_1".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();
        write_snapshot_at(
            &discarded.join(format!("2000-{old_key}.json")),
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "OLD_2".into(),
                saved_at: 2000,
                base: None,
            },
        )
        .unwrap();
        // 移動先の既存退避はロールバックで消してはならない。
        write_snapshot_at(
            &discarded.join(format!("1000-{new_key}.json")),
            &RecoverySnapshot {
                path: to.display().to_string(),
                content: "EXISTING_B".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();

        // 1 件目で失敗しても旧ファイルは全て残る。
        let first_fail = relocate_discarded_with(&dir, from, to, |_, _| {
            Err(NativeError::IoError {
                message: "injected failure on 1st".into(),
            })
        });
        assert!(first_fail.is_err());
        assert_eq!(list_discarded(&dir, from).len(), 2);
        assert_eq!(list_discarded(&dir, to).len(), 1);

        // 2 件目で部分失敗: 1 件目の新設分は戻し、旧ファイル 2 件と既存 B はすべて無傷で残る。
        let mut calls = 0usize;
        let partial_fail = relocate_discarded_with(&dir, from, to, |path, snapshot| {
            calls += 1;
            if calls == 1 {
                write_snapshot_at(path, snapshot)
            } else {
                Err(NativeError::IoError {
                    message: "injected failure on 2nd".into(),
                })
            }
        });
        assert!(partial_fail.is_err());

        let mut old_contents: Vec<String> = list_discarded(&dir, from)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        old_contents.sort();
        assert_eq!(old_contents, vec!["OLD_1", "OLD_2"]);

        let target_contents: Vec<String> = list_discarded(&dir, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(target_contents, vec!["EXISTING_B"]);
        assert!(!discarded.join(format!("1000-{new_key}-1.json")).exists());

        let _ = std::fs::remove_dir_all(dir);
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
