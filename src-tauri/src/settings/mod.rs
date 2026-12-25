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

/// 外部の書き手との採番衝突時に連番を取り直す最大回数。
const MAX_TARGET_ALLOC_RETRIES: usize = 64;

/// 別窓の退避・付け替え・掃除で名前の採番が重ならないよう直列化する。
static DISCARDED_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
static STASH_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscardedRecord {
    #[serde(flatten)]
    snapshot: RecoverySnapshot,
    /// 同一退避の識別子。付け替え（relocate）で旧削除失敗や中断により新旧コピーが
    /// 両方残っても同じ退避として識別し、重複を 50 件枠に数えず解消する（#138）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stash_id: Option<String>,
    /// 付け替え世代。初回退避は 0、relocate のたびに単調増加し、大きい方が正となる。
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    relocation_gen: u64,
}

fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

fn new_stash_id(stamp: u64) -> String {
    let seq = STASH_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("s-{}-{}-{}-{}", std::process::id(), stamp, nanos, seq)
}

/// 退避ファイル 1 件の論理識別子を返す。
/// `stash_id` が無い旧版ファイルでも、物理ファイル名と本文・メタのハッシュから決定論的に導出し、
/// relocate 後の新コピーへ引き継ぐことで同一退避の重複を確実に識別する。
/// 別々の退避は同時刻・同一本文でも物理ファイル名が異なるため、別識別子として保護される。
fn effective_stash_id(file: &Path, record: &DiscardedRecord) -> String {
    if let Some(id) = &record.stash_id {
        if !id.is_empty() {
            return id.clone();
        }
    }
    let name = file
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut hasher = blake3::Hasher::new();
    hasher.update(name.as_bytes());
    hasher.update(b"\0");
    hasher.update(&record.snapshot.saved_at.to_le_bytes());
    hasher.update(b"\0");
    hasher.update(record.snapshot.content.as_bytes());
    if let Some(base) = &record.snapshot.base {
        hasher.update(b"\0");
        hasher.update(&base.modified_at.to_le_bytes());
        hasher.update(&base.size.to_le_bytes());
        hasher.update(base.content_hash.as_bytes());
    }
    format!("legacy-{}", hasher.finalize().to_hex())
}

fn write_discarded_record_new(path: &Path, record: &DiscardedRecord) -> Result<()> {
    let text = serde_json::to_string(record).map_err(|e| NativeError::IoError {
        message: e.to_string(),
    })?;
    crate::filesystem::atomic::write_atomic_new(path, text.as_bytes())
}

fn move_without_overwrite(source: &Path, target: &Path) -> Result<()> {
    match std::fs::hard_link(source, target) {
        Ok(()) => {
            if let Err(e) = std::fs::remove_file(source) {
                let _ = std::fs::remove_file(target);
                return Err(NativeError::from_io(&e, source));
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::Unsupported => {
            let bytes = std::fs::read(source).map_err(|err| NativeError::from_io(&err, source))?;
            crate::filesystem::atomic::write_atomic_new(target, &bytes)?;
            if let Err(err) = std::fs::remove_file(source) {
                let _ = std::fs::remove_file(target);
                return Err(NativeError::from_io(&err, source));
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            Err(NativeError::from_io(&e, target))
        }
        Err(e) => Err(NativeError::from_io(&e, source)),
    }
}

fn next_discarded_target(
    discarded: &Path,
    stamp: u64,
    key: &str,
    reserved: &[PathBuf],
) -> Result<PathBuf> {
    let mut target = discarded.join(format!("{stamp}-{key}.json"));
    let mut n = 1usize;
    loop {
        if !reserved.contains(&target) {
            match std::fs::symlink_metadata(&target) {
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(target),
                Err(e) => return Err(NativeError::from_io(&e, &target)),
            }
        }
        target = discarded.join(format!("{stamp}-{key}-{n}.json"));
        n += 1;
    }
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
    store_discarded(dir, doc_path, |target, _, _| {
        move_without_overwrite(&source, target)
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
    store_discarded(dir, doc_path, |target, saved_at, stash_id| {
        write_discarded_record_new(
            target,
            &DiscardedRecord {
                snapshot: RecoverySnapshot {
                    path: doc_path.display().to_string(),
                    content: content.clone(),
                    saved_at,
                    base: Some(expected.clone()),
                },
                stash_id: Some(stash_id.to_string()),
                relocation_gen: 0,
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
    store_discarded(dir, doc_path, |target, saved_at, stash_id| {
        write_discarded_record_new(
            target,
            &DiscardedRecord {
                snapshot: RecoverySnapshot {
                    path: doc_path.display().to_string(),
                    content: content.clone(),
                    saved_at,
                    base: base.clone(),
                },
                stash_id: Some(stash_id.to_string()),
                relocation_gen: 0,
            },
        )
    })
}

/// 別窓の退避と名前の採番・掃除が重ならないよう直列化する。
fn store_discarded(
    dir: &Path,
    doc_path: &Path,
    mut store: impl FnMut(&Path, u64, &str) -> Result<()>,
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
    let stash_id = new_stash_id(stamp);
    let mut reserved = Vec::new();
    let mut attempts = 0usize;
    let target = loop {
        let candidate = next_discarded_target(&discarded, stamp, &stem, &reserved)?;
        reserved.push(candidate.clone());
        match store(&candidate, stamp, &stash_id) {
            Ok(()) => break candidate,
            Err(NativeError::AlreadyExists { .. }) if attempts < MAX_TARGET_ALLOC_RETRIES => {
                attempts += 1;
                continue;
            }
            Err(e) => return Err(e),
        }
    };
    // 時計が戻った場合や同時刻の退避でも、いま残した版を掃除しない。
    prune_discarded(&discarded, DISCARDED_RECOVERY_LIMIT, &target);
    Ok(())
}

struct DiscardedEntry {
    file: PathBuf,
    stamp: u64,
    stash_id: String,
    record: DiscardedRecord,
}

fn parse_discarded_filename(file: &Path, key: &str) -> Option<u64> {
    if file.extension().and_then(|s| s.to_str()) != Some("json") {
        return None;
    }
    // 名前は `{時刻}-{鍵}[-連番].json`。鍵が違えば本文を読まない。
    let (stamp, rest) = file.file_stem()?.to_str()?.split_once('-')?;
    let at = stamp.parse().ok()?;
    let key_matches = rest == key
        || rest
            .strip_prefix(key)
            .is_some_and(|suffix| suffix.starts_with('-'));
    key_matches.then_some(at)
}

/// 付け替え用の厳格な列挙。壊れた JSON・非 UTF-8 ファイルは無視して残すが、
/// ディレクトリ列挙やファイル読取の I/O エラー（ロック等）は必ず呼び出し元へ返す。
fn collect_discarded_for_relocate(discarded: &Path, doc_path: &Path) -> Result<Vec<DiscardedEntry>> {
    let key = blake3::hash(doc_path.display().to_string().as_bytes()).to_hex();
    let dir_entries = match std::fs::read_dir(discarded) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(NativeError::from_io(&e, discarded)),
    };
    let mut result = Vec::new();
    for entry_res in dir_entries {
        let entry = entry_res.map_err(|e| NativeError::from_io(&e, discarded))?;
        let file = entry.path();
        let Some(stamp) = parse_discarded_filename(&file, key.as_str()) else {
            continue;
        };
        let bytes = std::fs::read(&file).map_err(|e| NativeError::from_io(&e, &file))?;
        let Ok(record) = serde_json::from_slice::<DiscardedRecord>(&bytes) else {
            continue;
        };
        if Path::new(&record.snapshot.path) != doc_path {
            continue;
        }
        let stash_id = effective_stash_id(&file, &record);
        result.push(DiscardedEntry {
            file,
            stamp,
            stash_id,
            record,
        });
    }
    result.sort_by(|a, b| a.file.cmp(&b.file));
    Ok(result)
}

fn file_matches_record(path: &Path, expected: &DiscardedRecord) -> bool {
    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    let Ok(actual) = serde_json::from_slice::<DiscardedRecord>(&bytes) else {
        return false;
    };
    expected.stash_id.is_some()
        && actual.stash_id == expected.stash_id
        && actual.relocation_gen == expected.relocation_gen
        && actual.snapshot.path == expected.snapshot.path
}

/// Rename に追随して、`recovery/discarded/` の退避ファイルを新しいパスの鍵と
/// `snapshot.path` へ置換なしの原子的書込で付け替える（#138）。
///
/// 不変条件: どの失敗経路でも、すでに退避された本文は消さず（旧パス側または新パス側の
/// どちらかに必ず残り）、`to` 側の既存退避や他書き手が置換したファイルも上書き・削除しない。
/// 列挙・読取の I/O 失敗時は部分移行せず旧ファイル全件を保ったままエラーを返す。旧ファイル
/// 削除失敗や中断で新旧コピーが両方残っても、中身を読んで確認した同一 `stash_id` として識別し、
/// 再 Rename での重複増殖や掃除での別文書削除を起こさない（読取不能な回は掃除自体を保留する）。
pub fn relocate_discarded(dir: &Path, from: &Path, to: &Path) -> Result<()> {
    relocate_discarded_with(dir, from, to, write_discarded_record_new)
}

fn relocate_discarded_with(
    dir: &Path,
    from: &Path,
    to: &Path,
    mut write: impl FnMut(&Path, &DiscardedRecord) -> Result<()>,
) -> Result<()> {
    let from_str = from.display().to_string();
    let to_str = to.display().to_string();
    if from_str == to_str {
        return Ok(());
    }

    let _guard = DISCARDED_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let discarded = dir.join("recovery").join("discarded");
    let from_entries = collect_discarded_for_relocate(&discarded, from)?;
    if from_entries.is_empty() {
        return Ok(());
    }
    let to_entries = collect_discarded_for_relocate(&discarded, to)?;

    let mut to_by_id: std::collections::HashMap<&str, Vec<&DiscardedEntry>> =
        std::collections::HashMap::new();
    for entry in &to_entries {
        to_by_id
            .entry(entry.stash_id.as_str())
            .or_default()
            .push(entry);
    }

    // `from` 側を `stash_id` 単位にまとめる（決定論的な順序を保つ）。
    let mut group_order: Vec<String> = Vec::new();
    let mut from_by_id: std::collections::HashMap<String, Vec<&DiscardedEntry>> =
        std::collections::HashMap::new();
    for entry in &from_entries {
        if !from_by_id.contains_key(&entry.stash_id) {
            group_order.push(entry.stash_id.clone());
        }
        from_by_id
            .entry(entry.stash_id.clone())
            .or_default()
            .push(entry);
    }

    let mut writes: Vec<(u64, DiscardedRecord)> = Vec::new();
    let mut to_remove_after_commit: Vec<PathBuf> = Vec::new();

    for stash_id in group_order {
        let group = &from_by_id[&stash_id];
        // 同一 stash_id 内で最も世代が新しいものを正とする。
        let rep = *group
            .iter()
            .max_by(|a, b| {
                a.record
                    .relocation_gen
                    .cmp(&b.record.relocation_gen)
                    .then_with(|| a.file.cmp(&b.file))
            })
            .expect("group is non-empty");
        for entry in group {
            to_remove_after_commit.push(entry.file.clone());
        }

        let existing_to = to_by_id.get(stash_id.as_str());
        let to_max_gen = existing_to
            .and_then(|list| list.iter().map(|e| e.record.relocation_gen).max());

        if let Some(max_to_gen) = to_max_gen {
            if max_to_gen > rep.record.relocation_gen {
                // 既に `to` 側へより新しい世代が確定済み。再書込は不要で、旧コピーのみ掃除する。
                if let Some(list) = existing_to {
                    for e in list {
                        if e.record.relocation_gen < max_to_gen {
                            to_remove_after_commit.push(e.file.clone());
                        }
                    }
                }
                continue;
            }
            // 逆向き Rename 等で `to` 側に同世代以下の古い残骸がある場合は、より新しい世代を
            // 書き切ったあとに旧残骸も併せて削除する。
            if let Some(list) = existing_to {
                for e in list {
                    to_remove_after_commit.push(e.file.clone());
                }
            }
        }

        let next_gen = rep
            .record
            .relocation_gen
            .max(to_max_gen.unwrap_or(0))
            .saturating_add(1);
        let mut updated_snapshot = rep.record.snapshot.clone();
        updated_snapshot.path = to_str.clone();
        writes.push((
            rep.stamp,
            DiscardedRecord {
                snapshot: updated_snapshot,
                stash_id: Some(stash_id),
                relocation_gen: next_gen,
            },
        ));
    }

    let new_key = blake3::hash(to_str.as_bytes()).to_hex();
    let mut written: Vec<(PathBuf, &DiscardedRecord)> = Vec::with_capacity(writes.len());
    let mut reserved: Vec<PathBuf> = Vec::with_capacity(writes.len());

    for (stamp, updated) in &writes {
        let mut attempts = 0usize;
        let committed = loop {
            let target =
                match next_discarded_target(&discarded, *stamp, new_key.as_str(), &reserved) {
                    Ok(t) => t,
                    Err(e) => break Err(e),
                };
            reserved.push(target.clone());
            match write(&target, updated) {
                Ok(()) => break Ok(target),
                Err(NativeError::AlreadyExists { .. }) if attempts < MAX_TARGET_ALLOC_RETRIES => {
                    attempts += 1;
                    continue;
                }
                Err(e) => {
                    // 確定後にエラーを返した経路（atomic.rs:98 相当）でも、今回自分で作った
                    // 同一 stash_id・世代のファイルが実際に出来ていればロールバック対象に含める。
                    // 外部の書き手が置いた別ファイルには絶対に触れない。
                    if file_matches_record(&target, updated) {
                        written.push((target, updated));
                    }
                    break Err(e);
                }
            }
        };

        match committed {
            Ok(target) => written.push((target, updated)),
            Err(e) => {
                for (created, expected) in written.iter().rev() {
                    if !file_matches_record(created, expected) {
                        log::warn!(
                            "退避本文の付け替え中断後の片付けを保留しました（内容不一致または読取不可）: {}",
                            created.display()
                        );
                        continue;
                    }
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
        }
    }

    for old_file in to_remove_after_commit {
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
/// 同一文書内に同一 `stash_id` の重複コピーがある場合は最新世代の 1 件だけ返す。
pub fn list_discarded(dir: &Path, doc_path: &Path) -> Vec<(PathBuf, u64, RecoverySnapshot)> {
    let key = blake3::hash(doc_path.display().to_string().as_bytes()).to_hex();
    let Ok(entries) = std::fs::read_dir(dir.join("recovery").join("discarded")) else {
        return Vec::new();
    };
    let mut best_by_id: std::collections::HashMap<String, (PathBuf, u64, DiscardedRecord)> =
        std::collections::HashMap::new();
    for entry in entries.filter_map(|e| e.ok()) {
        let file = entry.path();
        let Some(at) = parse_discarded_filename(&file, key.as_str()) else {
            continue;
        };
        let Ok(bytes) = std::fs::read(&file) else {
            continue;
        };
        let Ok(record) = serde_json::from_slice::<DiscardedRecord>(&bytes) else {
            continue;
        };
        if Path::new(&record.snapshot.path) != doc_path {
            continue;
        }
        let stash_id = effective_stash_id(&file, &record);
        match best_by_id.get(&stash_id) {
            Some((existing_file, _, existing_rec))
                if (existing_rec.relocation_gen, existing_file)
                    >= (record.relocation_gen, &file) => {}
            _ => {
                best_by_id.insert(stash_id, (file, at, record));
            }
        }
    }
    best_by_id
        .into_values()
        .map(|(file, at, record)| (file, at, record.snapshot))
        .collect()
}

/// 名前の先頭が退避した時刻なので、論理的な退避（同一 `stash_id` は 1 件）単位で
/// 上限 `keep` を判定し、古いものから消す。
///
/// 不変条件:
/// - 中身を読んで `stash_id` / `relocation_gen` の同一性を確認できないファイルは、
///   ファイル名一致だけでは重複とみなさず削除しない。
/// - 列挙・メタデータ取得・ファイル読取の I/O エラー（ロック等。恒久的な破損 JSON・
///   非 UTF-8 とは区別）が 1 件でもあった回は、論理件数と重複関係が確定しないため
///   削除（重複掃除・50 件掃除とも）を保留し、次に正常に読めた回で掃除する。
fn prune_discarded(discarded: &Path, keep: usize, newest: &Path) {
    let Ok(entries) = std::fs::read_dir(discarded) else {
        return;
    };

    struct FileInfo {
        path: PathBuf,
        name: String,
        stamp: u128,
        stash_id: Option<String>,
        relocation_gen: u64,
    }

    let mut infos: Vec<FileInfo> = Vec::new();

    for entry_res in entries {
        let Ok(entry) = entry_res else {
            return;
        };
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) == Some("tmp") {
            continue;
        }
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => return,
        };
        if !meta.is_file() {
            if path.extension().and_then(|s| s.to_str()) == Some("json") {
                return;
            }
            continue;
        }

        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let stamp: u128 = name
            .split('-')
            .next()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let Ok(bytes) = std::fs::read(&path) else {
            return;
        };
        let (stash_id, relocation_gen) = match serde_json::from_slice::<DiscardedRecord>(&bytes) {
            Ok(rec) => (Some(effective_stash_id(&path, &rec)), rec.relocation_gen),
            Err(_) => (None, 0),
        };
        infos.push(FileInfo {
            path,
            name,
            stamp,
            stash_id,
            relocation_gen,
        });
    }

    if infos.is_empty() {
        return;
    }

    let mut groups_map: std::collections::HashMap<String, Vec<FileInfo>> =
        std::collections::HashMap::new();
    for info in infos {
        let key = match info.stash_id {
            Some(ref id) => format!("id:{id}"),
            None => format!("file:{}", info.name),
        };
        groups_map.entry(key).or_default().push(info);
    }

    let mut logical_groups: Vec<(bool, u128, String, Vec<PathBuf>)> =
        Vec::with_capacity(groups_map.len());
    for (_, mut group) in groups_map {
        if group.len() > 1 {
            group.sort_by(|a, b| {
                (b.path == newest)
                    .cmp(&(a.path == newest))
                    .then_with(|| b.relocation_gen.cmp(&a.relocation_gen))
                    .then_with(|| b.name.cmp(&a.name))
            });
            let mut kept_paths = vec![group[0].path.clone()];
            for dup in group.iter().skip(1) {
                if std::fs::remove_file(&dup.path).is_err() {
                    kept_paths.push(dup.path.clone());
                }
            }
            let canonical = &group[0];
            let contains_newest = group.iter().any(|f| f.path == newest);
            logical_groups.push((
                contains_newest,
                canonical.stamp,
                canonical.name.clone(),
                kept_paths,
            ));
        } else {
            let only = &group[0];
            logical_groups.push((
                only.path == newest,
                only.stamp,
                only.name.clone(),
                vec![only.path.clone()],
            ));
        }
    }

    if logical_groups.len() <= keep {
        return;
    }
    logical_groups.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    let excess = logical_groups.len() - keep;
    for (_, _, _, paths) in logical_groups.into_iter().take(excess) {
        for path in paths {
            let _ = std::fs::remove_file(path);
        }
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
        let partial_fail = relocate_discarded_with(&dir, from, to, |path, record| {
            calls += 1;
            if calls == 1 {
                write_discarded_record_new(path, record)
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

    /// P1 #1 (#138): 旧ファイル削除失敗や中断で新旧コピーが両方残っても、次の退避の掃除で
    /// 重複を 50 件枠に数えず、別文書の退避本文（最新 50 件内）を消さない。
    /// 同時刻の別々の退避は同一視せず両方保護する。
    #[test]
    fn ac_s_13_relocate_discarded_delete_failure_and_interruption_do_not_evict_other_docs_on_prune() {
        let dir = temp_dir("relocate-discarded-prune-dedup");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();

        let other = Path::new("C:/notes/other.md");
        let from = Path::new("C:/notes/a.md");
        let to = Path::new("C:/notes/A.md");
        let other_key = blake3::hash(other.display().to_string().as_bytes()).to_hex();
        let old_key = blake3::hash(from.display().to_string().as_bytes()).to_hex();

        for i in 1..=48u64 {
            write_snapshot_at(
                &discarded.join(format!("{i}-{other_key}.json")),
                &RecoverySnapshot {
                    path: other.display().to_string(),
                    content: format!("OTHER_{i}"),
                    saved_at: i,
                    base: None,
                },
            )
            .unwrap();
        }
        let old_m = discarded.join(format!("49-{old_key}.json"));
        write_snapshot_at(
            &old_m,
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "DRAFT_M".into(),
                saved_at: 49,
                base: None,
            },
        )
        .unwrap();

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // FILE_SHARE_READ (1) | FILE_SHARE_WRITE (2) = 3: 削除だけ拒む。
            let _lock = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(3)
                .open(&old_m)
                .unwrap();
            relocate_discarded(&dir, from, to).unwrap();
            // ロック中は旧・新コピーが両方ディスク上に残る。
            assert!(old_m.exists());
            assert_eq!(list_discarded(&dir, to).len(), 1);
            // ロックを解く前に 50 件目の退避と掃除が走っても、別文書の 48 件は 1 件も消えない。
            set_aside_body(&dir, to, "NEW_STASH_50".into(), None).unwrap();
            let other_while_locked: Vec<String> = list_discarded(&dir, other)
                .into_iter()
                .map(|(_, _, s)| s.content)
                .collect();
            assert_eq!(other_while_locked.len(), 48);
            for i in 1..=48u64 {
                assert!(other_while_locked.contains(&format!("OTHER_{i}")));
            }
        }
        #[cfg(not(windows))]
        {
            // 非 Windows では新側書込後・旧側削除前の中断状態を再現する。
            let old_bytes = std::fs::read(&old_m).unwrap();
            relocate_discarded(&dir, from, to).unwrap();
            std::fs::write(&old_m, old_bytes).unwrap();
            assert!(old_m.exists());
            set_aside_body(&dir, to, "NEW_STASH_50".into(), None).unwrap();
        }

        // ロック解除後に次の掃除（50 件枠内の再確認）: ここでは 51 件目を足して初めて
        // 時刻 1 だけが消え、旧重複も片付くことを全件の本文で照合する。
        set_aside_body(&dir, to, "NEW_STASH_51".into(), None).unwrap();
        assert!(!old_m.exists());
        assert!(list_discarded(&dir, from).is_empty());

        let mut other_after: Vec<String> = list_discarded(&dir, other)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        other_after.sort();
        let mut expected_other: Vec<String> = (2..=48).map(|i| format!("OTHER_{i}")).collect();
        expected_other.sort();
        assert_eq!(other_after, expected_other);

        let mut to_after: Vec<String> = list_discarded(&dir, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        to_after.sort();
        assert_eq!(to_after, vec!["DRAFT_M", "NEW_STASH_50", "NEW_STASH_51"]);

        // 別々の退避は同時刻・同一本文でも統合せず両方保護する。
        let dir2 = temp_dir("relocate-discarded-same-ts-distinct");
        let disc2 = dir2.join("recovery").join("discarded");
        std::fs::create_dir_all(&disc2).unwrap();
        for i in 1..=47u64 {
            write_snapshot_at(
                &disc2.join(format!("{i}-{other_key}.json")),
                &RecoverySnapshot {
                    path: other.display().to_string(),
                    content: format!("OTHER_{i}"),
                    saved_at: i,
                    base: None,
                },
            )
            .unwrap();
        }
        write_snapshot_at(
            &disc2.join(format!("49-{old_key}.json")),
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "SAME_BODY".into(),
                saved_at: 49,
                base: None,
            },
        )
        .unwrap();
        write_snapshot_at(
            &disc2.join(format!("49-{old_key}-1.json")),
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "SAME_BODY".into(),
                saved_at: 49,
                base: None,
            },
        )
        .unwrap();
        relocate_discarded(&dir2, from, to).unwrap();
        set_aside_body(&dir2, to, "NEW_50".into(), None).unwrap();
        assert_eq!(list_discarded(&dir2, other).len(), 47);
        let mut to2_bodies: Vec<String> = list_discarded(&dir2, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        to2_bodies.sort();
        assert_eq!(to2_bodies, vec!["NEW_50", "SAME_BODY", "SAME_BODY"]);

        let _ = std::fs::remove_dir_all(dir);
        let _ = std::fs::remove_dir_all(dir2);
    }

    /// P1 #1 (#138): 移動先に同時刻の B がある状態で旧削除に失敗したあと、
    /// 逆向き・順向きの再 Rename や同方向の再試行を行っても `[B, M, M]` に増殖しない。
    #[test]
    fn ac_s_13_relocate_discarded_round_trip_after_delete_failure_does_not_duplicate() {
        let dir = temp_dir("relocate-discarded-roundtrip-dedup");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();

        let from = Path::new("C:/notes/a.md");
        let to = Path::new("C:/notes/A.md");
        let old_key = blake3::hash(from.display().to_string().as_bytes()).to_hex();
        let new_key = blake3::hash(to.display().to_string().as_bytes()).to_hex();

        write_snapshot_at(
            &discarded.join(format!("1000-{new_key}.json")),
            &RecoverySnapshot {
                path: to.display().to_string(),
                content: "B".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();
        let old_m = discarded.join(format!("1000-{old_key}.json"));
        write_snapshot_at(
            &old_m,
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "M".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let _lock = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(3)
                .open(&old_m)
                .unwrap();
            relocate_discarded(&dir, from, to).unwrap();
            assert!(old_m.exists());
        }
        #[cfg(not(windows))]
        {
            let old_bytes = std::fs::read(&old_m).unwrap();
            relocate_discarded(&dir, from, to).unwrap();
            std::fs::write(&old_m, old_bytes).unwrap();
        }

        // 逆向き（A -> a）→ 順向き（a -> A）に再 Rename しても `[B, M]` の 2 件のまま。
        relocate_discarded(&dir, to, from).unwrap();
        relocate_discarded(&dir, from, to).unwrap();

        assert!(list_discarded(&dir, from).is_empty());
        let mut bodies: Vec<String> = list_discarded(&dir, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        bodies.sort();
        assert_eq!(bodies, vec!["B", "M"]);
        assert_eq!(std::fs::read_dir(&discarded).unwrap().count(), 2);

        // 同方向の再試行でも重複させずに旧コピーだけを掃除する。
        let stale_old = discarded.join(format!("1000-{old_key}.json"));
        write_snapshot_at(
            &stale_old,
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "M".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();
        relocate_discarded(&dir, from, to).unwrap();
        assert!(!stale_old.exists());
        let mut retry_bodies: Vec<String> = list_discarded(&dir, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        retry_bodies.sort();
        assert_eq!(retry_bodies, vec!["B", "M"]);
        assert_eq!(std::fs::read_dir(&discarded).unwrap().count(), 2);

        let _ = std::fs::remove_dir_all(dir);
    }

    /// P1 #2 (#138): 読取やディレクトリ列挙の I/O 失敗時は部分移行を成功扱いにせず、
    /// 旧ファイル一式を保持したままエラーを返す（壊れた JSON とは明確に区別する）。
    #[test]
    fn ac_s_13_relocate_discarded_read_or_dir_failure_keeps_all_old_files_and_returns_err() {
        let dir = temp_dir("relocate-discarded-read-fail");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();

        let from = Path::new("C:/notes/a.md");
        let to = Path::new("C:/notes/b.md");
        let old_key = blake3::hash(from.display().to_string().as_bytes()).to_hex();

        let m1 = discarded.join(format!("1000-{old_key}.json"));
        let m2 = discarded.join(format!("2000-{old_key}.json"));
        write_snapshot_at(
            &m1,
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "M1".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();
        write_snapshot_at(
            &m2,
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "M2".into(),
                saved_at: 2000,
                base: None,
            },
        )
        .unwrap();

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // M1 だけ share_mode(0) で排他ロックして読取を拒む。
            let lock = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&m1)
                .unwrap();
            let err = relocate_discarded(&dir, from, to);
            assert!(err.is_err(), "expected read I/O error, got {err:?}");
            drop(lock);

            // 部分移行されず、新側は空・旧側に M1/M2 が全件残る。
            assert!(list_discarded(&dir, to).is_empty());
            let mut old_bodies: Vec<String> = list_discarded(&dir, from)
                .into_iter()
                .map(|(_, _, s)| s.content)
                .collect();
            old_bodies.sort();
            assert_eq!(old_bodies, vec!["M1", "M2"]);
        }

        // OS 非依存: 鍵に一致するエントリの読取 I/O 失敗（ディレクトリを置く）でも部分移行しない。
        let unreadable_entry = discarded.join(format!("1500-{old_key}.json"));
        std::fs::create_dir(&unreadable_entry).unwrap();
        let err = relocate_discarded(&dir, from, to);
        assert!(err.is_err(), "expected entry read error, got {err:?}");
        assert!(list_discarded(&dir, to).is_empty());
        assert_eq!(list_discarded(&dir, from).len(), 2);
        std::fs::remove_dir(&unreadable_entry).unwrap();

        // 一方で壊れた JSON と非 UTF-8 は読取成功・パース失敗として区別し、残したまま正常分を移行する。
        let corrupt_json = discarded.join(format!("3000-{old_key}.json"));
        let invalid_utf8 = discarded.join(format!("4000-{old_key}.json"));
        std::fs::write(&corrupt_json, "{corrupt").unwrap();
        std::fs::write(&invalid_utf8, [0xffu8, 0xfe]).unwrap();
        relocate_discarded(&dir, from, to).unwrap();
        assert!(corrupt_json.exists());
        assert!(invalid_utf8.exists());
        let mut moved_bodies: Vec<String> = list_discarded(&dir, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        moved_bodies.sort();
        assert_eq!(moved_bodies, vec!["M1", "M2"]);

        // ディレクトリ列挙エラー（discarded が通常ファイルで read_dir 失敗）も Ok(()) にせず Err。
        let dir_blocked = temp_dir("relocate-discarded-dir-fail");
        std::fs::create_dir_all(dir_blocked.join("recovery")).unwrap();
        std::fs::write(dir_blocked.join("recovery").join("discarded"), "not a dir").unwrap();
        assert!(relocate_discarded(&dir_blocked, from, to).is_err());

        let _ = std::fs::remove_dir_all(dir);
        let _ = std::fs::remove_dir_all(dir_blocked);
    }

    /// 採番直後の外部書き手との競合（AlreadyExists）で既存ファイルを上書きせず連番再試行し、
    /// また確定後にエラーを返した経路（atomic.rs:98 相当）でも新設ファイルを含めてロールバックする。
    #[test]
    fn ac_s_13_relocate_discarded_concurrent_target_race_and_post_commit_error_preserve_all_bodies()
    {
        let dir = temp_dir("relocate-discarded-race-and-postcommit");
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
                content: "M_FROM_A".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();

        // 1 回目の書込直前に別の書き手が同名 B を置いても上書きせず、連番で M も残す。
        let mut injected_race = false;
        relocate_discarded_with(&dir, from, to, |path, record| {
            if !injected_race {
                injected_race = true;
                write_snapshot_at(
                    path,
                    &RecoverySnapshot {
                        path: to.display().to_string(),
                        content: "RACED_B".into(),
                        saved_at: 1000,
                        base: None,
                    },
                )
                .unwrap();
            }
            write_discarded_record_new(path, record)
        })
        .unwrap();

        let mut after_race: Vec<String> = list_discarded(&dir, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        after_race.sort();
        assert_eq!(after_race, vec!["M_FROM_A", "RACED_B"]);
        assert!(discarded.join(format!("1000-{new_key}.json")).exists());
        assert!(discarded.join(format!("1000-{new_key}-1.json")).exists());

        // 確定後にエラーを返した経路（atomic.rs:98 相当）でも、今回作った 2 件目も含めてロールバックする。
        let dir2 = temp_dir("relocate-discarded-post-commit-err");
        let disc2 = dir2.join("recovery").join("discarded");
        std::fs::create_dir_all(&disc2).unwrap();
        write_snapshot_at(
            &disc2.join(format!("1000-{old_key}.json")),
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "OLD_1".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();
        write_snapshot_at(
            &disc2.join(format!("2000-{old_key}.json")),
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "OLD_2".into(),
                saved_at: 2000,
                base: None,
            },
        )
        .unwrap();
        write_snapshot_at(
            &disc2.join(format!("1000-{new_key}.json")),
            &RecoverySnapshot {
                path: to.display().to_string(),
                content: "EXISTING_B".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();

        let mut call_idx = 0usize;
        let err = relocate_discarded_with(&dir2, from, to, |path, record| {
            call_idx += 1;
            write_discarded_record_new(path, record)?;
            if call_idx == 2 {
                // ファイルは確定済みだが直後にエラーを返す（metadata 失敗等）。
                return Err(NativeError::IoError {
                    message: "simulated post-commit metadata failure".into(),
                });
            }
            Ok(())
        });
        assert!(err.is_err());
        assert!(!disc2.join(format!("1000-{new_key}-1.json")).exists());
        assert!(!disc2.join(format!("2000-{new_key}.json")).exists());
        let to2: Vec<String> = list_discarded(&dir2, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(to2, vec!["EXISTING_B"]);
        let mut from2: Vec<String> = list_discarded(&dir2, from)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        from2.sort();
        assert_eq!(from2, vec!["OLD_1", "OLD_2"]);

        let _ = std::fs::remove_dir_all(dir);
        let _ = std::fs::remove_dir_all(dir2);
    }

    /// P1 ① (#138 再レビュー): 旧削除失敗で新旧コピーが残った状態で、新側コピーが読取不能
    /// （Windows の share_mode(0) 等）の回に掃除が走っても、掃除を保留して別文書の最新 50 件内
    /// 本文を 1 件も消さない。ロック解除後の次回退避・掃除で重複を解消し全本文を保つ。
    #[test]
    fn ac_s_13_prune_discarded_defers_when_new_copy_is_unreadable_and_dedups_after_unlock() {
        let dir = temp_dir("relocate-discarded-prune-new-locked");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();

        let other = Path::new("C:/notes/other.md");
        let from = Path::new("C:/notes/a.md");
        let to = Path::new("C:/notes/A.md");
        let other_key = blake3::hash(other.display().to_string().as_bytes()).to_hex();
        let old_key = blake3::hash(from.display().to_string().as_bytes()).to_hex();
        let new_key = blake3::hash(to.display().to_string().as_bytes()).to_hex();

        for i in 1..=48u64 {
            write_snapshot_at(
                &discarded.join(format!("{i}-{other_key}.json")),
                &RecoverySnapshot {
                    path: other.display().to_string(),
                    content: format!("OTHER_{i}"),
                    saved_at: i,
                    base: None,
                },
            )
            .unwrap();
        }
        let old_m = discarded.join(format!("49-{old_key}.json"));
        write_snapshot_at(
            &old_m,
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "DRAFT_M".into(),
                saved_at: 49,
                base: None,
            },
        )
        .unwrap();

        // 1. 旧 M の削除を拒んだ状態で a.md -> A.md を実行し、新旧コピーが両方残る状態を作る。
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let old_lock = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(3)
                .open(&old_m)
                .unwrap();
            relocate_discarded(&dir, from, to).unwrap();
            drop(old_lock);
        }
        #[cfg(not(windows))]
        {
            let old_bytes = std::fs::read(&old_m).unwrap();
            relocate_discarded(&dir, from, to).unwrap();
            std::fs::write(&old_m, old_bytes).unwrap();
        }

        let new_m = discarded.join(format!("49-{new_key}.json"));
        assert!(old_m.exists());
        assert!(new_m.exists());

        // 2. 新 M を読取不可（share_mode(0)）にした状態で 50 件目 N を退避しても掃除が保留され、
        // 別文書の時刻 1（OTHER_1）を含む全 48 件が残る。
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let new_lock = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&new_m)
                .unwrap();
            set_aside_body(&dir, to, "NEW_STASH_50".into(), None).unwrap();
            drop(new_lock);
        }
        #[cfg(not(windows))]
        {
            let unreadable = discarded.join("9999999999999-unreadable.json");
            std::fs::create_dir(&unreadable).unwrap();
            set_aside_body(&dir, to, "NEW_STASH_50".into(), None).unwrap();
            std::fs::remove_dir(&unreadable).unwrap();
        }

        assert!(old_m.exists());
        assert!(new_m.exists());
        let other_after_50: Vec<String> = list_discarded(&dir, other)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(other_after_50.len(), 48);
        for i in 1..=48u64 {
            assert!(
                other_after_50.contains(&format!("OTHER_{i}")),
                "missing OTHER_{i}"
            );
        }

        // 3. ロック解除後の 51 件目で初めて重複（old_m）を片付け、時刻 1（OTHER_1）のみを押し出す。
        set_aside_body(&dir, to, "NEW_STASH_51".into(), None).unwrap();
        assert!(!old_m.exists());
        assert!(list_discarded(&dir, from).is_empty());

        let mut other_after_51: Vec<String> = list_discarded(&dir, other)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        other_after_51.sort();
        let mut expected_51: Vec<String> = (2..=48).map(|i| format!("OTHER_{i}")).collect();
        expected_51.sort();
        assert_eq!(other_after_51, expected_51);

        let mut to_after_51: Vec<String> = list_discarded(&dir, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        to_after_51.sort();
        assert_eq!(to_after_51, vec!["DRAFT_M", "NEW_STASH_50", "NEW_STASH_51"]);

        // OS 非依存: 読取不能な `.json` エントリ（ディレクトリ）がある間も掃除を保留し、解消後に掃除する。
        let blocker = discarded.join("9999999999998-blocked.json");
        std::fs::create_dir(&blocker).unwrap();
        set_aside_body(&dir, to, "NEW_STASH_52".into(), None).unwrap();
        let other_blocked: Vec<String> = list_discarded(&dir, other)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(other_blocked.len(), 47);
        assert!(other_blocked.contains(&"OTHER_2".to_string()));

        std::fs::remove_dir(&blocker).unwrap();
        set_aside_body(&dir, to, "NEW_STASH_53".into(), None).unwrap();
        let mut other_after_53: Vec<String> = list_discarded(&dir, other)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        other_after_53.sort();
        let mut expected_53: Vec<String> = (4..=48).map(|i| format!("OTHER_{i}")).collect();
        expected_53.sort();
        assert_eq!(other_after_53, expected_53);

        let _ = std::fs::remove_dir_all(dir);
    }

    /// P1 ② (#138 再レビュー): `a -> b`, `c -> a` の順で旧ファイル名が別退避 X に再利用され、
    /// X が読取拒否・削除許可（Windows の share_mode(4) 等）で開かれた状態で掃除が走っても、
    /// ファイル名一致だけで X を重複と誤認して削除しない。ロック解除後の次回退避・掃除でも
    /// 全本文（a の X、b の M・N・N2）が保たれる。
    #[test]
    fn ac_s_13_prune_discarded_does_not_delete_reused_filename_when_unreadable() {
        let dir = temp_dir("relocate-discarded-reused-filename");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();

        let doc_a = Path::new("C:/notes/a.md");
        let doc_b = Path::new("C:/notes/b.md");
        let doc_c = Path::new("C:/notes/c.md");
        let key_a = blake3::hash(doc_a.display().to_string().as_bytes()).to_hex();
        let key_b = blake3::hash(doc_b.display().to_string().as_bytes()).to_hex();
        let key_c = blake3::hash(doc_c.display().to_string().as_bytes()).to_hex();

        write_snapshot_at(
            &discarded.join(format!("49-{key_a}.json")),
            &RecoverySnapshot {
                path: doc_a.display().to_string(),
                content: "STASH_M".into(),
                saved_at: 49,
                base: None,
            },
        )
        .unwrap();
        write_snapshot_at(
            &discarded.join(format!("49-{key_c}.json")),
            &RecoverySnapshot {
                path: doc_c.display().to_string(),
                content: "STASH_X".into(),
                saved_at: 49,
                base: None,
            },
        )
        .unwrap();

        relocate_discarded(&dir, doc_a, doc_b).unwrap();
        relocate_discarded(&dir, doc_c, doc_a).unwrap();

        let x_at_a = discarded.join(format!("49-{key_a}.json"));
        let m_at_b = discarded.join(format!("49-{key_b}.json"));
        assert!(x_at_a.exists());
        assert!(m_at_b.exists());

        // 旧実装の JSON に残っていた `relocatedFrom` フィールドが存在しても、名前一致で消さない。
        let mut m_val: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&m_at_b).unwrap()).unwrap();
        m_val["relocatedFrom"] = serde_json::json!(format!("49-{key_a}.json"));
        crate::filesystem::atomic::write_atomic(&m_at_b, m_val.to_string().as_bytes()).unwrap();

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // FILE_SHARE_DELETE (4): 読取拒否・削除許可。
            let x_lock = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(4)
                .open(&x_at_a)
                .unwrap();
            set_aside_body(&dir, doc_b, "STASH_N".into(), None).unwrap();
            drop(x_lock);
        }
        #[cfg(not(windows))]
        {
            set_aside_body(&dir, doc_b, "STASH_N".into(), None).unwrap();
        }

        assert!(x_at_a.exists());
        let a_after: Vec<String> = list_discarded(&dir, doc_a)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(a_after, vec!["STASH_X"]);

        let mut b_after: Vec<String> = list_discarded(&dir, doc_b)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        b_after.sort();
        assert_eq!(b_after, vec!["STASH_M", "STASH_N"]);

        // ロック解除後の次回退避・掃除でも X・M・N・N2 がすべて残る。
        set_aside_body(&dir, doc_b, "STASH_N2".into(), None).unwrap();
        let a_final: Vec<String> = list_discarded(&dir, doc_a)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(a_final, vec!["STASH_X"]);

        let mut b_final: Vec<String> = list_discarded(&dir, doc_b)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        b_final.sort();
        assert_eq!(b_final, vec!["STASH_M", "STASH_N", "STASH_N2"]);

        let _ = std::fs::remove_dir_all(dir);
    }

    /// P2 ① (#138 再レビュー): Phase 1 の 1 件目が確定した直後に別書き手が同パスを別の本文 B へ
    /// 置換（または読取不能化）し、2 件目で失敗してロールバックしても、レコード識別子が一致しない
    /// ファイルは削除せず B と旧 2 件をすべて残す。
    #[test]
    fn ac_s_13_relocate_discarded_rollback_preserves_file_replaced_by_other_writer() {
        let dir = temp_dir("relocate-discarded-rollback-replaced");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();

        let from = Path::new("C:/notes/a.md");
        let to = Path::new("C:/notes/b.md");
        let old_key = blake3::hash(from.display().to_string().as_bytes()).to_hex();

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

        let mut calls = 0usize;
        let mut first_target: Option<PathBuf> = None;
        let err = relocate_discarded_with(&dir, from, to, |path, record| {
            calls += 1;
            if calls == 1 {
                write_discarded_record_new(path, record)?;
                first_target = Some(path.to_path_buf());
                Ok(())
            } else {
                let replaced = first_target.as_ref().unwrap();
                let other_b = DiscardedRecord {
                    snapshot: RecoverySnapshot {
                        path: to.display().to_string(),
                        content: "OTHER_WRITER_B".into(),
                        saved_at: 1000,
                        base: None,
                    },
                    stash_id: Some("other-writer-stash-b".into()),
                    relocation_gen: 0,
                };
                let json = serde_json::to_string(&other_b).unwrap();
                crate::filesystem::atomic::write_atomic(replaced, json.as_bytes()).unwrap();
                let verified: DiscardedRecord =
                    serde_json::from_slice(&std::fs::read(replaced).unwrap()).unwrap();
                assert_eq!(verified.snapshot.content, "OTHER_WRITER_B");
                Err(NativeError::IoError {
                    message: "injected failure on 2nd after external replace".into(),
                })
            }
        });
        assert!(err.is_err());

        let replaced = first_target.as_ref().unwrap();
        assert!(replaced.exists());
        let to_bodies: Vec<String> = list_discarded(&dir, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(to_bodies, vec!["OTHER_WRITER_B"]);

        let mut from_bodies: Vec<String> = list_discarded(&dir, from)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        from_bodies.sort();
        assert_eq!(from_bodies, vec!["OLD_1", "OLD_2"]);

        // Windows: 確定済みの 1 件目がロールバック時に読取不可（share_mode(4)）で所有確認できない場合も消さない。
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let dir_locked = temp_dir("relocate-discarded-rollback-unreadable");
            let disc_locked = dir_locked.join("recovery").join("discarded");
            std::fs::create_dir_all(&disc_locked).unwrap();
            write_snapshot_at(
                &disc_locked.join(format!("1000-{old_key}.json")),
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "OLD_1".into(),
                    saved_at: 1000,
                    base: None,
                },
            )
            .unwrap();
            write_snapshot_at(
                &disc_locked.join(format!("2000-{old_key}.json")),
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "OLD_2".into(),
                    saved_at: 2000,
                    base: None,
                },
            )
            .unwrap();

            let mut locked_calls = 0usize;
            let mut locked_first: Option<PathBuf> = None;
            let mut hold_lock: Option<std::fs::File> = None;
            let locked_err = relocate_discarded_with(&dir_locked, from, to, |path, record| {
                locked_calls += 1;
                if locked_calls == 1 {
                    write_discarded_record_new(path, record)?;
                    locked_first = Some(path.to_path_buf());
                    Ok(())
                } else {
                    let target1 = locked_first.as_ref().unwrap();
                    hold_lock = Some(
                        std::fs::OpenOptions::new()
                            .read(true)
                            .share_mode(4)
                            .open(target1)
                            .unwrap(),
                    );
                    Err(NativeError::IoError {
                        message: "injected failure on 2nd while 1st unreadable".into(),
                    })
                }
            });
            drop(hold_lock);
            assert!(locked_err.is_err());
            assert!(locked_first.as_ref().unwrap().exists());
            assert_eq!(list_discarded(&dir_locked, from).len(), 2);
            let _ = std::fs::remove_dir_all(dir_locked);
        }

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
