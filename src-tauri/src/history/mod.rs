//! ローカルの変更履歴（ADR-037）。
//!
//! 保存した（ディスクにあった）本文だけを版として残す。未保存の本文は recovery snapshot
//! （ADR-035・`settings` の `recovery/`）の役目で、ここでは扱わない。
//!
//! ```text
//! <App Data>/history/<blake3(文書の絶対パス)>/
//!   path.json                                        文書のパス
//!   <unix ミリ秒>-<きっかけ>-<内容ハッシュ先頭12桁>.md   版の本文（ディスクのバイト列のまま）
//! ```
//!
//! - 1 版 1 ファイル、atomic write。索引ファイルは持たず、一覧はディレクトリを読んで作る
//! - 履歴は補助機能。失敗しても原本の保存は止めない（ADR-037 §6）。失敗はログと
//!   `History::last_failure` に残し、Toast などの通知は出さない（ADR-036 の「知らせるだけ」にも当たらない）
//! - 時刻は `Clock` で注入する。純粋な判定（`plan_removals`）はファイルに触れずに試せる

use crate::errors::{NativeError, Result};
use crate::filesystem::{atomic, hash_bytes};
use crate::watcher::SelfWrites;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub const HISTORY_DIR: &str = "history";
const PATH_FILE: &str = "path.json";
const HASH_PREFIX: usize = 12;

const MINUTE: u64 = 60 * 1000;
const DAY: u64 = 24 * 60 * MINUTE;

/// 上限（ADR-037 §3）。数値は `AUTO-` で調整してよい。テストでは小さい値を渡す。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// 保存の成功のあと、最新の版からこれだけたっていれば残す。
    pub save_interval_ms: u64,
    /// 文書の最後の版からこれより古い版を消す。持ち主のいない履歴は、今からこれより古ければ消す。
    pub keep_ms: u64,
    /// これより古い版は 1 日 1 版（その日の最後の版）にする。
    pub thin_after_ms: u64,
    pub max_versions_per_document: usize,
    pub max_total_bytes: u64,
    pub max_version_bytes: u64,
}

impl Limits {
    pub const DEFAULT: Limits = Limits {
        save_interval_ms: 10 * MINUTE,
        keep_ms: 30 * DAY,
        thin_after_ms: DAY,
        max_versions_per_document: 100,
        max_total_bytes: 200 * 1024 * 1024,
        max_version_bytes: 10 * 1024 * 1024,
    };
}

impl Default for Limits {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// 版を残したきっかけ。ファイル名にそのまま入る。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Trigger {
    /// 開いたときの内容（このセッションで Quiet がまだ書いていない内容を上書きする直前）。
    Open,
    /// 外で変更された内容（Quiet が最後に書いた内容と違うものを上書きする直前）。
    External,
    /// 保存の成功のあと（間隔で間引く）。
    Save,
    /// 文書を離れるとき（切り替え・閉じる・終了・Rename・Archive）。
    Leave,
    /// 「この版に戻す」の前（PR6 で使う）。
    Restore,
}

impl Trigger {
    pub fn as_str(self) -> &'static str {
        match self {
            Trigger::Open => "open",
            Trigger::External => "external",
            Trigger::Save => "save",
            Trigger::Leave => "leave",
            Trigger::Restore => "restore",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "open" => Trigger::Open,
            "external" => Trigger::External,
            "save" => Trigger::Save,
            "leave" => Trigger::Leave,
            "restore" => Trigger::Restore,
            _ => return None,
        })
    }

    /// 間引かない版。期間と件数・容量の上限だけを受ける（ADR-037 §3）。
    fn is_never_thinned(self) -> bool {
        matches!(self, Trigger::External | Trigger::Restore)
    }
}

/// ディレクトリから読んだ 1 版。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    pub file: PathBuf,
    pub at: u64,
    pub trigger: Trigger,
    pub hash_prefix: String,
    pub size: u64,
}

/// `record` の結果。版を残さなかった理由もここで返す（失敗ではない）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Recorded(PathBuf),
    /// 最新の版と同じ内容。
    Unchanged,
    /// `Save` で、最新の版から `save_interval_ms` たっていない。
    TooSoon,
    /// 1 版の上限を超える。その文書の版は残さない。
    TooLarge,
}

#[derive(Serialize, Deserialize)]
struct PathRecord {
    path: String,
}

/* ------------------------------------------------------------ *
 * パスと一覧
 * ------------------------------------------------------------ */

/// 文書の履歴のディレクトリ。鍵は recovery と同じ（パスの blake3。ADR-037 §2）。
pub fn document_dir(root: &Path, doc: &Path) -> PathBuf {
    let key = blake3::hash(doc.display().to_string().as_bytes()).to_hex();
    root.join(key.as_str())
}

fn version_name(at: u64, trigger: Trigger, hash: &str) -> String {
    format!("{at}-{}-{}.md", trigger.as_str(), &hash[..HASH_PREFIX])
}

fn parse_version(file: &Path) -> Option<(u64, Trigger, String)> {
    let name = file.file_name()?.to_str()?;
    let stem = name.strip_suffix(".md")?;
    let mut parts = stem.splitn(3, '-');
    let at = parts.next()?.parse().ok()?;
    let trigger = Trigger::parse(parts.next()?)?;
    let hash = parts.next()?;
    if hash.len() != HASH_PREFIX || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some((at, trigger, hash.to_string()))
}

/// その文書の版を古い順に返す。名前の読めないファイル（atomic write の一時ファイル等）は外す。
pub fn list_versions(dir: &Path) -> Vec<Version> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut versions: Vec<Version> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let file = e.path();
            let (at, trigger, hash_prefix) = parse_version(&file)?;
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            Some(Version {
                file,
                at,
                trigger,
                hash_prefix,
                size: meta.len(),
            })
        })
        .collect();
    sort_versions(&mut versions);
    versions
}

fn sort_versions(versions: &mut [Version]) {
    versions.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.file.cmp(&b.file)));
}

/// `path.json` に書いた文書のパス。無い・読めないなら None。
pub fn owner_of(dir: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(dir.join(PATH_FILE)).ok()?;
    let record: PathRecord = serde_json::from_str(&text).ok()?;
    Some(PathBuf::from(record.path))
}

fn write_owner(dir: &Path, doc: &Path) -> Result<()> {
    let path = doc.display().to_string();
    if owner_of(dir).is_some_and(|p| p.display().to_string() == path) {
        return Ok(());
    }
    let text = serde_json::to_string(&PathRecord { path }).map_err(|e| NativeError::IoError {
        message: e.to_string(),
    })?;
    atomic::write_atomic(&dir.join(PATH_FILE), text.as_bytes())?;
    Ok(())
}

/* ------------------------------------------------------------ *
 * 記録
 * ------------------------------------------------------------ */

/// 版を 1 つ残す（ADR-037 §1）。
///
/// - 最新の版と同じ内容なら残さない（きっかけを問わない）
/// - `Save` だけは最新の版から `save_interval_ms` たっていなければ残さない
/// - `max_version_bytes` を超える本文は残さない
///
/// 書いたあと、その文書の掃除と全体の容量の上限を当てる。
pub fn record(
    root: &Path,
    doc: &Path,
    bytes: &[u8],
    trigger: Trigger,
    now: u64,
    limits: &Limits,
) -> Result<Outcome> {
    if bytes.len() as u64 > limits.max_version_bytes {
        return Ok(Outcome::TooLarge);
    }
    let dir = document_dir(root, doc);
    let hash = hash_bytes(bytes);
    let versions = list_versions(&dir);
    if let Some(latest) = versions.last() {
        if latest.hash_prefix == hash[..HASH_PREFIX]
            && std::fs::read(&latest.file).is_ok_and(|b| b == bytes)
        {
            return Ok(Outcome::Unchanged);
        }
        // 時計が戻ったときは間隔を問わず残す（版を取りこぼす向きに倒さない）。
        if trigger == Trigger::Save && now >= latest.at && now - latest.at < limits.save_interval_ms
        {
            return Ok(Outcome::TooSoon);
        }
    }

    write_owner(&dir, doc)?;
    let file = dir.join(version_name(now, trigger, &hash));
    atomic::write_atomic(&file, bytes)?;

    prune_document(&dir, now, limits);
    enforce_total_size(root, limits.max_total_bytes);
    Ok(Outcome::Recorded(file))
}

/* ------------------------------------------------------------ *
 * 掃除と上限（ADR-037 §3）
 * ------------------------------------------------------------ */

/// 1 文書の版（古い順）から、消すものの添字を返す。ファイルには触れない。
///
/// 1. 最後の版から `keep_ms` より古い版
/// 2. 今から `thin_after_ms` より古い版は、UTC の 1 日ごとにその日の最後の版だけ残す。
///    `external` と `restore` は間引かない（その日の 1 版の選び方に関わらない。件数の上限には入る）
/// 3. 残りが `max_versions_per_document` を超える分を古いものから
pub fn plan_removals(versions: &[Version], now: u64, limits: &Limits) -> Vec<usize> {
    let Some(latest) = versions.iter().map(|v| v.at).max() else {
        return Vec::new();
    };
    let mut remove = vec![false; versions.len()];

    let oldest_kept = latest.saturating_sub(limits.keep_ms);
    for (i, v) in versions.iter().enumerate() {
        if v.at < oldest_kept {
            remove[i] = true;
        }
    }

    let thin_before = now.saturating_sub(limits.thin_after_ms);
    let mut last_of_day: HashMap<u64, usize> = HashMap::new();
    for (i, v) in versions.iter().enumerate() {
        if remove[i] || v.at >= thin_before || v.trigger.is_never_thinned() {
            continue;
        }
        let day = v.at / DAY;
        let previous = last_of_day.get(&day).copied();
        match previous {
            Some(j) if versions[j].at > v.at => remove[i] = true,
            Some(j) => {
                remove[j] = true;
                last_of_day.insert(day, i);
            }
            None => {
                last_of_day.insert(day, i);
            }
        }
    }

    let kept: Vec<usize> = (0..versions.len()).filter(|&i| !remove[i]).collect();
    if kept.len() > limits.max_versions_per_document {
        let mut by_age = kept;
        by_age.sort_by_key(|&i| (versions[i].at, versions[i].file.clone()));
        let excess = by_age.len() - limits.max_versions_per_document;
        for &i in by_age.iter().take(excess) {
            remove[i] = true;
        }
    }

    (0..versions.len()).filter(|&i| remove[i]).collect()
}

/// その文書の版を掃除する。版が 1 つも残らなければディレクトリごと消す。
pub fn prune_document(dir: &Path, now: u64, limits: &Limits) {
    let versions = list_versions(dir);
    for i in plan_removals(&versions, now, limits) {
        remove_version(&versions[i].file);
    }
    remove_if_no_versions(dir);
}

fn remove_version(file: &Path) {
    if let Err(e) = std::fs::remove_file(file) {
        log::warn!(
            "履歴の版を消せませんでした: {}: {}",
            file.display(),
            e.kind()
        );
    }
}

fn remove_if_no_versions(dir: &Path) {
    if dir.is_dir() && list_versions(dir).is_empty() {
        let _ = std::fs::remove_file(dir.join(PATH_FILE));
        // 一時ファイルなど知らないものが残っていれば消さない（remove_dir は空でないと失敗する）。
        let _ = std::fs::remove_dir(dir);
    }
}

fn document_dirs(root: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect()
}

/// 全文書をまたいで、合計が `max_total_bytes` を超える分を最も古い版から消す。
pub fn enforce_total_size(root: &Path, max_total_bytes: u64) {
    let mut all: Vec<Version> = document_dirs(root)
        .iter()
        .flat_map(|dir| list_versions(dir.as_path()))
        .collect();
    let mut total: u64 = all.iter().map(|v| v.size).sum();
    if total <= max_total_bytes {
        return;
    }
    sort_versions(&mut all);
    let mut touched = Vec::new();
    for v in all {
        if total <= max_total_bytes {
            break;
        }
        remove_version(&v.file);
        total = total.saturating_sub(v.size);
        if let Some(dir) = v.file.parent() {
            touched.push(dir.to_path_buf());
        }
    }
    for dir in touched {
        remove_if_no_versions(&dir);
    }
}

/// 起動後に 1 回、全体を掃除する（ADR-037 §3）。
///
/// 持ち主のいない（外で改名・削除された）履歴は、最後の版が今から `keep_ms` より古ければ消す。
/// `history/` の外（原本・`recovery/`）には触れない。
pub fn prune_all(root: &Path, now: u64, limits: &Limits) {
    for dir in document_dirs(root) {
        prune_document(&dir, now, limits);
        let orphan = match owner_of(&dir) {
            Some(owner) => !owner.exists(),
            None => true,
        };
        let latest = list_versions(&dir).last().map(|v| v.at);
        if orphan && latest.is_some_and(|at| now.saturating_sub(at) > limits.keep_ms) {
            for v in list_versions(&dir) {
                remove_version(&v.file);
            }
        }
        remove_if_no_versions(&dir);
    }
    enforce_total_size(root, limits.max_total_bytes);
}

/* ------------------------------------------------------------ *
 * Rename の付け替え
 * ------------------------------------------------------------ */

/// 履歴を新しいパスの鍵へ付け替える（ADR-037 §2）。
///
/// 失敗したら旧い鍵のまま残す（消さない）。新しい鍵に履歴が既にあれば、版を 1 つずつ移す。
pub fn relocate(root: &Path, from: &Path, to: &Path, now: u64, limits: &Limits) -> Result<()> {
    let source = document_dir(root, from);
    if !source.is_dir() {
        return Ok(());
    }
    let target = document_dir(root, to);
    if source == target {
        return write_owner(&target, to);
    }
    if !target.exists() {
        std::fs::rename(&source, &target).map_err(|e| NativeError::from_io(&e, &target))?;
    } else {
        for v in list_versions(&source) {
            let name = v.file.file_name().unwrap_or_default();
            let dest = target.join(name);
            if dest.exists() {
                // 同じ時刻・きっかけ・内容の版。重複なので旧い方を残しておく理由がない。
                remove_version(&v.file);
                continue;
            }
            std::fs::rename(&v.file, &dest).map_err(|e| NativeError::from_io(&e, &dest))?;
        }
        remove_if_no_versions(&source);
    }
    write_owner(&target, to)?;
    prune_document(&target, now, limits);
    Ok(())
}

/* ------------------------------------------------------------ *
 * プロセスの中の入口
 * ------------------------------------------------------------ */

pub type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;

fn system_clock() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// command から使う履歴。App Data の場所が決まるまで（と単体テストの既定）は何もしない。
///
/// どのメソッドも失敗を呼び出し元へ返さない。原本の保存を履歴の失敗で止めないため（ADR-037 §6）。
pub struct History {
    root: Mutex<Option<PathBuf>>,
    clock: Clock,
    limits: Limits,
    failures: Mutex<HashMap<PathBuf, u64>>,
}

impl Default for History {
    fn default() -> Self {
        Self {
            root: Mutex::new(None),
            clock: Arc::new(system_clock),
            limits: Limits::DEFAULT,
            failures: Mutex::new(HashMap::new()),
        }
    }
}

impl History {
    pub fn new(root: PathBuf, clock: Clock, limits: Limits) -> Self {
        Self {
            root: Mutex::new(Some(root)),
            clock,
            limits,
            failures: Mutex::new(HashMap::new()),
        }
    }

    /// `<App Data>/history` を設定する。起動時に 1 回。
    pub fn set_root(&self, root: PathBuf) {
        if let Ok(mut slot) = self.root.lock() {
            *slot = Some(root);
        }
    }

    pub fn root(&self) -> Option<PathBuf> {
        self.root.lock().ok()?.clone()
    }

    fn now(&self) -> u64 {
        (self.clock)()
    }

    /// 最後に版を残せなかった時刻。一覧の先頭に出す（ADR-037 §6。表示は PR6）。
    pub fn last_failure(&self, doc: &Path) -> Option<u64> {
        self.failures.lock().ok()?.get(doc).copied()
    }

    fn keep(&self, doc: &Path, bytes: &[u8], trigger: Trigger) -> Option<Outcome> {
        let root = self.root()?;
        let now = self.now();
        match record(&root, doc, bytes, trigger, now, &self.limits) {
            Ok(outcome) => Some(outcome),
            Err(e) => {
                // 本文はログに出さない（NFR §11）。パスと種別までに留める。
                log::warn!(
                    "変更履歴の版を残せませんでした（原本の保存は続けます）: {} ({}): {e}",
                    doc.display(),
                    trigger.as_str()
                );
                if let Ok(mut failures) = self.failures.lock() {
                    failures.insert(doc.to_path_buf(), now);
                }
                None
            }
        }
    }

    /// 上書きの直前（ADR-037 §1 の 1）。`current` はディスクの今の内容。
    ///
    /// Quiet が最後に書いた内容と同じなら何もしない。違えば、Quiet がこのセッションで
    /// まだ書いていなければ `open`、書いたことがあれば `external` として残す。
    pub fn before_overwrite(&self, doc: &Path, current: &[u8], self_writes: &SelfWrites) {
        let last = self_writes.last_written(doc);
        let hash = hash_bytes(current);
        if last.as_deref() == Some(hash.as_str()) {
            return;
        }
        let trigger = if last.is_some() {
            Trigger::External
        } else {
            Trigger::Open
        };
        self.keep(doc, current, trigger);
    }

    /// 保存の成功のあと（ADR-037 §1 の 2）。間隔で間引く。
    pub fn after_save(&self, doc: &Path, saved: &[u8]) {
        self.keep(doc, saved, Trigger::Save);
    }

    /// 文書を離れるとき（ADR-037 §1 の 3）。
    ///
    /// 最後に保存した内容を残す。ディスクの内容が Quiet の書いたものでない（外で変更された・
    /// このセッションで保存していない）なら何もしない。その内容は次に上書きするときに残る。
    pub fn on_leave(&self, doc: &Path, self_writes: &SelfWrites) {
        if self.root().is_none() {
            return;
        }
        let Some(last) = self_writes.last_written(doc) else {
            return;
        };
        let Ok(bytes) = std::fs::read(doc) else {
            return;
        };
        if hash_bytes(&bytes) == last {
            self.keep(doc, &bytes, Trigger::Leave);
        }
    }

    /// Rename のあと。失敗は旧い鍵のまま残す（ADR-037 §2）。
    pub fn relocate(&self, from: &Path, to: &Path) {
        let Some(root) = self.root() else {
            return;
        };
        if let Err(e) = relocate(&root, from, to, self.now(), &self.limits) {
            log::warn!(
                "変更履歴を新しいパスへ付け替えられませんでした（旧い履歴は残します）: {} -> {}: {e}",
                from.display(),
                to.display()
            );
        }
    }

    /// 起動後に 1 回、全体を掃除する。UI thread の外から呼ぶ。
    pub fn prune_all(&self) {
        if let Some(root) = self.root() {
            prune_all(&root, self.now(), &self.limits);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    const T0: u64 = 1_800_000_000_000;

    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("quiet-md-history-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn version(at: u64, trigger: Trigger) -> Version {
        Version {
            file: PathBuf::from(format!("{at}-{}-000000000000.md", trigger.as_str())),
            at,
            trigger,
            hash_prefix: "000000000000".into(),
            size: 1,
        }
    }

    fn kept(versions: &[Version], now: u64, limits: &Limits) -> Vec<u64> {
        let removed = plan_removals(versions, now, limits);
        versions
            .iter()
            .enumerate()
            .filter(|(i, _)| !removed.contains(i))
            .map(|(_, v)| v.at)
            .collect()
    }

    struct FakeClock(Arc<AtomicU64>);
    impl FakeClock {
        fn new(at: u64) -> (Self, Clock) {
            let now = Arc::new(AtomicU64::new(at));
            let read = Arc::clone(&now);
            (Self(now), Arc::new(move || read.load(Ordering::SeqCst)))
        }
        fn set(&self, at: u64) {
            self.0.store(at, Ordering::SeqCst);
        }
    }

    /// AC-S-1: 保存のあとは最新の版から 10 分以上たっていれば残す。同じ内容は残さない。
    #[test]
    fn ac_s_1_save_versions_are_spaced_by_ten_minutes_and_never_duplicated() {
        let root = temp_dir("interval");
        let doc = Path::new("C:/notes/a.md");
        let limits = Limits::DEFAULT;

        assert!(matches!(
            record(&root, doc, b"v1", Trigger::Save, T0, &limits).unwrap(),
            Outcome::Recorded(_)
        ));
        assert_eq!(
            record(
                &root,
                doc,
                b"v2",
                Trigger::Save,
                T0 + 10 * MINUTE - 1,
                &limits
            )
            .unwrap(),
            Outcome::TooSoon
        );
        assert!(matches!(
            record(&root, doc, b"v2", Trigger::Save, T0 + 10 * MINUTE, &limits).unwrap(),
            Outcome::Recorded(_)
        ));
        assert_eq!(
            record(&root, doc, b"v2", Trigger::Save, T0 + 60 * MINUTE, &limits).unwrap(),
            Outcome::Unchanged
        );
        // 間隔を問わないきっかけでも、最新の版と同じ内容なら残さない。
        assert_eq!(
            record(&root, doc, b"v2", Trigger::Leave, T0 + 61 * MINUTE, &limits).unwrap(),
            Outcome::Unchanged
        );
        assert!(matches!(
            record(&root, doc, b"v3", Trigger::Leave, T0 + 11 * MINUTE, &limits).unwrap(),
            Outcome::Recorded(_)
        ));

        let versions = list_versions(&document_dir(&root, doc));
        let triggers: Vec<_> = versions.iter().map(|v| (v.at - T0, v.trigger)).collect();
        assert_eq!(
            triggers,
            vec![
                (0, Trigger::Save),
                (10 * MINUTE, Trigger::Save),
                (11 * MINUTE, Trigger::Leave)
            ]
        );
        assert_eq!(owner_of(&document_dir(&root, doc)).unwrap(), doc);
        let _ = std::fs::remove_dir_all(root);
    }

    /// AC-S-5: 版はディスクのバイト列のまま（BOM・CRLF・不正な UTF-8 も）残す。
    #[test]
    fn ac_s_5_versions_keep_the_exact_bytes() {
        let root = temp_dir("bytes");
        let doc = Path::new("C:/notes/bom.md");
        let bytes: &[u8] = b"\xef\xbb\xbf# t\r\nline\r\n\xff";
        let Outcome::Recorded(file) =
            record(&root, doc, bytes, Trigger::Open, T0, &Limits::DEFAULT).unwrap()
        else {
            panic!("not recorded");
        };
        assert_eq!(std::fs::read(file).unwrap(), bytes);
        let _ = std::fs::remove_dir_all(root);
    }

    /// AC-S-6: 1 版の上限を超える本文は残さない。
    #[test]
    fn ac_s_6_oversized_version_is_not_kept() {
        let root = temp_dir("too-large");
        let doc = Path::new("C:/notes/big.md");
        let limits = Limits {
            max_version_bytes: 4,
            ..Limits::DEFAULT
        };
        assert_eq!(
            record(&root, doc, b"12345", Trigger::Open, T0, &limits).unwrap(),
            Outcome::TooLarge
        );
        assert!(!document_dir(&root, doc).exists());
        let _ = std::fs::remove_dir_all(root);
    }

    /// AC-S-6: 最後の版から 30 日より古い版を消す。
    #[test]
    fn ac_s_6_versions_older_than_thirty_days_before_the_latest_are_removed() {
        let latest = T0 + 40 * DAY;
        let versions = vec![
            version(latest - 31 * DAY, Trigger::External),
            version(latest - 29 * DAY, Trigger::External),
            version(latest, Trigger::Save),
        ];
        assert_eq!(
            kept(&versions, latest, &Limits::DEFAULT),
            vec![latest - 29 * DAY, latest]
        );
    }

    /// AC-S-6: 24 時間より古い版は 1 日 1 版（その日の最後）。external / restore は間引かない。
    #[test]
    fn ac_s_6_old_versions_are_thinned_to_one_per_day_except_external_and_restore() {
        let day = (T0 / DAY) * DAY; // UTC の日の始まり
        let now = day + 3 * DAY;
        let versions = vec![
            version(day + MINUTE, Trigger::Open),
            version(day + 2 * MINUTE, Trigger::External),
            version(day + 3 * MINUTE, Trigger::Save),
            version(day + 4 * MINUTE, Trigger::Restore),
            version(day + 5 * MINUTE, Trigger::Save),
            version(day + DAY + MINUTE, Trigger::Leave),
            // 24 時間以内は間引かない。
            version(now - 2 * MINUTE, Trigger::Save),
            version(now - MINUTE, Trigger::Save),
        ];
        assert_eq!(
            kept(&versions, now, &Limits::DEFAULT),
            vec![
                day + 2 * MINUTE,
                day + 4 * MINUTE,
                day + 5 * MINUTE,
                day + DAY + MINUTE,
                now - 2 * MINUTE,
                now - MINUTE,
            ]
        );
    }

    /// AC-S-6: 1 文書 100 版。超えた分は古いものから（external / restore も数に入る）。
    #[test]
    fn ac_s_6_each_document_keeps_at_most_the_newest_hundred() {
        let versions: Vec<Version> = (0..105)
            .map(|i| version(T0 + i * MINUTE, Trigger::External))
            .collect();
        let kept = kept(&versions, T0 + 105 * MINUTE, &Limits::DEFAULT);
        assert_eq!(kept.len(), 100);
        assert_eq!(kept[0], T0 + 5 * MINUTE);
    }

    /// AC-S-6: 全体の容量は、文書をまたいで最も古い版から消す。
    #[test]
    fn ac_s_6_total_size_cap_removes_the_oldest_across_documents() {
        let root = temp_dir("total");
        let a = Path::new("C:/notes/a.md");
        let b = Path::new("C:/notes/b.md");
        let limits = Limits::DEFAULT;
        record(&root, a, b"aaaa", Trigger::Open, T0, &limits).unwrap();
        record(&root, b, b"bbbb", Trigger::Open, T0 + 1, &limits).unwrap();
        record(&root, a, b"AAAA", Trigger::Leave, T0 + 2, &limits).unwrap();

        enforce_total_size(&root, 8);

        let a_versions: Vec<_> = list_versions(&document_dir(&root, a))
            .iter()
            .map(|v| v.at)
            .collect();
        let b_versions: Vec<_> = list_versions(&document_dir(&root, b))
            .iter()
            .map(|v| v.at)
            .collect();
        assert_eq!(a_versions, vec![T0 + 2]);
        assert_eq!(b_versions, vec![T0 + 1]);

        enforce_total_size(&root, 4);
        assert!(!document_dir(&root, b).exists());
        let _ = std::fs::remove_dir_all(root);
    }

    /// AC-S-6: 起動後の掃除は history/ の中だけ。原本と recovery/ に触れない。
    /// 持ち主のいない履歴は 30 日で消え、持ち主のいる履歴は最後の版を残す。
    #[test]
    fn ac_s_6_prune_all_touches_only_history_and_drops_stale_orphans() {
        let app = temp_dir("prune-all");
        let root = app.join(HISTORY_DIR);
        let recovery = app.join("recovery");
        std::fs::create_dir_all(&recovery).unwrap();
        std::fs::write(recovery.join("x.json"), "{}").unwrap();
        let live = app.join("live.md");
        std::fs::write(&live, "live").unwrap();
        let gone = app.join("gone.md");
        let limits = Limits::DEFAULT;
        record(&root, &live, b"old", Trigger::Save, T0, &limits).unwrap();
        record(&root, &gone, b"old", Trigger::Save, T0, &limits).unwrap();
        let tmp = document_dir(&root, &live).join(".1-save-x.md.1.tmp");
        std::fs::write(&tmp, "partial").unwrap();

        prune_all(&root, T0 + 31 * DAY, &limits);

        assert_eq!(list_versions(&document_dir(&root, &live)).len(), 1);
        assert!(!document_dir(&root, &gone).exists());
        assert_eq!(std::fs::read_to_string(&live).unwrap(), "live");
        assert_eq!(
            std::fs::read_to_string(recovery.join("x.json")).unwrap(),
            "{}"
        );
        assert!(tmp.exists());
        let _ = std::fs::remove_dir_all(app);
    }

    /// AC-S-13: Rename で新しいパスの鍵へ付け替える。新しい鍵に履歴があれば版を合わせる。
    #[test]
    fn ac_s_13_relocate_moves_versions_to_the_new_key() {
        let root = temp_dir("relocate");
        let from = Path::new("C:/notes/old.md");
        let to = Path::new("C:/notes/new.md");
        let limits = Limits::DEFAULT;
        record(&root, from, b"one", Trigger::Open, T0, &limits).unwrap();
        record(&root, to, b"older history", Trigger::Leave, T0 - 1, &limits).unwrap();

        relocate(&root, from, to, T0, &limits).unwrap();

        assert!(!document_dir(&root, from).exists());
        let dir = document_dir(&root, to);
        assert_eq!(owner_of(&dir).unwrap(), to);
        assert_eq!(list_versions(&dir).len(), 2);
        let _ = std::fs::remove_dir_all(root);
    }

    /// AC-S-13: 付け替えに失敗しても旧い履歴は消えない。
    #[test]
    fn ac_s_13_failed_relocate_keeps_the_old_history() {
        let root = temp_dir("relocate-fail");
        let from = Path::new("C:/notes/old.md");
        let to = Path::new("C:/notes/new.md");
        record(&root, from, b"one", Trigger::Open, T0, &Limits::DEFAULT).unwrap();
        // 新しい鍵の場所をファイルで塞ぐ。
        std::fs::write(document_dir(&root, to), "blocker").unwrap();

        assert!(relocate(&root, from, to, T0, &Limits::DEFAULT).is_err());

        let old = list_versions(&document_dir(&root, from));
        assert_eq!(old.len(), 1);
        assert_eq!(std::fs::read(&old[0].file).unwrap(), b"one");
        let _ = std::fs::remove_dir_all(root);
    }

    /// AC-S-12: 版を書けなくても panic せず、失敗を記録するだけ。
    #[test]
    fn ac_s_12_history_failure_is_recorded_not_raised() {
        let app = temp_dir("failure");
        let root = app.join(HISTORY_DIR);
        // history/ の場所をファイルで塞ぐ。
        std::fs::write(&root, "blocker").unwrap();
        let (_clock, clock) = FakeClock::new(T0);
        let history = History::new(root, clock, Limits::DEFAULT);
        let doc = Path::new("C:/notes/a.md");

        history.after_save(doc, b"text");

        assert_eq!(history.last_failure(doc), Some(T0));
        let _ = std::fs::remove_dir_all(app);
    }

    /// 上書きの直前: 自分の書いた内容なら残さない。まだ書いていなければ open、書いた後の別の内容なら external。
    #[test]
    fn ac_s_2_before_overwrite_names_open_and_external() {
        let root = temp_dir("before");
        let (clock_handle, clock) = FakeClock::new(T0);
        let history = History::new(root.clone(), clock, Limits::DEFAULT);
        let writes = SelfWrites::default();
        let doc = Path::new("C:/notes/a.md");

        history.before_overwrite(doc, b"opened", &writes);
        writes.record(doc, &hash_bytes(b"mine"));
        clock_handle.set(T0 + 1);
        history.before_overwrite(doc, b"mine", &writes);
        clock_handle.set(T0 + 2);
        history.before_overwrite(doc, b"theirs", &writes);

        let versions = list_versions(&document_dir(&root, doc));
        let got: Vec<_> = versions
            .iter()
            .map(|v| (v.trigger, std::fs::read(&v.file).unwrap()))
            .collect();
        assert_eq!(
            got,
            vec![
                (Trigger::Open, b"opened".to_vec()),
                (Trigger::External, b"theirs".to_vec())
            ]
        );
        let _ = std::fs::remove_dir_all(root);
    }

    /// AC-S-3: 離れるときは、最後に保存した内容がディスクにあるときだけ残す。
    #[test]
    fn ac_s_3_leave_keeps_only_what_quiet_last_saved() {
        let app = temp_dir("leave");
        let root = app.join(HISTORY_DIR);
        let doc = app.join("a.md");
        let (clock_handle, clock) = FakeClock::new(T0);
        let history = History::new(root.clone(), clock, Limits::DEFAULT);
        let writes = SelfWrites::default();

        std::fs::write(&doc, "not saved by quiet").unwrap();
        history.on_leave(&doc, &writes);
        assert!(list_versions(&document_dir(&root, &doc)).is_empty());

        std::fs::write(&doc, "saved").unwrap();
        writes.record(&doc, &hash_bytes(b"saved"));
        history.on_leave(&doc, &writes);
        clock_handle.set(T0 + 1);
        history.on_leave(&doc, &writes);

        std::fs::write(&doc, "changed outside").unwrap();
        clock_handle.set(T0 + 2);
        history.on_leave(&doc, &writes);

        let versions = list_versions(&document_dir(&root, &doc));
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0].trigger, Trigger::Leave);
        assert_eq!(std::fs::read(&versions[0].file).unwrap(), b"saved");
        let _ = std::fs::remove_dir_all(app);
    }

    #[test]
    fn version_names_round_trip_and_reject_foreign_files() {
        let hash = hash_bytes(b"x");
        let name = version_name(T0, Trigger::External, &hash);
        assert_eq!(
            parse_version(Path::new(&name)),
            Some((T0, Trigger::External, hash[..HASH_PREFIX].to_string()))
        );
        assert_eq!(parse_version(Path::new("path.json")), None);
        assert_eq!(parse_version(Path::new(".1-save-abc.md.99.tmp")), None);
        assert_eq!(parse_version(Path::new("1-unknown-000000000000.md")), None);
    }
}
