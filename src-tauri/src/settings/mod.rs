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
    let _guard = RECOVERY_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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
    let _guard = RECOVERY_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = recovery_path(dir, doc_path);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(NativeError::from_io(&e, &path)),
    }
}

/// その文書の snapshot を 1 件読む。無い・読めない・別の文書のもの（hash の衝突）なら None。
pub fn read_recovery(dir: &Path, doc_path: &Path) -> Option<RecoverySnapshot> {
    let _guard = RECOVERY_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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

/// live recovery（`recovery/{key}.json`）の読み書き・削除・退避を直列化する。
/// `DISCARDED_LOCK` と同時に取る箇所では、必ず `RECOVERY_LOCK` → `DISCARDED_LOCK` の順に取る。
static RECOVERY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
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
    /// 作成・付け替え時の改名系譜エポック（#138）。
    /// 物理付け替えに失敗した旧文書と、後から旧パス名を使い始めた別文書を時系列で分離する。
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    lineage_epoch: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LineageStep {
    from: String,
    to: String,
    at_epoch: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LineageJournal {
    next_epoch: u64,
    #[serde(default)]
    steps: Vec<LineageStep>,
}

fn lineage_path(dir: &Path) -> PathBuf {
    // `recovery/` や `recovery/discarded/` のファイル列挙に影響させないよう App Data 直下に置く。
    dir.join("recovery-lineage.json")
}

fn load_lineage(dir: &Path) -> Result<LineageJournal> {
    let path = lineage_path(dir);
    match std::fs::read(&path) {
        Ok(bytes) => match serde_json::from_slice::<LineageJournal>(&bytes) {
            Ok(journal) => Ok(journal),
            Err(e) => {
                log::warn!(
                    "recovery lineage journal is broken, falling back to empty: {e}"
                );
                Ok(LineageJournal::default())
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(LineageJournal::default()),
        Err(e) => Err(NativeError::from_io(&e, &path)),
    }
}

fn load_lineage_best_effort(dir: &Path) -> Option<LineageJournal> {
    let path = lineage_path(dir);
    match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice::<LineageJournal>(&bytes)
            .ok()
            .or_else(|| Some(LineageJournal::default())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(LineageJournal::default()),
        Err(_) => None,
    }
}

fn save_lineage(dir: &Path, journal: &LineageJournal) -> Result<()> {
    let path = lineage_path(dir);
    let bytes = serde_json::to_vec(journal).map_err(|e| NativeError::IoError {
        message: e.to_string(),
    })?;
    crate::filesystem::atomic::write_atomic(&path, &bytes)?;
    Ok(())
}

fn effective_path_for(stored_path: &str, stored_epoch: u64, steps: &[LineageStep]) -> String {
    let mut cur = stored_path;
    for step in steps {
        if step.at_epoch > stored_epoch && cur == step.from {
            cur = step.to.as_str();
        }
    }
    cur.to_string()
}

/// 同一退避レコードの複数コピーを判定する複合論理キー（#138）。
/// `stash_id` が同じでも本文や `base` が異なれば別エントリとして保護する。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct LogicalCopyKey {
    stash_id: String,
    content_hash: String,
    base_fingerprint: String,
}

impl LogicalCopyKey {
    fn from_parts(stash_id: String, content: &str, base: Option<&DiskRevision>) -> Self {
        let content_hash = blake3::hash(content.as_bytes()).to_hex().to_string();
        let base_fingerprint = match base {
            None => String::new(),
            Some(b) => format!("{}:{}:{}", b.modified_at, b.size, b.content_hash),
        };
        Self {
            stash_id,
            content_hash,
            base_fingerprint,
        }
    }

    fn from_record(file: &Path, record: &DiscardedRecord) -> Self {
        Self::from_parts(
            effective_stash_id(file, record),
            &record.snapshot.content,
            record.snapshot.base.as_ref(),
        )
    }

    fn tag16(&self) -> String {
        let mut hasher = blake3::Hasher::new();
        hasher.update(self.stash_id.as_bytes());
        hasher.update(b"\0");
        hasher.update(self.content_hash.as_bytes());
        hasher.update(b"\0");
        hasher.update(self.base_fingerprint.as_bytes());
        hasher.finalize().to_hex()[..16].to_string()
    }
}

#[derive(Debug, Default)]
struct FilenameMeta {
    stamp: u64,
    key_tag: Option<String>,
    relocation_gen: Option<u64>,
    lineage_epoch: Option<u64>,
}

fn parse_filename_meta(file: &Path) -> Option<FilenameMeta> {
    if file.extension().and_then(|s| s.to_str()) != Some("json") {
        return None;
    }
    let stem = file.file_stem()?.to_str()?;
    let (stamp_str, rest) = stem.split_once('-')?;
    let stamp = stamp_str.parse::<u64>().ok()?;
    let mut meta = FilenameMeta {
        stamp,
        ..FilenameMeta::default()
    };
    let mut parts = rest.split('-');
    let _doc_key = parts.next()?;
    for token in parts {
        if let Some(hex) = token.strip_prefix('k') {
            if hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                meta.key_tag = Some(hex.to_string());
            }
        } else if let Some(g) = token.strip_prefix('g') {
            if let Ok(gen) = g.parse::<u64>() {
                meta.relocation_gen = Some(gen);
            }
        } else if let Some(e) = token.strip_prefix('e') {
            if let Ok(epoch) = e.parse::<u64>() {
                meta.lineage_epoch = Some(epoch);
            }
        }
    }
    Some(meta)
}

fn effective_lineage_epoch(file: &Path, record: &DiscardedRecord) -> u64 {
    let from_name = parse_filename_meta(file)
        .and_then(|m| m.lineage_epoch)
        .unwrap_or(0);
    record.lineage_epoch.max(from_name)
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

fn serialize_discarded_record(record: &DiscardedRecord) -> Result<Vec<u8>> {
    serde_json::to_vec(record).map_err(|e| NativeError::IoError {
        message: e.to_string(),
    })
}

fn write_discarded_record_new(path: &Path, record: &DiscardedRecord) -> Result<()> {
    let bytes = serialize_discarded_record(record)?;
    crate::filesystem::atomic::write_atomic_new(path, &bytes)
}

#[cfg(windows)]
fn rename_noreplace(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }

    let src: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let dst: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    // フラグ 0（MOVEFILE_REPLACE_EXISTING なし）で置換禁止の単一カーネル操作として移動する。
    let ok = unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), 0) };
    if ok != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(target_os = "linux")]
fn rename_noreplace(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::ffi::{c_char, c_int, c_uint, CString};
    use std::os::unix::ffi::OsStrExt;

    const AT_FDCWD: c_int = -100;
    const RENAME_NOREPLACE: c_uint = 1;

    extern "C" {
        fn renameat2(
            olddirfd: c_int,
            oldpath: *const c_char,
            newdirfd: c_int,
            newpath: *const c_char,
            flags: c_uint,
        ) -> c_int;
    }

    let src = CString::new(source.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    let dst = CString::new(target.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    let rc = unsafe { renameat2(AT_FDCWD, src.as_ptr(), AT_FDCWD, dst.as_ptr(), RENAME_NOREPLACE) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(target_os = "macos")]
fn rename_noreplace(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::ffi::{c_char, c_int, c_uint, CString};
    use std::os::unix::ffi::OsStrExt;

    const RENAME_EXCL: c_uint = 0x0000_0004;

    extern "C" {
        fn renamex_np(from: *const c_char, to: *const c_char, flags: c_uint) -> c_int;
    }

    let src = CString::new(source.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    let dst = CString::new(target.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    let rc = unsafe { renamex_np(src.as_ptr(), dst.as_ptr(), RENAME_EXCL) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn rename_noreplace(_source: &Path, _target: &Path) -> std::io::Result<()> {
    Err(std::io::Error::from(std::io::ErrorKind::Unsupported))
}

fn move_without_overwrite(source: &Path, target: &Path) -> Result<()> {
    match rename_noreplace(source, target) {
        Ok(()) => Ok(()),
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
    meta_suffix: &str,
    reserved: &[PathBuf],
) -> Result<PathBuf> {
    let mut target = discarded.join(format!("{stamp}-{key}{meta_suffix}.json"));
    let mut n = 1usize;
    loop {
        if !reserved.contains(&target) {
            match std::fs::symlink_metadata(&target) {
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(target),
                Err(e) => return Err(NativeError::from_io(&e, &target)),
            }
        }
        target = discarded.join(format!("{stamp}-{key}{meta_suffix}-{n}.json"));
        n += 1;
    }
}

/// ユーザーが破棄を選んだ snapshot を、消さずに `recovery/discarded/` へ退避する（ADR-035）。
///
/// 復元の候補からは外れるが、本文は App Data に残る。退避に失敗したら元の snapshot を
/// 消さずにエラーを返す（文章を失う方向へは倒さない）。古いものから
/// `DISCARDED_RECOVERY_LIMIT` 件を超えた分だけ消す。
pub fn discard_recovery(dir: &Path, doc_path: &Path) -> Result<()> {
    discard_recovery_with(dir, doc_path, || {})
}

fn discard_recovery_with(
    dir: &Path,
    doc_path: &Path,
    on_before_move: impl FnOnce(),
) -> Result<()> {
    let _recovery_guard = RECOVERY_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let source = recovery_path(dir, doc_path);
    if !source.exists() {
        return Ok(());
    }
    let mut on_before_move = Some(on_before_move);
    store_discarded(
        dir,
        doc_path,
        |_, epoch| format!("-e{epoch}"),
        |target, _, _, _| {
            if let Some(hook) = on_before_move.take() {
                hook();
            }
            move_without_overwrite(&source, target)
        },
    )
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
    let content_for_tag = content.clone();
    let expected_for_tag = expected.clone();
    store_discarded(
        dir,
        doc_path,
        move |stash_id, epoch| {
            let tag = LogicalCopyKey::from_parts(
                stash_id.to_string(),
                &content_for_tag,
                Some(&expected_for_tag),
            )
            .tag16();
            format!("-k{tag}-g0-e{epoch}")
        },
        |target, saved_at, stash_id, lineage_epoch| {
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
                    lineage_epoch,
                },
            )
        },
    )
}

/// 渡された本文を直接 `recovery/discarded/` に退避する（ADR-040）。原稿の控えは一時置き場にも使わない。
pub fn set_aside_body(
    dir: &Path,
    doc_path: &Path,
    content: String,
    base: Option<DiskRevision>,
) -> Result<()> {
    let content_for_tag = content.clone();
    let base_for_tag = base.clone();
    store_discarded(
        dir,
        doc_path,
        move |stash_id, epoch| {
            let tag = LogicalCopyKey::from_parts(
                stash_id.to_string(),
                &content_for_tag,
                base_for_tag.as_ref(),
            )
            .tag16();
            format!("-k{tag}-g0-e{epoch}")
        },
        |target, saved_at, stash_id, lineage_epoch| {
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
                    lineage_epoch,
                },
            )
        },
    )
}

/// 別窓の退避と名前の採番・掃除が重ならないよう直列化する。
fn store_discarded(
    dir: &Path,
    doc_path: &Path,
    meta_suffix_for: impl FnOnce(&str, u64) -> String,
    mut store: impl FnMut(&Path, u64, &str, u64) -> Result<()>,
) -> Result<()> {
    let _guard = DISCARDED_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let discarded = dir.join("recovery").join("discarded");
    std::fs::create_dir_all(&discarded).map_err(|e| NativeError::from_io(&e, &discarded))?;
    let mut journal = load_lineage(dir)?;
    let lineage_epoch = journal.next_epoch.saturating_add(1);
    journal.next_epoch = lineage_epoch;
    save_lineage(dir, &journal)?;

    let stem = recovery_path(dir, doc_path)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let stash_id = new_stash_id(stamp);
    let meta_suffix = meta_suffix_for(&stash_id, lineage_epoch);
    let mut reserved = Vec::new();
    let mut attempts = 0usize;
    let target = loop {
        let candidate =
            next_discarded_target(&discarded, stamp, &stem, &meta_suffix, &reserved)?;
        reserved.push(candidate.clone());
        match store(&candidate, stamp, &stash_id, lineage_epoch) {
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
    try_gc_lineage_if_settled(dir, &discarded, &mut journal);
    Ok(())
}

struct ScannedDiscarded {
    file: PathBuf,
    file_name: String,
    stamp: u64,
    logical_key: LogicalCopyKey,
    effective_epoch: u64,
    record: DiscardedRecord,
    raw_bytes: Vec<u8>,
}

fn parse_discarded_filename(file: &Path, key: &str) -> Option<u64> {
    if file.extension().and_then(|s| s.to_str()) != Some("json") {
        return None;
    }
    // 名前は `{時刻}-{鍵}[-メタ][-連番].json`。鍵が違えば本文を読まない。
    let (stamp, rest) = file.file_stem()?.to_str()?.split_once('-')?;
    let at = stamp.parse().ok()?;
    let key_matches = rest == key
        || rest
            .strip_prefix(key)
            .is_some_and(|suffix| suffix.starts_with('-'));
    key_matches.then_some(at)
}

fn entry_matches_stored_path(entry: &ScannedDiscarded) -> bool {
    let key = blake3::hash(entry.record.snapshot.path.as_bytes()).to_hex();
    parse_discarded_filename(&entry.file, key.as_str()).is_some()
}

fn is_better_global_winner(candidate: &ScannedDiscarded, current: &ScannedDiscarded) -> bool {
    (
        candidate.record.relocation_gen,
        candidate.effective_epoch,
        &candidate.file_name,
    ) > (
        current.record.relocation_gen,
        current.effective_epoch,
        &current.file_name,
    )
}

fn global_winners_by_key(
    entries: &[ScannedDiscarded],
) -> std::collections::HashMap<&LogicalCopyKey, &ScannedDiscarded> {
    let mut winners: std::collections::HashMap<&LogicalCopyKey, &ScannedDiscarded> =
        std::collections::HashMap::new();
    for entry in entries {
        match winners.get(&entry.logical_key) {
            Some(current) if !is_better_global_winner(entry, current) => {}
            _ => {
                winners.insert(&entry.logical_key, entry);
            }
        }
    }
    winners
}

/// 付け替え用の厳格な全文書横断スキャン。
/// 壊れた JSON・非 UTF-8 ファイルは無視して残すが、ディレクトリ列挙・メタデータ取得・
/// `.json` 非ファイル・ファイル読取の I/O エラー（ロック等）が 1 件でもあれば
/// グローバル最新世代が判定不能になるため即座にエラーを返す。
fn scan_all_discarded_strict(discarded: &Path) -> Result<(Vec<ScannedDiscarded>, bool)> {
    let dir_entries = match std::fs::read_dir(discarded) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), false)),
        Err(e) => return Err(NativeError::from_io(&e, discarded)),
    };
    let mut result = Vec::new();
    let mut has_tmp = false;
    for entry_res in dir_entries {
        let entry = entry_res.map_err(|e| NativeError::from_io(&e, discarded))?;
        let file = entry.path();
        if file.extension().and_then(|s| s.to_str()) == Some("tmp") {
            has_tmp = true;
            continue;
        }
        if file.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let meta =
            std::fs::symlink_metadata(&file).map_err(|e| NativeError::from_io(&e, &file))?;
        if !meta.is_file() {
            return Err(NativeError::IoError {
                message: format!("{}: not a regular file", file.display()),
            });
        }
        let raw_bytes = std::fs::read(&file).map_err(|e| NativeError::from_io(&e, &file))?;
        let Ok(record) = serde_json::from_slice::<DiscardedRecord>(&raw_bytes) else {
            continue;
        };
        let file_name = file
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let stamp = parse_filename_meta(&file)
            .map(|m| m.stamp)
            .unwrap_or(record.snapshot.saved_at);
        let logical_key = LogicalCopyKey::from_record(&file, &record);
        let effective_epoch = effective_lineage_epoch(&file, &record);
        result.push(ScannedDiscarded {
            file,
            file_name,
            stamp,
            logical_key,
            effective_epoch,
            record,
            raw_bytes,
        });
    }
    result.sort_by(|a, b| a.file.cmp(&b.file));
    Ok((result, has_tmp))
}

fn try_gc_lineage_if_settled(dir: &Path, discarded: &Path, journal: &mut LineageJournal) {
    if journal.steps.is_empty() {
        return;
    }
    let Ok((entries, has_tmp)) = scan_all_discarded_strict(discarded) else {
        return;
    };
    if has_tmp {
        return;
    }
    let all_settled = entries.iter().all(|e| {
        effective_path_for(&e.record.snapshot.path, e.effective_epoch, &journal.steps)
            == e.record.snapshot.path
    });
    if all_settled {
        journal.steps.clear();
        let _ = save_lineage(dir, journal);
    }
}

fn file_bytes_match(path: &Path, expected_bytes: &[u8]) -> bool {
    match std::fs::read(path) {
        Ok(actual) => actual == expected_bytes,
        Err(_) => false,
    }
}

enum OwnedDeleteOutcome {
    Deleted,
    SurvivorInvalid,
    VictimMismatchOrUnreadable,
    VictimDeleteFailed(std::io::ErrorKind),
}

#[cfg(windows)]
fn remove_file_if_bytes_match(path: &Path, expected_bytes: &[u8]) -> OwnedDeleteOutcome {
    use std::ffi::c_void;
    use std::io::Read;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;

    const FILE_READ_DATA: u32 = 0x0001;
    const DELETE: u32 = 0x0001_0000;
    const FILE_DISPOSITION_INFO_CLASS: u32 = 4;

    #[repr(C)]
    struct FileDispositionInfo {
        delete_file: u8,
    }

    extern "system" {
        fn SetFileInformationByHandle(
            h_file: *mut c_void,
            file_information_class: u32,
            lp_file_information: *const c_void,
            dw_buffer_size: u32,
        ) -> i32;
    }

    // 排他共有モード（share_mode(0)）＋読取・削除権限で開くことで、
    // 完全バイト照合から削除確定までの間に別書き手が同パスを置換する窓を閉じる。
    let mut file = match std::fs::OpenOptions::new()
        .access_mode(FILE_READ_DATA | DELETE)
        .share_mode(0)
        .open(path)
    {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return OwnedDeleteOutcome::VictimMismatchOrUnreadable;
        }
        Err(e) => return OwnedDeleteOutcome::VictimDeleteFailed(e.kind()),
    };

    let mut actual = Vec::with_capacity(expected_bytes.len());
    if file.read_to_end(&mut actual).is_err() || actual != expected_bytes {
        return OwnedDeleteOutcome::VictimMismatchOrUnreadable;
    }

    let info = FileDispositionInfo { delete_file: 1 };
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FILE_DISPOSITION_INFO_CLASS,
            (&info as *const FileDispositionInfo).cast::<c_void>(),
            std::mem::size_of::<FileDispositionInfo>() as u32,
        )
    };
    if ok != 0 {
        OwnedDeleteOutcome::Deleted
    } else {
        OwnedDeleteOutcome::VictimDeleteFailed(std::io::Error::last_os_error().kind())
    }
}

/// 生存側ファイルを削除・上書き禁止のハンドルで保持・照合したまま削除側を消す単一プリミティブ。
/// 生存側が開けない・読めない・期待バイトと一致しない場合は削除側を絶対に消さない（#138）。
#[cfg(windows)]
fn delete_with_verified_survivor(
    survivor_path: &Path,
    expected_survivor_bytes: &[u8],
    victim_path: &Path,
    expected_victim_bytes: &[u8],
) -> OwnedDeleteOutcome {
    use std::io::Read;
    use std::os::windows::fs::OpenOptionsExt;

    if survivor_path == victim_path {
        return OwnedDeleteOutcome::SurvivorInvalid;
    }

    const FILE_READ_DATA: u32 = 0x0001;
    const FILE_SHARE_READ: u32 = 0x0001;

    let mut survivor = match std::fs::OpenOptions::new()
        .access_mode(FILE_READ_DATA)
        .share_mode(FILE_SHARE_READ)
        .open(survivor_path)
    {
        Ok(f) => f,
        Err(_) => return OwnedDeleteOutcome::SurvivorInvalid,
    };
    let mut survivor_actual = Vec::with_capacity(expected_survivor_bytes.len());
    if survivor.read_to_end(&mut survivor_actual).is_err()
        || survivor_actual != expected_survivor_bytes
    {
        return OwnedDeleteOutcome::SurvivorInvalid;
    }

    let outcome = remove_file_if_bytes_match(victim_path, expected_victim_bytes);
    drop(survivor);
    outcome
}

#[cfg(not(windows))]
fn same_file_identity(file: &std::fs::File, path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let (Ok(fm), Ok(pm)) = (file.metadata(), std::fs::symlink_metadata(path)) else {
            return false;
        };
        fm.dev() == pm.dev() && fm.ino() == pm.ino()
    }
    #[cfg(not(unix))]
    {
        let _ = file;
        path.exists()
    }
}

#[cfg(not(windows))]
fn remove_file_if_bytes_match(path: &Path, expected_bytes: &[u8]) -> OwnedDeleteOutcome {
    use std::io::Read;
    let mut file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return OwnedDeleteOutcome::VictimMismatchOrUnreadable;
        }
        Err(e) => return OwnedDeleteOutcome::VictimDeleteFailed(e.kind()),
    };
    let mut actual = Vec::with_capacity(expected_bytes.len());
    if file.read_to_end(&mut actual).is_err() || actual != expected_bytes {
        return OwnedDeleteOutcome::VictimMismatchOrUnreadable;
    }
    if !same_file_identity(&file, path) {
        return OwnedDeleteOutcome::VictimMismatchOrUnreadable;
    }
    match std::fs::remove_file(path) {
        Ok(()) => OwnedDeleteOutcome::Deleted,
        Err(e) => OwnedDeleteOutcome::VictimDeleteFailed(e.kind()),
    }
}

#[cfg(not(windows))]
fn delete_with_verified_survivor(
    survivor_path: &Path,
    expected_survivor_bytes: &[u8],
    victim_path: &Path,
    expected_victim_bytes: &[u8],
) -> OwnedDeleteOutcome {
    use std::io::Read;
    if survivor_path == victim_path {
        return OwnedDeleteOutcome::SurvivorInvalid;
    }
    let mut survivor = match std::fs::File::open(survivor_path) {
        Ok(f) => f,
        Err(_) => return OwnedDeleteOutcome::SurvivorInvalid,
    };
    let mut survivor_actual = Vec::with_capacity(expected_survivor_bytes.len());
    if survivor.read_to_end(&mut survivor_actual).is_err()
        || survivor_actual != expected_survivor_bytes
        || !same_file_identity(&survivor, survivor_path)
    {
        return OwnedDeleteOutcome::SurvivorInvalid;
    }
    let outcome = remove_file_if_bytes_match(victim_path, expected_victim_bytes);
    drop(survivor);
    outcome
}

struct StagedWrite {
    created_path: PathBuf,
    expected_new_bytes: Vec<u8>,
    source_path: PathBuf,
    expected_source_bytes: Vec<u8>,
}

fn rollback_written(written: &[StagedWrite]) {
    for item in written.iter().rev() {
        match delete_with_verified_survivor(
            &item.source_path,
            &item.expected_source_bytes,
            &item.created_path,
            &item.expected_new_bytes,
        ) {
            OwnedDeleteOutcome::Deleted => {}
            OwnedDeleteOutcome::SurvivorInvalid => {
                log::warn!(
                    "退避本文の付け替え中断後の片付けを保留しました（元ファイルが欠落または変更済み）: {}",
                    item.created_path.display()
                );
            }
            OwnedDeleteOutcome::VictimMismatchOrUnreadable => {
                log::warn!(
                    "退避本文の付け替え中断後の片付けを保留しました（内容不一致または読取不可）: {}",
                    item.created_path.display()
                );
            }
            OwnedDeleteOutcome::VictimDeleteFailed(kind) => {
                log::warn!(
                    "退避本文の付け替え中断後の片付けに失敗しました: {}: {}",
                    item.created_path.display(),
                    kind
                );
            }
        }
    }
}

/// Rename に追随して、`recovery/discarded/` の退避ファイルを新しいパスの鍵と
/// `snapshot.path` へ置換なしの原子的書込で付け替える（#138）。
///
/// 不変条件:
/// - 各論理退避は複合キー `(stash_id, blake3(content), base)` で識別し、本文・版が異なるファイルは
///   重複扱いしない。
/// - 改名系譜ジャーナル（`recovery-lineage.json`）に単調増加エポックで改名ステップを記録するため、
///   ロック等で一時的に物理付け替えに失敗した文書と後から旧パス名を使い始めた別文書が混ざらない。
/// - 移行・巻き戻し・重複掃除のすべての削除は `delete_with_verified_survivor` を通し、
///   生存側ファイルのハンドルを保持して完全バイト一致を検証できない限り削除側を消さない。
pub fn relocate_discarded(dir: &Path, from: &Path, to: &Path) -> Result<()> {
    relocate_discarded_with_hooks(dir, from, to, write_discarded_record_new, |_| {})
}

#[cfg(test)]
fn relocate_discarded_with(
    dir: &Path,
    from: &Path,
    to: &Path,
    write: impl FnMut(&Path, &DiscardedRecord) -> Result<()>,
) -> Result<()> {
    relocate_discarded_with_hooks(dir, from, to, write, |_| {})
}

fn relocate_discarded_with_hooks(
    dir: &Path,
    from: &Path,
    to: &Path,
    mut write: impl FnMut(&Path, &DiscardedRecord) -> Result<()>,
    mut on_before_delete_old: impl FnMut(&Path),
) -> Result<()> {
    let from_str = from.display().to_string();
    let to_str = to.display().to_string();
    if from_str == to_str {
        return Ok(());
    }

    let _guard = DISCARDED_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let discarded = dir.join("recovery").join("discarded");
    match std::fs::symlink_metadata(&discarded) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            return Err(NativeError::IoError {
                message: format!("{}: not a directory", discarded.display()),
            });
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(NativeError::from_io(&e, &discarded)),
    }

    // 1. 個別ファイルの読取成否にかかわらず、先に改名系譜ステップを記録する。
    //    これによりロック等で物理付け替えに失敗しても、旧文書と後から旧パス名を再利用した
    //    別文書を時系列エポックで厳密に分離できる。
    let mut journal = load_lineage(dir)?;
    let step_epoch = journal.next_epoch.saturating_add(1);
    journal.next_epoch = step_epoch;
    journal.steps.push(LineageStep {
        from: from_str.clone(),
        to: to_str.clone(),
        at_epoch: step_epoch,
    });
    save_lineage(dir, &journal)?;

    let (all_entries, _) = scan_all_discarded_strict(&discarded)?;
    if all_entries.is_empty() {
        try_gc_lineage_if_settled(dir, &discarded, &mut journal);
        return Ok(());
    }

    let to_key = blake3::hash(to_str.as_bytes()).to_hex();
    let global_winners = global_winners_by_key(&all_entries);

    // 複合論理キー単位でエントリをまとめる（決定論的な順序を保つ）。
    let mut key_order: Vec<&LogicalCopyKey> = Vec::new();
    let mut entries_by_key: std::collections::HashMap<&LogicalCopyKey, Vec<&ScannedDiscarded>> =
        std::collections::HashMap::new();
    for entry in &all_entries {
        if !entry_matches_stored_path(entry) {
            continue;
        }
        if !entries_by_key.contains_key(&entry.logical_key) {
            key_order.push(&entry.logical_key);
        }
        entries_by_key
            .entry(&entry.logical_key)
            .or_default()
            .push(entry);
    }

    struct PlannedWrite {
        stamp: u64,
        meta_suffix: String,
        record: DiscardedRecord,
        expected_new_bytes: Vec<u8>,
        source_path: PathBuf,
        expected_source_bytes: Vec<u8>,
        victims: Vec<(PathBuf, Vec<u8>)>,
    }

    struct ExistingWinnerCleanup {
        winner_path: PathBuf,
        expected_winner_bytes: Vec<u8>,
        victims: Vec<(PathBuf, Vec<u8>)>,
    }

    let mut writes: Vec<PlannedWrite> = Vec::new();
    let mut existing_cleanups: Vec<ExistingWinnerCleanup> = Vec::new();

    for key in key_order {
        let Some(&winner) = global_winners.get(key) else {
            continue;
        };
        if !entry_matches_stored_path(winner) {
            continue;
        }
        let eff_path =
            effective_path_for(&winner.record.snapshot.path, winner.effective_epoch, &journal.steps);
        if eff_path != to_str {
            // 別文書（または第三のパス）が現在の論理所有者。触れない。
            continue;
        }

        let group = &entries_by_key[key];
        let winner_physically_at_to = winner.record.snapshot.path == to_str
            && parse_discarded_filename(&winner.file, to_key.as_str()).is_some();

        if winner_physically_at_to {
            // 既に `to` 側へ勝者が物理確定済み。古い残骸があれば勝者照合つきで掃除する。
            let victims: Vec<(PathBuf, Vec<u8>)> = group
                .iter()
                .filter(|e| e.file != winner.file)
                .map(|e| (e.file.clone(), e.raw_bytes.clone()))
                .collect();
            if !victims.is_empty() {
                existing_cleanups.push(ExistingWinnerCleanup {
                    winner_path: winner.file.clone(),
                    expected_winner_bytes: winner.raw_bytes.clone(),
                    victims,
                });
            }
        } else {
            // 通常の `from -> to`、または読取失敗で遅延していた旧コピーからの追いつき移行。
            let next_gen = winner.record.relocation_gen.saturating_add(1);
            let mut updated_snapshot = winner.record.snapshot.clone();
            updated_snapshot.path = to_str.clone();
            let updated = DiscardedRecord {
                snapshot: updated_snapshot,
                stash_id: Some(key.stash_id.clone()),
                relocation_gen: next_gen,
                lineage_epoch: step_epoch,
            };
            let expected_new_bytes = serialize_discarded_record(&updated)?;
            let meta_suffix = format!("-k{}-g{next_gen}-e{step_epoch}", key.tag16());
            let victims: Vec<(PathBuf, Vec<u8>)> = group
                .iter()
                .map(|e| (e.file.clone(), e.raw_bytes.clone()))
                .collect();
            writes.push(PlannedWrite {
                stamp: winner.stamp,
                meta_suffix,
                record: updated,
                expected_new_bytes,
                source_path: winner.file.clone(),
                expected_source_bytes: winner.raw_bytes.clone(),
                victims,
            });
        }
    }

    if writes.is_empty() && existing_cleanups.is_empty() {
        try_gc_lineage_if_settled(dir, &discarded, &mut journal);
        return Ok(());
    }

    let mut written: Vec<StagedWrite> = Vec::with_capacity(writes.len());
    let mut reserved: Vec<PathBuf> = Vec::with_capacity(writes.len());

    for plan in &writes {
        let mut attempts = 0usize;
        let committed = loop {
            let target = match next_discarded_target(
                &discarded,
                plan.stamp,
                to_key.as_str(),
                &plan.meta_suffix,
                &reserved,
            ) {
                Ok(t) => t,
                Err(e) => break Err(e),
            };
            reserved.push(target.clone());
            match write(&target, &plan.record) {
                Ok(()) => break Ok(target),
                Err(NativeError::AlreadyExists { .. }) if attempts < MAX_TARGET_ALLOC_RETRIES => {
                    attempts += 1;
                    continue;
                }
                Err(e) => {
                    // 確定後にエラーを返した経路（atomic.rs:98 相当）でも、今回自分で書き込んだ
                    // 完全バイト列と一致するファイルが実際に出来ていればロールバック対象に含める。
                    if file_bytes_match(&target, &plan.expected_new_bytes) {
                        written.push(StagedWrite {
                            created_path: target,
                            expected_new_bytes: plan.expected_new_bytes.clone(),
                            source_path: plan.source_path.clone(),
                            expected_source_bytes: plan.expected_source_bytes.clone(),
                        });
                    }
                    break Err(e);
                }
            }
        };

        match committed {
            Ok(target) => written.push(StagedWrite {
                created_path: target,
                expected_new_bytes: plan.expected_new_bytes.clone(),
                source_path: plan.source_path.clone(),
                expected_source_bytes: plan.expected_source_bytes.clone(),
            }),
            Err(e) => {
                rollback_written(&written);
                return Err(e);
            }
        }
    }

    // 旧側削除前バリア（Commit Pre-Delete Barrier）:
    // 旧ファイルを 1 件でも削除する前に、書き込んだ全新ファイルと既存勝者の完全バイト一致を検証する。
    for staged in &written {
        if !file_bytes_match(&staged.created_path, &staged.expected_new_bytes) {
            rollback_written(&written);
            return Err(NativeError::IoError {
                message: format!(
                    "relocate commit barrier verification failed: {}",
                    staged.created_path.display()
                ),
            });
        }
    }
    for cleanup in &existing_cleanups {
        if !file_bytes_match(&cleanup.winner_path, &cleanup.expected_winner_bytes) {
            rollback_written(&written);
            return Err(NativeError::IoError {
                message: format!(
                    "relocate existing target verification failed: {}",
                    cleanup.winner_path.display()
                ),
            });
        }
    }

    // Phase 2: 各旧ファイルを、対応する生存側ファイルのハンドルを保持して検証したまま削除する。
    let mut had_survivor_failure = false;

    for (plan, staged) in writes.iter().zip(written.iter()) {
        for (old_file, expected_old_bytes) in &plan.victims {
            on_before_delete_old(old_file);
            match delete_with_verified_survivor(
                &staged.created_path,
                &staged.expected_new_bytes,
                old_file,
                expected_old_bytes,
            ) {
                OwnedDeleteOutcome::Deleted => {}
                OwnedDeleteOutcome::SurvivorInvalid => {
                    had_survivor_failure = true;
                    log::warn!(
                        "移行先ファイルの検証に失敗したため旧退避ファイルの削除を保留しました: {}",
                        old_file.display()
                    );
                }
                OwnedDeleteOutcome::VictimMismatchOrUnreadable => {
                    log::warn!(
                        "付け替え済みの旧退避ファイルの削除を保留しました（内容不一致または読取不可）: {}",
                        old_file.display()
                    );
                }
                OwnedDeleteOutcome::VictimDeleteFailed(kind) => {
                    log::warn!(
                        "付け替え済みの旧退避ファイルを削除できませんでした: {}: {}",
                        old_file.display(),
                        kind
                    );
                }
            }
        }
    }

    for cleanup in &existing_cleanups {
        for (old_file, expected_old_bytes) in &cleanup.victims {
            on_before_delete_old(old_file);
            match delete_with_verified_survivor(
                &cleanup.winner_path,
                &cleanup.expected_winner_bytes,
                old_file,
                expected_old_bytes,
            ) {
                OwnedDeleteOutcome::Deleted => {}
                OwnedDeleteOutcome::SurvivorInvalid => {
                    had_survivor_failure = true;
                    log::warn!(
                        "既存勝者ファイルの検証に失敗したため旧退避ファイルの削除を保留しました: {}",
                        old_file.display()
                    );
                }
                OwnedDeleteOutcome::VictimMismatchOrUnreadable => {
                    log::warn!(
                        "付け替え済みの旧退避ファイルの削除を保留しました（内容不一致または読取不可）: {}",
                        old_file.display()
                    );
                }
                OwnedDeleteOutcome::VictimDeleteFailed(kind) => {
                    log::warn!(
                        "付け替え済みの旧退避ファイルを削除できませんでした: {}: {}",
                        old_file.display(),
                        kind
                    );
                }
            }
        }
    }

    if had_survivor_failure {
        return Err(NativeError::IoError {
            message: "relocate survivor verification failed before deleting old copy".into(),
        });
    }

    try_gc_lineage_if_settled(dir, &discarded, &mut journal);
    Ok(())
}

/// その文書の退避を、ファイルと退避した時刻の組で返す（順序は決めない。ADR-037 §4）。
/// 読めないもの・別の文書のものは外す。退避には触れない。
/// 複合論理キー `(stash_id, content, base)` 単位で全文書横断の最新世代（グローバル勝者）を求め、
/// 改名系譜ジャーナルとファイル名世代メタデータの両方で、ロック中でも旧世代の復活を防ぐ。
pub fn list_discarded(dir: &Path, doc_path: &Path) -> Vec<(PathBuf, u64, RecoverySnapshot)> {
    let _guard = DISCARDED_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let Some(journal) = load_lineage_best_effort(dir) else {
        return Vec::new();
    };
    let doc_str = doc_path.display().to_string();
    let key = blake3::hash(doc_str.as_bytes()).to_hex();
    let discarded = dir.join("recovery").join("discarded");
    let Ok(entries) = std::fs::read_dir(&discarded) else {
        return Vec::new();
    };
    let mut json_files: Vec<PathBuf> = Vec::new();
    let mut has_doc_candidate = !journal.steps.is_empty();
    for entry in entries.filter_map(|e| e.ok()) {
        let file = entry.path();
        if file.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        if !has_doc_candidate && parse_discarded_filename(&file, key.as_str()).is_some() {
            has_doc_candidate = true;
        }
        json_files.push(file);
    }
    if !has_doc_candidate {
        return Vec::new();
    }

    let mut unreadable_max_gen_by_tag: std::collections::HashMap<String, u64> =
        std::collections::HashMap::new();
    let mut scanned: Vec<ScannedDiscarded> = Vec::with_capacity(json_files.len());
    for file in json_files {
        let Ok(raw_bytes) = std::fs::read(&file) else {
            // 読取不能（share_mode(0) ロック等）なファイルに限り、ファイル名メタデータの
            // 世代情報を記録して旧世代の復活を防ぐ。読めるファイルは実体 JSON の複合キーで判定する。
            if let Some(meta) = parse_filename_meta(&file) {
                if let (Some(tag), Some(gen)) = (meta.key_tag, meta.relocation_gen) {
                    unreadable_max_gen_by_tag
                        .entry(tag)
                        .and_modify(|cur| *cur = (*cur).max(gen))
                        .or_insert(gen);
                }
            }
            continue;
        };
        let Ok(record) = serde_json::from_slice::<DiscardedRecord>(&raw_bytes) else {
            continue;
        };
        let file_name = file
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let stamp = parse_filename_meta(&file)
            .map(|m| m.stamp)
            .unwrap_or(record.snapshot.saved_at);
        let logical_key = LogicalCopyKey::from_record(&file, &record);
        let effective_epoch = effective_lineage_epoch(&file, &record);
        scanned.push(ScannedDiscarded {
            file,
            file_name,
            stamp,
            logical_key,
            effective_epoch,
            record,
            raw_bytes,
        });
    }

    let global_winners = global_winners_by_key(&scanned);
    global_winners
        .into_values()
        .filter_map(|winner| {
            if !entry_matches_stored_path(winner) {
                return None;
            }
            // ロック等で中身を読めない別ファイルに、ファイル名メタデータ上のより新しい世代がある場合は
            // 古い世代を一覧へ復活させない。
            let tag = winner.logical_key.tag16();
            if let Some(&max_tag_gen) = unreadable_max_gen_by_tag.get(&tag) {
                if winner.record.relocation_gen < max_tag_gen {
                    return None;
                }
            }
            let eff_path = effective_path_for(
                &winner.record.snapshot.path,
                winner.effective_epoch,
                &journal.steps,
            );
            if eff_path != doc_str {
                return None;
            }
            Some((
                winner.file.clone(),
                winner.stamp,
                winner.record.snapshot.clone(),
            ))
        })
        .collect()
}

/// 名前の先頭が退避した時刻なので、論理的な退避（複合キー `(stash_id, content, base)` 単位）で
/// 上限 `keep` を判定し、古いものから消す。
///
/// 不変条件:
/// - `stash_id` が同じでも本文や `base` が異なる 2 ファイルは別エントリとして扱い重複削除しない。
/// - 列挙・メタデータ取得・ファイル読取の I/O エラーが 1 件でもあった回は掃除をすべて保留する。
/// - 重複削除は `delete_with_verified_survivor` で勝者ハンドルを保持・照合したまま実行する。
fn prune_discarded(discarded: &Path, keep: usize, newest: &Path) {
    prune_discarded_with_hook(discarded, keep, newest, |_| {});
}

fn prune_discarded_with_hook(
    discarded: &Path,
    keep: usize,
    newest: &Path,
    mut on_before_delete_dup: impl FnMut(&Path),
) {
    let Ok(entries) = std::fs::read_dir(discarded) else {
        return;
    };

    struct FileInfo {
        path: PathBuf,
        name: String,
        stamp: u128,
        logical_key: Option<LogicalCopyKey>,
        relocation_gen: u64,
        effective_epoch: u64,
        raw_bytes: Vec<u8>,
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
        let Ok(raw_bytes) = std::fs::read(&path) else {
            return;
        };
        let (logical_key, relocation_gen, effective_epoch) =
            match serde_json::from_slice::<DiscardedRecord>(&raw_bytes) {
                Ok(rec) => (
                    Some(LogicalCopyKey::from_record(&path, &rec)),
                    rec.relocation_gen,
                    effective_lineage_epoch(&path, &rec),
                ),
                Err(_) => (None, 0, 0),
            };
        infos.push(FileInfo {
            path,
            name,
            stamp,
            logical_key,
            relocation_gen,
            effective_epoch,
            raw_bytes,
        });
    }

    if infos.is_empty() {
        return;
    }

    #[derive(Hash, PartialEq, Eq)]
    enum PruneGroupKey {
        Logical(LogicalCopyKey),
        RawFile(String),
    }

    let mut groups_map: std::collections::HashMap<PruneGroupKey, Vec<FileInfo>> =
        std::collections::HashMap::new();
    for info in infos {
        let key = match info.logical_key.clone() {
            Some(lk) => PruneGroupKey::Logical(lk),
            None => PruneGroupKey::RawFile(info.name.clone()),
        };
        groups_map.entry(key).or_default().push(info);
    }

    struct LogicalGroup {
        contains_newest: bool,
        stamp: u128,
        name: String,
        files: Vec<(PathBuf, Vec<u8>)>,
    }

    let mut logical_groups: Vec<LogicalGroup> = Vec::with_capacity(groups_map.len());
    for (_, mut group) in groups_map {
        if group.len() > 1 {
            group.sort_by(|a, b| {
                (b.path == newest)
                    .cmp(&(a.path == newest))
                    .then_with(|| b.relocation_gen.cmp(&a.relocation_gen))
                    .then_with(|| b.effective_epoch.cmp(&a.effective_epoch))
                    .then_with(|| b.name.cmp(&a.name))
            });
            let canonical_path = group[0].path.clone();
            let canonical_bytes = group[0].raw_bytes.clone();
            let canonical_stamp = group[0].stamp;
            let canonical_name = group[0].name.clone();
            let contains_newest = group.iter().any(|f| f.path == newest);
            let mut kept_files = vec![(canonical_path.clone(), canonical_bytes.clone())];
            for dup in group.into_iter().skip(1) {
                on_before_delete_dup(&dup.path);
                let removed = matches!(
                    delete_with_verified_survivor(
                        &canonical_path,
                        &canonical_bytes,
                        &dup.path,
                        &dup.raw_bytes,
                    ),
                    OwnedDeleteOutcome::Deleted
                );
                if !removed {
                    kept_files.push((dup.path, dup.raw_bytes));
                }
            }
            logical_groups.push(LogicalGroup {
                contains_newest,
                stamp: canonical_stamp,
                name: canonical_name,
                files: kept_files,
            });
        } else {
            let only = group.into_iter().next().expect("group is non-empty");
            logical_groups.push(LogicalGroup {
                contains_newest: only.path == newest,
                stamp: only.stamp,
                name: only.name,
                files: vec![(only.path, only.raw_bytes)],
            });
        }
    }

    if logical_groups.len() <= keep {
        return;
    }
    logical_groups.sort_by(|a, b| {
        a.contains_newest
            .cmp(&b.contains_newest)
            .then_with(|| a.stamp.cmp(&b.stamp))
            .then_with(|| a.name.cmp(&b.name))
    });
    let excess = logical_groups.len() - keep;
    for group in logical_groups.into_iter().take(excess) {
        for (path, expected_bytes) in group.files {
            let _ = remove_file_if_bytes_match(&path, &expected_bytes);
        }
    }
}

pub fn list_recovery(dir: &Path) -> Vec<RecoverySnapshot> {
    let _guard = RECOVERY_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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
        assert_eq!(parse_discarded_filename(&moved[0].0, new_key.as_str()), Some(1000));
        assert_eq!(moved[0].1, 1000);
        assert_eq!(moved[0].2.path, to.display().to_string());
        assert_eq!(moved[0].2.content, "DRAFT_M_1");
        assert_eq!(moved[0].2.saved_at, 1000);
        assert_eq!(moved[0].2.base, Some(base));

        assert_eq!(parse_discarded_filename(&moved[1].0, new_key.as_str()), Some(2000));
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
        let after_entries = list_discarded(&dir, to);
        let mut after: Vec<String> = after_entries
            .iter()
            .map(|(_, _, s)| s.content.clone())
            .collect();
        after.sort();
        assert_eq!(after, vec!["EXISTING_AT_TO", "MOVED_FROM_A"]);
        assert!(existing_target.exists());
        assert_eq!(after_entries.len(), 2);
        assert!(after_entries
            .iter()
            .any(|(p, _, s)| s.content == "MOVED_FROM_A"
                && p != &existing_target
                && parse_discarded_filename(p, new_key.as_str()) == Some(1000)));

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

        // 1 件目で失敗しても旧ファイルは全て物理的に残る（新ファイルは増えない）。
        let first_fail = relocate_discarded_with(&dir, from, to, |_, _| {
            Err(NativeError::IoError {
                message: "injected failure on 1st".into(),
            })
        });
        assert!(first_fail.is_err());
        assert!(discarded.join(format!("1000-{old_key}.json")).exists());
        assert!(discarded.join(format!("2000-{old_key}.json")).exists());
        assert!(discarded.join(format!("1000-{new_key}.json")).exists());
        assert_eq!(std::fs::read_dir(&discarded).unwrap().count(), 3);

        // 2 件目で部分失敗: 1 件目の新設分は戻し、旧ファイル 2 件と既存 B はすべて無傷で残る。
        let mut calls = 0usize;
        let mut created_first: Option<PathBuf> = None;
        let partial_fail = relocate_discarded_with(&dir, from, to, |path, record| {
            calls += 1;
            if calls == 1 {
                write_discarded_record_new(path, record)?;
                created_first = Some(path.to_path_buf());
                Ok(())
            } else {
                Err(NativeError::IoError {
                    message: "injected failure on 2nd".into(),
                })
            }
        });
        assert!(partial_fail.is_err());

        assert!(discarded.join(format!("1000-{old_key}.json")).exists());
        assert!(discarded.join(format!("2000-{old_key}.json")).exists());
        assert!(discarded.join(format!("1000-{new_key}.json")).exists());
        assert!(!created_first.unwrap().exists());
        assert_eq!(std::fs::read_dir(&discarded).unwrap().count(), 3);
        let mut all_visible: Vec<String> = list_discarded(&dir, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        all_visible.sort();
        assert_eq!(all_visible, vec!["EXISTING_B", "OLD_1", "OLD_2"]);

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

            // 部分移行されず、新鍵ファイルは 0 件・旧鍵側に M1/M2 が物理的に全件残る。
            let new_key = blake3::hash(to.display().to_string().as_bytes()).to_hex();
            let new_key_files = std::fs::read_dir(&discarded)
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| parse_discarded_filename(&e.path(), new_key.as_str()).is_some())
                .count();
            assert_eq!(new_key_files, 0);
            assert!(m1.exists());
            assert!(m2.exists());
        }

        // OS 非依存: 鍵に一致するエントリの読取 I/O 失敗（ディレクトリを置く）でも部分移行しない。
        let unreadable_entry = discarded.join(format!("1500-{old_key}.json"));
        std::fs::create_dir(&unreadable_entry).unwrap();
        let err = relocate_discarded(&dir, from, to);
        assert!(err.is_err(), "expected entry read error, got {err:?}");
        let new_key = blake3::hash(to.display().to_string().as_bytes()).to_hex();
        let new_key_files = std::fs::read_dir(&discarded)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| parse_discarded_filename(&e.path(), new_key.as_str()).is_some())
            .count();
        assert_eq!(new_key_files, 0);
        assert!(m1.exists());
        assert!(m2.exists());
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
        let mut raced_path: Option<PathBuf> = None;
        let mut retried_path: Option<PathBuf> = None;
        relocate_discarded_with(&dir, from, to, |path, record| {
            if !injected_race {
                injected_race = true;
                raced_path = Some(path.to_path_buf());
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
            } else {
                retried_path = Some(path.to_path_buf());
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
        let raced = raced_path.unwrap();
        let retried = retried_path.unwrap();
        assert_ne!(raced, retried);
        assert!(raced.exists());
        assert!(retried.exists());
        assert!(retried
            .file_name()
            .unwrap()
            .to_string_lossy()
            .ends_with("-1.json"));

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
        let mut created_paths: Vec<PathBuf> = Vec::new();
        let err = relocate_discarded_with(&dir2, from, to, |path, record| {
            call_idx += 1;
            write_discarded_record_new(path, record)?;
            created_paths.push(path.to_path_buf());
            if call_idx == 2 {
                // ファイルは確定済みだが直後にエラーを返す（metadata 失敗等）。
                return Err(NativeError::IoError {
                    message: "simulated post-commit metadata failure".into(),
                });
            }
            Ok(())
        });
        assert!(err.is_err());
        for created in &created_paths {
            assert!(!created.exists(), "created file should be rolled back: {}", created.display());
        }
        assert!(disc2.join(format!("1000-{old_key}.json")).exists());
        assert!(disc2.join(format!("2000-{old_key}.json")).exists());
        assert!(disc2.join(format!("1000-{new_key}.json")).exists());
        assert_eq!(std::fs::read_dir(&disc2).unwrap().count(), 3);
        let mut visible: Vec<String> = list_discarded(&dir2, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        visible.sort();
        assert_eq!(visible, vec!["EXISTING_B", "OLD_1", "OLD_2"]);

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

        let new_m = list_discarded(&dir, to)[0].0.clone();
        assert_eq!(parse_discarded_filename(&new_m, new_key.as_str()), Some(49));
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

        let x_at_a = list_discarded(&dir, doc_a)[0].0.clone();
        let m_at_b = list_discarded(&dir, doc_b)[0].0.clone();
        assert!(x_at_a.exists());
        assert!(m_at_b.exists());

        // 旧実装の JSON に残っていた `relocatedFrom` フィールドが存在しても、名前一致で消さない。
        let mut m_val: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&m_at_b).unwrap()).unwrap();
        m_val["relocatedFrom"] =
            serde_json::json!(x_at_a.file_name().unwrap().to_string_lossy().into_owned());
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
                    lineage_epoch: 0,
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
        assert!(discarded.join(format!("1000-{old_key}.json")).exists());
        assert!(discarded.join(format!("2000-{old_key}.json")).exists());
        let mut visible: Vec<String> = list_discarded(&dir, to)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        visible.sort();
        assert_eq!(visible, vec!["OLD_1", "OLD_2", "OTHER_WRITER_B"]);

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
            // 旧ファイル 2 件は物理的に無傷で残る。locked_first（OLD_1, gen=1）はロックにより
            // 巻き戻しを保留したため to 側の勝者となり、OLD_2 も改名系譜で to 側から読める。
            assert!(disc_locked.join(format!("1000-{old_key}.json")).exists());
            assert!(disc_locked.join(format!("2000-{old_key}.json")).exists());
            let mut to_after: Vec<String> = list_discarded(&dir_locked, to)
                .into_iter()
                .map(|(_, _, s)| s.content)
                .collect();
            to_after.sort();
            assert_eq!(to_after, vec!["OLD_1", "OLD_2"]);
            // ロック解除後に再試行すれば OLD_1 の旧残骸掃除と OLD_2 の物理追いつき移行が完遂する。
            relocate_discarded(&dir_locked, from, to).unwrap();
            let mut retried: Vec<String> = list_discarded(&dir_locked, to)
                .into_iter()
                .map(|(_, _, s)| s.content)
                .collect();
            retried.sort();
            assert_eq!(retried, vec!["OLD_1", "OLD_2"]);
            assert!(list_discarded(&dir_locked, from).is_empty());
            assert!(!disc_locked.join(format!("1000-{old_key}.json")).exists());
            assert!(!disc_locked.join(format!("2000-{old_key}.json")).exists());
            let _ = std::fs::remove_dir_all(dir_locked);
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    /// P1 #1 (#138 第3回再レビュー): 2 件移行中の (1) 新 M1 の別 ID `B` への置換、
    /// (2) 新 M1 の削除、(3) 旧 M1 の別 ID `B` への置換の 3 通りすべてで本文を 1 件も失わない。
    #[test]
    fn ac_s_13_relocate_discarded_barrier_preserves_bodies_on_new_replace_new_delete_and_old_replace()
    {
        let from = Path::new("C:/notes/a.md");
        let to = Path::new("C:/notes/b.md");
        let old_key = blake3::hash(from.display().to_string().as_bytes()).to_hex();

        let seed_two = |name: &str| -> (PathBuf, PathBuf, PathBuf, PathBuf) {
            let dir = temp_dir(name);
            let discarded = dir.join("recovery").join("discarded");
            std::fs::create_dir_all(&discarded).unwrap();
            let old1 = discarded.join(format!("1000-{old_key}.json"));
            let old2 = discarded.join(format!("2000-{old_key}.json"));
            write_snapshot_at(
                &old1,
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M1".into(),
                    saved_at: 1000,
                    base: None,
                },
            )
            .unwrap();
            write_snapshot_at(
                &old2,
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M2".into(),
                    saved_at: 2000,
                    base: None,
                },
            )
            .unwrap();
            (dir, discarded, old1, old2)
        };

        // (1) 2 件目の書込中に新 M1 が別 ID の B へ置換され、2 件目も正常に書き込まれる。
        {
            let (dir, _, old1, old2) = seed_two("relocate-barrier-new-replaced");
            let mut calls = 0usize;
            let mut first_target: Option<PathBuf> = None;
            let mut second_target: Option<PathBuf> = None;
            let res = relocate_discarded_with(&dir, from, to, |path, record| {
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
                            content: "OTHER_B".into(),
                            saved_at: 1000,
                            base: None,
                        },
                        stash_id: Some("other-writer-b-1".into()),
                        relocation_gen: 0,
                        lineage_epoch: 0,
                    };
                    crate::filesystem::atomic::write_atomic(
                        replaced,
                        serde_json::to_string(&other_b).unwrap().as_bytes(),
                    )
                    .unwrap();
                    second_target = Some(path.to_path_buf());
                    write_discarded_record_new(path, record)
                }
            });
            assert!(res.is_err(), "barrier must fail when new M1 was replaced");
            assert!(old1.exists());
            assert!(old2.exists());
            assert!(first_target.unwrap().exists());
            assert!(!second_target.unwrap().exists());
            let mut to_bodies: Vec<String> = list_discarded(&dir, to)
                .into_iter()
                .map(|(_, _, s)| s.content)
                .collect();
            to_bodies.sort();
            assert_eq!(to_bodies, vec!["M1", "M2", "OTHER_B"]);
            let _ = std::fs::remove_dir_all(dir);
        }

        // (2) 2 件目の書込中に新 M1 が削除され、2 件目も正常に書き込まれる。
        {
            let (dir, _, old1, old2) = seed_two("relocate-barrier-new-deleted");
            let mut calls = 0usize;
            let mut first_target: Option<PathBuf> = None;
            let mut second_target: Option<PathBuf> = None;
            let res = relocate_discarded_with(&dir, from, to, |path, record| {
                calls += 1;
                if calls == 1 {
                    write_discarded_record_new(path, record)?;
                    first_target = Some(path.to_path_buf());
                    Ok(())
                } else {
                    std::fs::remove_file(first_target.as_ref().unwrap()).unwrap();
                    second_target = Some(path.to_path_buf());
                    write_discarded_record_new(path, record)
                }
            });
            assert!(res.is_err(), "barrier must fail when new M1 was deleted");
            assert!(old1.exists());
            assert!(old2.exists());
            assert!(!second_target.unwrap().exists());
            let mut to_bodies: Vec<String> = list_discarded(&dir, to)
                .into_iter()
                .map(|(_, _, s)| s.content)
                .collect();
            to_bodies.sort();
            assert_eq!(to_bodies, vec!["M1", "M2"]);
            let _ = std::fs::remove_dir_all(dir);
        }

        // (3) 2 件目の書込中に旧 M1 が別 ID の B へ置換され、2 件目も正常に書き込まれる。
        {
            let (dir, _, old1, old2) = seed_two("relocate-barrier-old-replaced");
            let mut calls = 0usize;
            let res = relocate_discarded_with(&dir, from, to, |path, record| {
                calls += 1;
                if calls == 2 {
                    let other_b = DiscardedRecord {
                        snapshot: RecoverySnapshot {
                            path: from.display().to_string(),
                            content: "REPLACED_OLD_B".into(),
                            saved_at: 1000,
                            base: None,
                        },
                        stash_id: Some("other-writer-b-old".into()),
                        relocation_gen: 0,
                        lineage_epoch: 0,
                    };
                    crate::filesystem::atomic::write_atomic(
                        &old1,
                        serde_json::to_string(&other_b).unwrap().as_bytes(),
                    )
                    .unwrap();
                }
                write_discarded_record_new(path, record)
            });
            assert!(res.is_ok(), "unexpected error: {res:?}");
            assert!(old1.exists(), "replaced old1 (B) must not be deleted");
            assert!(!old2.exists(), "untouched old2 should be cleaned up");
            let mut all_bodies: Vec<String> = list_discarded(&dir, from)
                .into_iter()
                .chain(list_discarded(&dir, to))
                .map(|(_, _, s)| s.content)
                .collect();
            all_bodies.sort();
            assert_eq!(all_bodies, vec!["M1", "M2", "REPLACED_OLD_B"]);
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// P2 #1 (#138 第3回再レビュー): 巻き戻し時に `stashId`・`relocationGen`・`snapshot.path` を
    /// 保ったまま本文だけ B に変更された新ファイルも完全バイト照合で保護する。
    #[test]
    fn ac_s_13_relocate_discarded_rollback_preserves_same_id_content_only_change() {
        let dir = temp_dir("relocate-rollback-same-id-content");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();

        let from = Path::new("C:/notes/a.md");
        let to = Path::new("C:/notes/b.md");
        let old_key = blake3::hash(from.display().to_string().as_bytes()).to_hex();

        write_snapshot_at(
            &discarded.join(format!("1000-{old_key}.json")),
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "M1".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();
        write_snapshot_at(
            &discarded.join(format!("2000-{old_key}.json")),
            &RecoverySnapshot {
                path: from.display().to_string(),
                content: "M2".into(),
                saved_at: 2000,
                base: None,
            },
        )
        .unwrap();

        let mut calls = 0usize;
        let mut first_target: Option<PathBuf> = None;
        let mut first_record: Option<DiscardedRecord> = None;
        let err = relocate_discarded_with(&dir, from, to, |path, record| {
            calls += 1;
            if calls == 1 {
                write_discarded_record_new(path, record)?;
                first_target = Some(path.to_path_buf());
                first_record = Some(record.clone());
                Ok(())
            } else {
                let target1 = first_target.as_ref().unwrap();
                let mut mutated = first_record.as_ref().unwrap().clone();
                mutated.snapshot.content = "SAME_ID_CONTENT_B".into();
                crate::filesystem::atomic::write_atomic(
                    target1,
                    serde_json::to_string(&mutated).unwrap().as_bytes(),
                )
                .unwrap();
                Err(NativeError::IoError {
                    message: "injected failure on 2nd after content-only mutation".into(),
                })
            }
        });
        assert!(err.is_err());

        let target1 = first_target.as_ref().unwrap();
        assert!(target1.exists(), "content-mutated B must not be deleted on rollback");
        let persisted: DiscardedRecord =
            serde_json::from_slice(&std::fs::read(target1).unwrap()).unwrap();
        assert_eq!(persisted.snapshot.content, "SAME_ID_CONTENT_B");

        let old1_disk: DiscardedRecord = serde_json::from_slice(
            &std::fs::read(discarded.join(format!("1000-{old_key}.json"))).unwrap(),
        )
        .unwrap();
        assert_eq!(old1_disk.snapshot.content, "M1");
        assert!(discarded.join(format!("2000-{old_key}.json")).exists());
        let mut all_bodies: Vec<String> = list_discarded(&dir, from)
            .into_iter()
            .chain(list_discarded(&dir, to))
            .map(|(_, _, s)| s.content)
            .collect();
        all_bodies.sort();
        assert_eq!(all_bodies, vec!["M1", "M2", "SAME_ID_CONTENT_B"]);

        let _ = std::fs::remove_dir_all(dir);
    }

    /// P1 #2 (#138 第3回再レビュー): `discard_recovery` は置換禁止の単一 OS 操作
    /// （Windows `MoveFileExW(..., 0)` / Linux `RENAME_NOREPLACE` / macOS `RENAME_EXCL`）と
    /// `RECOVERY_LOCK` による live recovery 直列化で、既存退避の上書きも並走 `write_recovery`
    /// による新しい控え NEW の消失も起こさない。
    #[test]
    fn ac_s_13_discard_recovery_atomic_move_and_live_serialization_preserve_new_snapshot() {
        let dir = temp_dir("discard-atomic-move");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();

        // 1. move_without_overwrite は既存 target を上書きせず AlreadyExists で失敗し、双方を無傷で保つ。
        let src = dir.join("src.json");
        let dst = dir.join("dst.json");
        std::fs::write(&src, b"OLD_LIVE").unwrap();
        std::fs::write(&dst, b"EXISTING_TARGET").unwrap();
        let collision = move_without_overwrite(&src, &dst);
        assert!(
            matches!(collision, Err(NativeError::AlreadyExists { .. })),
            "expected AlreadyExists, got {collision:?}"
        );
        assert_eq!(std::fs::read(&src).unwrap(), b"OLD_LIVE");
        assert_eq!(std::fs::read(&dst).unwrap(), b"EXISTING_TARGET");

        // 2. 空いている target へは 1 操作で移動し、元ファイルは消える。
        let free_dst = dir.join("dst-free.json");
        move_without_overwrite(&src, &free_dst).unwrap();
        assert!(!src.exists());
        assert_eq!(std::fs::read(&free_dst).unwrap(), b"OLD_LIVE");

        // Windows: source が削除・移動禁止（share_mode(3)）で開かれているときは target を作らず失敗する。
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let locked_src = dir.join("locked-src.json");
            let locked_dst = dir.join("locked-dst.json");
            std::fs::write(&locked_src, b"LOCKED_LIVE").unwrap();
            let _lock = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(3)
                .open(&locked_src)
                .unwrap();
            assert!(move_without_overwrite(&locked_src, &locked_dst).is_err());
            assert!(locked_src.exists());
            assert!(!locked_dst.exists());
        }

        // 3. RECOVERY_LOCK により discard_recovery 実行中の並走 write_recovery(NEW) は直列化され、
        // OLD は退避先へ、NEW は live に確実に残る。
        let doc = Path::new("C:/notes/live-race.md");
        write_recovery(&dir, &snapshot("C:/notes/live-race.md", "OLD")).unwrap();
        let (tx_entered, rx_entered) = std::sync::mpsc::channel();
        let (tx_proceed, rx_proceed) = std::sync::mpsc::channel();
        let (tx_wrote, rx_wrote) = std::sync::mpsc::channel();

        let dir_t1 = dir.clone();
        let t1 = std::thread::spawn(move || {
            discard_recovery_with(&dir_t1, Path::new("C:/notes/live-race.md"), move || {
                tx_entered.send(()).unwrap();
                rx_proceed.recv().unwrap();
            })
        });
        rx_entered
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();

        let dir_t2 = dir.clone();
        let t2 = std::thread::spawn(move || {
            let res = write_recovery(&dir_t2, &snapshot("C:/notes/live-race.md", "NEW"));
            tx_wrote.send(()).unwrap();
            res
        });

        // discard_recovery が RECOVERY_LOCK を保持している間は write_recovery が先に完了しない。
        assert!(
            rx_wrote
                .recv_timeout(std::time::Duration::from_millis(50))
                .is_err(),
            "write_recovery must wait for RECOVERY_LOCK held by discard_recovery"
        );
        tx_proceed.send(()).unwrap();
        t1.join().unwrap().unwrap();
        t2.join().unwrap().unwrap();

        assert_eq!(
            read_recovery(&dir, doc).map(|s| s.content),
            Some("NEW".to_string())
        );
        let discarded_bodies: Vec<String> = list_discarded(&dir, doc)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(discarded_bodies, vec!["OLD"]);

        // 4. 5 万字級の大きな退避本文でも付け替え・検証・読戻しが欠損なく完了する（ORG-010）。
        let large_dir = temp_dir("relocate-large-doc");
        let large_from = Path::new("C:/notes/large-a.md");
        let large_to = Path::new("C:/notes/large-b.md");
        let large_body = "あいうえお12345\n".repeat(5_000);
        set_aside_body(&large_dir, large_from, large_body.clone(), None).unwrap();
        relocate_discarded(&large_dir, large_from, large_to).unwrap();
        assert!(list_discarded(&large_dir, large_from).is_empty());
        let large_moved = list_discarded(&large_dir, large_to);
        assert_eq!(large_moved.len(), 1);
        assert_eq!(large_moved[0].2.content, large_body);

        let _ = std::fs::remove_dir_all(dir);
        let _ = std::fs::remove_dir_all(large_dir);
    }

    /// P1 #3 (#138 第3回再レビュー): 旧削除失敗後に掃除を挟まず旧名再利用と改名連鎖（a→b, c→a→z→w）が
    /// 起きても、全文書横断の最新世代判定により旧残骸 M が別文書へ混入・昇格せず b に残る。
    /// また他ファイルが読取不能（判定不能）なときは残骸を昇格・削除せず Err で中断する。
    #[test]
    fn ac_s_13_cross_document_stash_generation_prevents_stale_remnant_hijack_and_unreadable_promotion()
    {
        let dir = temp_dir("relocate-cross-doc-gen");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();

        let doc_a = Path::new("C:/notes/a.md");
        let doc_b = Path::new("C:/notes/b.md");
        let doc_c = Path::new("C:/notes/c.md");
        let doc_z = Path::new("C:/notes/z.md");
        let doc_w = Path::new("C:/notes/w.md");
        let key_a = blake3::hash(doc_a.display().to_string().as_bytes()).to_hex();
        let key_b = blake3::hash(doc_b.display().to_string().as_bytes()).to_hex();
        let key_c = blake3::hash(doc_c.display().to_string().as_bytes()).to_hex();

        let old_m = discarded.join(format!("1000-{key_a}.json"));
        write_snapshot_at(
            &old_m,
            &RecoverySnapshot {
                path: doc_a.display().to_string(),
                content: "M".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();
        write_snapshot_at(
            &discarded.join(format!("2000-{key_c}.json")),
            &RecoverySnapshot {
                path: doc_c.display().to_string(),
                content: "X".into(),
                saved_at: 2000,
                base: None,
            },
        )
        .unwrap();

        // 1. a -> b で旧 M の削除を拒否し、直後に解除する。
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let lock = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(3)
                .open(&old_m)
                .unwrap();
            relocate_discarded(&dir, doc_a, doc_b).unwrap();
            drop(lock);
        }
        #[cfg(not(windows))]
        {
            let old_bytes = std::fs::read(&old_m).unwrap();
            relocate_discarded(&dir, doc_a, doc_b).unwrap();
            std::fs::write(&old_m, old_bytes).unwrap();
        }
        assert!(old_m.exists());
        assert!(list_discarded(&dir, doc_b)
            .iter()
            .any(|(p, _, s)| s.content == "M"
                && parse_discarded_filename(p, key_b.as_str()) == Some(1000)));

        // 2. 掃除を挟まず c -> a。再利用した a の一覧には X だけが出る（別文書 b の M は混入しない）。
        relocate_discarded(&dir, doc_c, doc_a).unwrap();
        let a_list: Vec<String> = list_discarded(&dir, doc_a)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(a_list, vec!["X"]);

        // 3. a -> z -> w と改名連鎖したあと b に N を退避しても、b に M・N、w に X だけが残る。
        relocate_discarded(&dir, doc_a, doc_z).unwrap();
        relocate_discarded(&dir, doc_z, doc_w).unwrap();
        set_aside_body(&dir, doc_b, "N".into(), None).unwrap();

        let mut b_bodies: Vec<String> = list_discarded(&dir, doc_b)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        b_bodies.sort();
        assert_eq!(b_bodies, vec!["M", "N"]);

        let w_bodies: Vec<String> = list_discarded(&dir, doc_w)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(w_bodies, vec!["X"]);
        assert!(list_discarded(&dir, doc_a).is_empty());

        // 4. 判定不能時（b の最新世代ファイルが読取不能）の保護: a -> z で残骸 M を昇格・削除しない。
        let dir2 = temp_dir("relocate-cross-doc-unreadable");
        let disc2 = dir2.join("recovery").join("discarded");
        std::fs::create_dir_all(&disc2).unwrap();
        let old_m2 = disc2.join(format!("1000-{key_a}.json"));
        write_snapshot_at(
            &old_m2,
            &RecoverySnapshot {
                path: doc_a.display().to_string(),
                content: "M".into(),
                saved_at: 1000,
                base: None,
            },
        )
        .unwrap();
        write_snapshot_at(
            &disc2.join(format!("2000-{key_c}.json")),
            &RecoverySnapshot {
                path: doc_c.display().to_string(),
                content: "X".into(),
                saved_at: 2000,
                base: None,
            },
        )
        .unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let lock = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(3)
                .open(&old_m2)
                .unwrap();
            relocate_discarded(&dir2, doc_a, doc_b).unwrap();
            drop(lock);
        }
        #[cfg(not(windows))]
        {
            let old_bytes = std::fs::read(&old_m2).unwrap();
            relocate_discarded(&dir2, doc_a, doc_b).unwrap();
            std::fs::write(&old_m2, old_bytes).unwrap();
        }
        relocate_discarded(&dir2, doc_c, doc_a).unwrap();

        let b_file = list_discarded(&dir2, doc_b)[0].0.clone();
        let key_z = blake3::hash(doc_z.display().to_string().as_bytes()).to_hex();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let b_lock = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&b_file)
                .unwrap();
            let err = relocate_discarded(&dir2, doc_a, doc_z);
            drop(b_lock);
            assert!(err.is_err(), "unreadable third-doc file must abort relocate");
        }
        #[cfg(not(windows))]
        {
            let blocker = disc2.join("9999-blocker.json");
            std::fs::create_dir(&blocker).unwrap();
            let err = relocate_discarded(&dir2, doc_a, doc_z);
            std::fs::remove_dir(&blocker).unwrap();
            assert!(err.is_err(), "unreadable entry must abort relocate");
        }
        // ロック中は z 鍵への物理コピーも残骸昇格も削除も一切行われない。
        let z_phys_before = std::fs::read_dir(&disc2)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| parse_discarded_filename(&e.path(), key_z.as_str()).is_some())
            .count();
        assert_eq!(z_phys_before, 0);
        assert!(old_m2.exists());
        assert!(b_file.exists());
        // 読取不能の解消後は正常に X だけを z へ物理移行し、M は b に残る。
        relocate_discarded(&dir2, doc_a, doc_z).unwrap();
        let z_bodies: Vec<String> = list_discarded(&dir2, doc_z)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(z_bodies, vec!["X"]);
        let b2_bodies: Vec<String> = list_discarded(&dir2, doc_b)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(b2_bodies, vec!["M"]);

        let _ = std::fs::remove_dir_all(dir);
        let _ = std::fs::remove_dir_all(dir2);
    }

    /// P1 #2 (#138 第4回再レビュー): 2 件目失敗による巻き戻し時に、旧 M1 がすでに削除または
    /// 別内容 B へ置換されていた場合、唯一残った新 M1 を巻き戻しで削除せず保護する。
    #[test]
    fn ac_s_13_rollback_preserves_new_copy_when_old_source_was_deleted_or_replaced() {
        let from = Path::new("C:/notes/a.md");
        let to = Path::new("C:/notes/b.md");
        let old_key = blake3::hash(from.display().to_string().as_bytes()).to_hex();

        // Sub-case A: 2 件目コールバック中に旧 M1 が削除され、2 件目が失敗して巻き戻す。
        {
            let dir = temp_dir("rollback-old-deleted");
            let discarded = dir.join("recovery").join("discarded");
            std::fs::create_dir_all(&discarded).unwrap();
            let old1 = discarded.join(format!("1000-{old_key}.json"));
            let old2 = discarded.join(format!("2000-{old_key}.json"));
            write_snapshot_at(
                &old1,
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M1".into(),
                    saved_at: 1000,
                    base: None,
                },
            )
            .unwrap();
            write_snapshot_at(
                &old2,
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M2".into(),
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
                    std::fs::remove_file(&old1).unwrap();
                    Err(NativeError::IoError {
                        message: "injected failure on 2nd after old1 deleted".into(),
                    })
                }
            });
            assert!(err.is_err());
            let new1 = first_target.as_ref().unwrap();
            assert!(
                new1.exists(),
                "new M1 must survive rollback when old M1 was already deleted"
            );
            assert!(old2.exists());
            let mut all_bodies: Vec<String> = list_discarded(&dir, from)
                .into_iter()
                .chain(list_discarded(&dir, to))
                .map(|(_, _, s)| s.content)
                .collect();
            all_bodies.sort();
            assert_eq!(all_bodies, vec!["M1", "M2"]);
            let _ = std::fs::remove_dir_all(dir);
        }

        // Sub-case B: 2 件目コールバック中に旧 M1 が B へ置換され、2 件目が失敗して巻き戻す。
        {
            let dir = temp_dir("rollback-old-replaced");
            let discarded = dir.join("recovery").join("discarded");
            std::fs::create_dir_all(&discarded).unwrap();
            let old1 = discarded.join(format!("1000-{old_key}.json"));
            let old2 = discarded.join(format!("2000-{old_key}.json"));
            write_snapshot_at(
                &old1,
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M1".into(),
                    saved_at: 1000,
                    base: None,
                },
            )
            .unwrap();
            write_snapshot_at(
                &old2,
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M2".into(),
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
                    let replaced_b = DiscardedRecord {
                        snapshot: RecoverySnapshot {
                            path: from.display().to_string(),
                            content: "REPLACED_B".into(),
                            saved_at: 1000,
                            base: None,
                        },
                        stash_id: Some("other-writer-b-rollback".into()),
                        relocation_gen: 0,
                        lineage_epoch: 0,
                    };
                    crate::filesystem::atomic::write_atomic(
                        &old1,
                        serde_json::to_string(&replaced_b).unwrap().as_bytes(),
                    )
                    .unwrap();
                    Err(NativeError::IoError {
                        message: "injected failure on 2nd after old1 replaced".into(),
                    })
                }
            });
            assert!(err.is_err());
            let new1 = first_target.as_ref().unwrap();
            assert!(
                new1.exists(),
                "new M1 must survive rollback when old M1 was replaced by B"
            );
            assert!(old1.exists());
            assert!(old2.exists());
            let mut all_bodies: Vec<String> = list_discarded(&dir, from)
                .into_iter()
                .chain(list_discarded(&dir, to))
                .map(|(_, _, s)| s.content)
                .collect();
            all_bodies.sort();
            assert_eq!(all_bodies, vec!["M1", "M2", "REPLACED_B"]);
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// P1 #3 (#138 第4回再レビュー): 同じ `stashId` でも本文（または `base`）が異なる 2 件は
    /// 別の論理退避として扱い、次の `set_aside_body` の掃除でも消さず両方を取り出せる。
    #[test]
    fn ac_s_13_same_stash_id_with_different_content_survives_subsequent_prune_and_remains_readable()
    {
        let from = Path::new("C:/notes/a.md");
        let to = Path::new("C:/notes/b.md");
        let other = Path::new("C:/notes/other.md");
        let old_key = blake3::hash(from.display().to_string().as_bytes()).to_hex();

        // Sub-case A: 巻き戻しで残った新側本文変更 B と旧 M1 が、次の退避掃除後も両方残って読める。
        {
            let dir = temp_dir("same-id-diff-content-rollback-prune");
            let discarded = dir.join("recovery").join("discarded");
            std::fs::create_dir_all(&discarded).unwrap();
            let old1 = discarded.join(format!("1000-{old_key}.json"));
            let old2 = discarded.join(format!("2000-{old_key}.json"));
            write_snapshot_at(
                &old1,
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M1".into(),
                    saved_at: 1000,
                    base: None,
                },
            )
            .unwrap();
            write_snapshot_at(
                &old2,
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M2".into(),
                    saved_at: 2000,
                    base: None,
                },
            )
            .unwrap();

            let mut calls = 0usize;
            let mut first_target: Option<PathBuf> = None;
            let mut first_record: Option<DiscardedRecord> = None;
            let err = relocate_discarded_with(&dir, from, to, |path, record| {
                calls += 1;
                if calls == 1 {
                    write_discarded_record_new(path, record)?;
                    first_target = Some(path.to_path_buf());
                    first_record = Some(record.clone());
                    Ok(())
                } else {
                    let mut mutated = first_record.as_ref().unwrap().clone();
                    mutated.snapshot.content = "SAME_ID_CONTENT_B".into();
                    crate::filesystem::atomic::write_atomic(
                        first_target.as_ref().unwrap(),
                        serde_json::to_string(&mutated).unwrap().as_bytes(),
                    )
                    .unwrap();
                    Err(NativeError::IoError {
                        message: "injected failure".into(),
                    })
                }
            });
            assert!(err.is_err());

            // 別文書への追加退避で prune_discarded を走らせても旧 M1 も B も消えない。
            set_aside_body(&dir, other, "EXTRA".into(), None).unwrap();
            assert!(old1.exists(), "old M1 must not be pruned as duplicate of B");
            assert!(first_target.as_ref().unwrap().exists());
            let mut bodies: Vec<String> = list_discarded(&dir, from)
                .into_iter()
                .chain(list_discarded(&dir, to))
                .map(|(_, _, s)| s.content)
                .collect();
            bodies.sort();
            assert_eq!(bodies, vec!["M1", "M2", "SAME_ID_CONTENT_B"]);
            let _ = std::fs::remove_dir_all(dir);
        }

        // Sub-case B: 明示的 stashId を持つ旧 M1 の本文だけを B に変えて 2 件目を成功させたあと、
        // 次の掃除でも B と新 M1・M2 のすべてが残り両方取り出せる。
        {
            let dir = temp_dir("same-id-diff-content-commit-prune");
            let discarded = dir.join("recovery").join("discarded");
            std::fs::create_dir_all(&discarded).unwrap();
            let old1 = discarded.join(format!("1000-{old_key}.json"));
            let old2 = discarded.join(format!("2000-{old_key}.json"));
            let explicit_m1 = DiscardedRecord {
                snapshot: RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M1".into(),
                    saved_at: 1000,
                    base: None,
                },
                stash_id: Some("explicit-stash-m1".into()),
                relocation_gen: 0,
                lineage_epoch: 0,
            };
            write_discarded_record_new(&old1, &explicit_m1).unwrap();
            write_snapshot_at(
                &old2,
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M2".into(),
                    saved_at: 2000,
                    base: None,
                },
            )
            .unwrap();

            let mut calls = 0usize;
            relocate_discarded_with(&dir, from, to, |path, record| {
                calls += 1;
                if calls == 2 {
                    let mut mutated_old = explicit_m1.clone();
                    mutated_old.snapshot.content = "OLD_SAME_ID_B".into();
                    crate::filesystem::atomic::write_atomic(
                        &old1,
                        serde_json::to_string(&mutated_old).unwrap().as_bytes(),
                    )
                    .unwrap();
                }
                write_discarded_record_new(path, record)
            })
            .unwrap();

            set_aside_body(&dir, other, "EXTRA".into(), None).unwrap();
            assert!(old1.exists(), "mutated old B must not be pruned as duplicate of M1");
            let mut bodies: Vec<String> = list_discarded(&dir, from)
                .into_iter()
                .chain(list_discarded(&dir, to))
                .map(|(_, _, s)| s.content)
                .collect();
            bodies.sort();
            assert_eq!(bodies, vec!["M1", "M2", "OLD_SAME_ID_B"]);
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// P1 #4 (#138 第4回再レビュー):
    /// 1. b の M を share_mode(0) でロック中でも a の一覧に旧残骸 M が復活しない。
    /// 2. ロック中に a→z が起きて物理付け替えに失敗したあと、ロック解除→z→w、Y を退避した d→a、
    ///    a→q、追加退避で掃除しても、X は w に残り q に混入せず、q には Y、b には M・N が残る。
    #[test]
    fn ac_s_13_lineage_journal_prevents_lock_resurrection_and_post_read_fail_rename_hijack() {
        let dir = temp_dir("lineage-lock-and-hijack");
        let discarded = dir.join("recovery").join("discarded");
        std::fs::create_dir_all(&discarded).unwrap();

        let doc_a = Path::new("C:/notes/a.md");
        let doc_b = Path::new("C:/notes/b.md");
        let doc_c = Path::new("C:/notes/c.md");
        let doc_d = Path::new("C:/notes/d.md");
        let doc_z = Path::new("C:/notes/z.md");
        let doc_w = Path::new("C:/notes/w.md");
        let doc_q = Path::new("C:/notes/q.md");

        set_aside_body(&dir, doc_a, "M".into(), None).unwrap();
        set_aside_body(&dir, doc_c, "X".into(), None).unwrap();
        let old_m = list_discarded(&dir, doc_a)[0].0.clone();

        // 1. a -> b で旧 M の削除だけ拒否し、解除して c -> a。
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let lock = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(3)
                .open(&old_m)
                .unwrap();
            relocate_discarded(&dir, doc_a, doc_b).unwrap();
            drop(lock);
        }
        #[cfg(not(windows))]
        {
            let old_bytes = std::fs::read(&old_m).unwrap();
            relocate_discarded(&dir, doc_a, doc_b).unwrap();
            std::fs::write(&old_m, old_bytes).unwrap();
        }
        relocate_discarded(&dir, doc_c, doc_a).unwrap();
        assert_eq!(
            list_discarded(&dir, doc_a)
                .into_iter()
                .map(|(_, _, s)| s.content)
                .collect::<Vec<_>>(),
            vec!["X"]
        );

        let b_file = list_discarded(&dir, doc_b)[0].0.clone();

        // 2. b の M を share_mode(0) でロック中も a の一覧に M が復活せず X のみ。
        // 3. さらにロック中に a -> z を実行（物理コピー失敗）したあと解除。
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let b_lock = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&b_file)
                .unwrap();
            let a_while_locked: Vec<String> = list_discarded(&dir, doc_a)
                .into_iter()
                .map(|(_, _, s)| s.content)
                .collect();
            assert_eq!(
                a_while_locked,
                vec!["X"],
                "stale M must not resurrect in a while b is locked"
            );
            assert!(relocate_discarded(&dir, doc_a, doc_z).is_err());
            drop(b_lock);
        }
        #[cfg(not(windows))]
        {
            let blocker = discarded.join("9999999999999-blocker.json");
            std::fs::create_dir(&blocker).unwrap();
            assert!(relocate_discarded(&dir, doc_a, doc_z).is_err());
            std::fs::remove_dir(&blocker).unwrap();
        }

        // 4. 解除後に z -> w、Y を退避した d -> a、a -> q、追加退避で掃除。
        relocate_discarded(&dir, doc_z, doc_w).unwrap();
        set_aside_body(&dir, doc_d, "Y".into(), None).unwrap();
        relocate_discarded(&dir, doc_d, doc_a).unwrap();
        relocate_discarded(&dir, doc_a, doc_q).unwrap();
        set_aside_body(&dir, doc_b, "N".into(), None).unwrap();

        let mut b_bodies: Vec<String> = list_discarded(&dir, doc_b)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        b_bodies.sort();
        assert_eq!(b_bodies, vec!["M", "N"]);

        let w_bodies: Vec<String> = list_discarded(&dir, doc_w)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(w_bodies, vec!["X"]);

        let q_bodies: Vec<String> = list_discarded(&dir, doc_q)
            .into_iter()
            .map(|(_, _, s)| s.content)
            .collect();
        assert_eq!(q_bodies, vec!["Y"]);

        assert!(list_discarded(&dir, doc_a).is_empty());
        assert!(list_discarded(&dir, doc_z).is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    /// P1 #1 (#138 第4回再レビュー): 全件照合バリア通過後、各旧ファイル・重複ファイルの削除直前に
    /// 生存側（新 M1・新 M2・既存勝者・prune 勝者）が削除または別 ID・同一 ID 本文改変 B で置換されても、
    /// `delete_with_verified_survivor` が削除側を絶対に消さず最後の本文を保護する。
    #[test]
    fn ac_s_13_delete_with_verified_survivor_preserves_last_copy_on_commit_retry_and_prune() {
        let from = Path::new("C:/notes/a.md");
        let to = Path::new("C:/notes/b.md");
        let old_key = blake3::hash(from.display().to_string().as_bytes()).to_hex();

        let seed_two = |name: &str| -> (PathBuf, PathBuf, PathBuf, PathBuf) {
            let dir = temp_dir(name);
            let discarded = dir.join("recovery").join("discarded");
            std::fs::create_dir_all(&discarded).unwrap();
            let old1 = discarded.join(format!("1000-{old_key}.json"));
            let old2 = discarded.join(format!("2000-{old_key}.json"));
            write_snapshot_at(
                &old1,
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M1".into(),
                    saved_at: 1000,
                    base: None,
                },
            )
            .unwrap();
            write_snapshot_at(
                &old2,
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M2".into(),
                    saved_at: 2000,
                    base: None,
                },
            )
            .unwrap();
            (dir, discarded, old1, old2)
        };

        // 1. バリア通過後、旧 M1 削除直前に新 M1 を削除 -> 旧 M1 が残り Err を返す。
        {
            let (dir, _, old1, old2) = seed_two("survivor-commit-delete-new1");
            let new_targets = std::cell::RefCell::new(Vec::<PathBuf>::new());
            let res = relocate_discarded_with_hooks(
                &dir,
                from,
                to,
                |path, record| {
                    write_discarded_record_new(path, record)?;
                    new_targets.borrow_mut().push(path.to_path_buf());
                    Ok(())
                },
                |victim| {
                    if victim == old1 {
                        std::fs::remove_file(&new_targets.borrow()[0]).unwrap();
                    }
                },
            );
            assert!(res.is_err());
            assert!(old1.exists(), "old M1 must survive when new M1 vanished");
            assert!(!old2.exists());
            let mut bodies: Vec<String> = list_discarded(&dir, to)
                .into_iter()
                .map(|(_, _, s)| s.content)
                .collect();
            bodies.sort();
            assert_eq!(bodies, vec!["M1", "M2"]);
            let _ = std::fs::remove_dir_all(dir);
        }

        // 2. バリア通過後、旧 M2 削除直前に新 M2 を削除 -> 旧 M2 が残り Err を返す。
        {
            let (dir, _, old1, old2) = seed_two("survivor-commit-delete-new2");
            let new_targets = std::cell::RefCell::new(Vec::<PathBuf>::new());
            let res = relocate_discarded_with_hooks(
                &dir,
                from,
                to,
                |path, record| {
                    write_discarded_record_new(path, record)?;
                    new_targets.borrow_mut().push(path.to_path_buf());
                    Ok(())
                },
                |victim| {
                    if victim == old2 {
                        std::fs::remove_file(&new_targets.borrow()[1]).unwrap();
                    }
                },
            );
            assert!(res.is_err());
            assert!(!old1.exists());
            assert!(old2.exists(), "old M2 must survive when new M2 vanished");
            let mut bodies: Vec<String> = list_discarded(&dir, to)
                .into_iter()
                .map(|(_, _, s)| s.content)
                .collect();
            bodies.sort();
            assert_eq!(bodies, vec!["M1", "M2"]);
            let _ = std::fs::remove_dir_all(dir);
        }

        // 3. バリア通過後、旧 M1 削除直前に新 M1 を別 ID B と同一 ID 本文改変 B2 へ置換 ->
        //    両方とも旧 M1 が残り B / B2 と M1・M2 のすべてが読める。
        for (label, same_id) in [("other-id", false), ("same-id-content", true)] {
            let (dir, _, old1, _) = seed_two(&format!("survivor-commit-replace-{label}"));
            let new_targets = std::cell::RefCell::new(Vec::<(PathBuf, DiscardedRecord)>::new());
            let res = relocate_discarded_with_hooks(
                &dir,
                from,
                to,
                |path, record| {
                    write_discarded_record_new(path, record)?;
                    new_targets
                        .borrow_mut()
                        .push((path.to_path_buf(), record.clone()));
                    Ok(())
                },
                |victim| {
                    if victim == old1 {
                        let targets = new_targets.borrow();
                        let (ref target1, ref rec1) = targets[0];
                        let mut replaced = rec1.clone();
                        replaced.snapshot.content = "B_REPLACED".into();
                        if !same_id {
                            replaced.stash_id = Some("other-id-post-barrier".into());
                        }
                        crate::filesystem::atomic::write_atomic(
                            target1,
                            serde_json::to_string(&replaced).unwrap().as_bytes(),
                        )
                        .unwrap();
                    }
                },
            );
            assert!(res.is_err());
            assert!(old1.exists(), "old M1 must survive ({label})");
            let mut bodies: Vec<String> = list_discarded(&dir, to)
                .into_iter()
                .map(|(_, _, s)| s.content)
                .collect();
            bodies.sort();
            assert_eq!(bodies, vec!["B_REPLACED", "M1", "M2"]);
            let _ = std::fs::remove_dir_all(dir);
        }

        // 4. 同方向再試行（既存勝者が to にある状態）で、勝者照合後・旧削除直前に既存勝者を削除 -> 旧 M が残る。
        {
            let dir = temp_dir("survivor-retry-delete-winner");
            let discarded = dir.join("recovery").join("discarded");
            std::fs::create_dir_all(&discarded).unwrap();
            let old_m = discarded.join(format!("1000-{old_key}.json"));
            write_snapshot_at(
                &old_m,
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M_RETRY".into(),
                    saved_at: 1000,
                    base: None,
                },
            )
            .unwrap();
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                let lock = std::fs::OpenOptions::new()
                    .read(true)
                    .share_mode(3)
                    .open(&old_m)
                    .unwrap();
                relocate_discarded(&dir, from, to).unwrap();
                drop(lock);
            }
            #[cfg(not(windows))]
            {
                let old_bytes = std::fs::read(&old_m).unwrap();
                relocate_discarded(&dir, from, to).unwrap();
                std::fs::write(&old_m, old_bytes).unwrap();
            }
            let winner_at_to = list_discarded(&dir, to)[0].0.clone();
            assert_ne!(winner_at_to, old_m);

            let res = relocate_discarded_with_hooks(
                &dir,
                from,
                to,
                write_discarded_record_new,
                |victim| {
                    if victim == old_m {
                        std::fs::remove_file(&winner_at_to).unwrap();
                    }
                },
            );
            assert!(res.is_err());
            assert!(old_m.exists(), "old M must survive when existing winner vanished");
            let bodies: Vec<String> = list_discarded(&dir, to)
                .into_iter()
                .map(|(_, _, s)| s.content)
                .collect();
            assert_eq!(bodies, vec!["M_RETRY"]);
            let _ = std::fs::remove_dir_all(dir);
        }

        // 5. prune_discarded で重複敗者の削除直前に勝者が消えても、敗者を消さずに M を残す。
        {
            let dir = temp_dir("survivor-prune-delete-winner");
            let discarded = dir.join("recovery").join("discarded");
            std::fs::create_dir_all(&discarded).unwrap();
            let old_m = discarded.join(format!("1000-{old_key}.json"));
            write_snapshot_at(
                &old_m,
                &RecoverySnapshot {
                    path: from.display().to_string(),
                    content: "M_PRUNE".into(),
                    saved_at: 1000,
                    base: None,
                },
            )
            .unwrap();
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                let lock = std::fs::OpenOptions::new()
                    .read(true)
                    .share_mode(3)
                    .open(&old_m)
                    .unwrap();
                relocate_discarded(&dir, from, to).unwrap();
                drop(lock);
            }
            #[cfg(not(windows))]
            {
                let old_bytes = std::fs::read(&old_m).unwrap();
                relocate_discarded(&dir, from, to).unwrap();
                std::fs::write(&old_m, old_bytes).unwrap();
            }
            let winner_at_to = list_discarded(&dir, to)[0].0.clone();
            let newest_dummy = discarded.join("9999-dummy.json");

            prune_discarded_with_hook(&discarded, DISCARDED_RECOVERY_LIMIT, &newest_dummy, |dup| {
                if dup == old_m {
                    std::fs::remove_file(&winner_at_to).unwrap();
                }
            });
            assert!(old_m.exists(), "duplicate loser must survive when winner vanished during prune");
            let bodies: Vec<String> = list_discarded(&dir, to)
                .into_iter()
                .map(|(_, _, s)| s.content)
                .collect();
            assert_eq!(bodies, vec!["M_PRUNE"]);
            let _ = std::fs::remove_dir_all(dir);
        }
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
