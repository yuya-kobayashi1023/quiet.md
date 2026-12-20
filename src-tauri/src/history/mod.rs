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
//! - `history/` の下で触る（掃除で消す）のは、鍵の名前（blake3 の 16 進 64 桁）の本物のディレクトリだけ。
//!   利用者が置いたフォルダ・ジャンクション・シンボリックリンクはたどらない
//! - 版を書いたあとの文書ごとの掃除と全体の容量の上限は、保存の command の外（専用の thread）で行う。
//!   保存は待たない。版を書くことだけは上書きより前に済んでいる必要があるので command の中で行う

use crate::errors::{NativeError, Result};
use crate::filesystem::{atomic, hash_bytes};
use crate::watcher::SelfWrites;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Instant;

pub const HISTORY_DIR: &str = "history";
const PATH_FILE: &str = "path.json";
const HASH_PREFIX: usize = 12;
/// 鍵（blake3 の 16 進）の長さ。
const KEY_LEN: usize = 64;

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
    /// 「この版に戻す」「この部分を戻す」の前。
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

/// `History::keep_external` で外部の版を残せなかった理由。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExternalNotKept {
    /// 1 版の上限（10 MB）を超える。再試行しても残せない。
    TooLarge,
    /// 書き込みに失敗した・履歴の置き場所が無い。再試行で残せることがある。
    Failed,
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

/// 履歴の鍵のディレクトリか。名前が blake3 の 16 進 64 桁で、リンク（シンボリックリンク・
/// ジャンクション）でない本物のディレクトリだけを認める。これ以外のものには掃除で触れない。
pub fn is_key_dir(dir: &Path) -> bool {
    let is_key_name = dir.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
        n.len() == KEY_LEN
            && n.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    });
    if !is_key_name {
        return false;
    }
    let Ok(meta) = std::fs::symlink_metadata(dir) else {
        return false;
    };
    meta.is_dir() && !meta.file_type().is_symlink() && !is_reparse_point(&meta)
}

#[cfg(windows)]
fn is_reparse_point(meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse_point(_meta: &std::fs::Metadata) -> bool {
    false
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

/// 版のバイト列。読めない・名前の hash と中身が合わない（壊れた）版は None（ADR-037 §6）。
pub fn read_version(version: &Version) -> Option<Vec<u8>> {
    let bytes = std::fs::read(&version.file).ok()?;
    hash_bytes(&bytes)
        .starts_with(&version.hash_prefix)
        .then_some(bytes)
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
/// - 最新の版と同じ内容（バイト列で比べる）なら残さない。ただし `external` と `restore` は重複でも残す
///   （外部の版・戻す前の内容の控えを、間引かれうるほかの版に頼らないため。ADR-037 §1 の 1・4）
/// - `Save` だけは最新の版から `save_interval_ms` たっていなければ残さない
/// - `max_version_bytes` を超える本文は残さない
///
/// 書いたあと、その文書を `prune_recent` で掃除する（残した版はその掃除で消さない）。全体の容量の上限は
/// ここでは当てない（`enforce_total_size`）。`History` は版を書くところまでを command の中で行い、
/// 掃除と全体の上限は専用の thread で行う（`write_version`）。
///
/// `Recorded` を返すのは、掃除のあとも版のファイルが残っているときだけ。
pub fn record(
    root: &Path,
    doc: &Path,
    bytes: &[u8],
    trigger: Trigger,
    now: u64,
    limits: &Limits,
) -> Result<Outcome> {
    record_with(root, doc, bytes, trigger, now, None, limits)
}

/// `record` に、このプロセスで同じ文書の版を最後に残してからの経過（単調時計のミリ秒）を足したもの。
pub fn record_with(
    root: &Path,
    doc: &Path,
    bytes: &[u8],
    trigger: Trigger,
    now: u64,
    since_last: Option<u64>,
    limits: &Limits,
) -> Result<Outcome> {
    let outcome = write_version(root, doc, bytes, trigger, now, since_last, limits)?;
    if let Outcome::Recorded(file) = &outcome {
        prune_recent(&document_dir(root, doc), now, limits, &[file.as_path()]);
        if !file.is_file() {
            return Err(NativeError::IoError {
                message: format!("残した版が掃除で消えました: {}", file.display()),
            });
        }
    }
    Ok(outcome)
}

/// 版を書くところまで（掃除はしない）。上書きの前に版が残っている必要があるので、command の中で行う。
///
/// 時計が最新の版より前に戻っているとき、版の時刻は最新の版の直後（+1 ms）にする。文書の中の順序を保ち、
/// 新しい版が「最後の版から 30 日」「1 日 1 版」「件数」の上限で消されないようにするため。
/// そのとき `Save` の間隔は壁時計では測れないので `since_last` で測る（無ければ残す）。
pub fn write_version(
    root: &Path,
    doc: &Path,
    bytes: &[u8],
    trigger: Trigger,
    now: u64,
    since_last: Option<u64>,
    limits: &Limits,
) -> Result<Outcome> {
    if bytes.len() as u64 > limits.max_version_bytes {
        return Ok(Outcome::TooLarge);
    }
    let dir = document_dir(root, doc);
    if dir.exists() && !is_key_dir(&dir) {
        // 鍵の場所にリンクなどが置かれている。たどって書かない。
        return Err(NativeError::IoError {
            message: format!("履歴のディレクトリではありません: {}", dir.display()),
        });
    }
    let hash = hash_bytes(bytes);
    let versions = list_versions(&dir);
    let mut at = now;
    if let Some(latest) = versions.last() {
        if !trigger.is_never_thinned()
            && latest.hash_prefix == hash[..HASH_PREFIX]
            && std::fs::read(&latest.file).is_ok_and(|b| b == bytes)
        {
            return Ok(Outcome::Unchanged);
        }
        let elapsed = if now >= latest.at {
            Some(now - latest.at)
        } else {
            since_last
        };
        if trigger == Trigger::Save && elapsed.is_some_and(|e| e < limits.save_interval_ms) {
            return Ok(Outcome::TooSoon);
        }
        if now <= latest.at {
            at = latest.at + 1;
        }
    }

    write_owner(&dir, doc)?;
    let file = dir.join(version_name(at, trigger, &hash));
    atomic::write_atomic(&file, bytes)?;
    Ok(Outcome::Recorded(file))
}

/* ------------------------------------------------------------ *
 * 掃除と上限（ADR-037 §3）
 * ------------------------------------------------------------ */

/// 1 文書の版（古い順）から、消すものの添字を返す。ファイルには触れない。
///
/// 1. 最後の版から `keep_ms` より古い版（`by_period` のときだけ）。最後の版が `now` より先なら `now` から測る
/// 2. 今から `thin_after_ms` より古い版は、UTC の 1 日ごとにその日の最後の版だけ残す。
///    `external` と `restore` は間引かない（その日の 1 版の選び方に関わらない。件数の上限には入る）
/// 3. 残りが `max_versions_per_document` を超える分を古いものから
pub fn plan_removals(versions: &[Version], now: u64, limits: &Limits) -> Vec<usize> {
    plan_removals_protecting(versions, now, limits, &[], true)
}

/// `plan_removals` で、添字 `protect` の版（今残したばかりの版）だけはどの規則でも消さない。
/// 件数の上限は、その版を数に入れたうえでほかの古い版から消す。
///
/// 「最後の版から 30 日」（`by_period`）は起動後の全体の掃除でだけ当てる。版を書いたあとに当てると、
/// 時計が 30 日より先へ進んだまま保存した 1 回で、その版が最後の版になり、過去の版がすべて消える。
/// 起動時の掃除では、先の時刻の版を基準にしない（`now` で頭を抑える）。
pub fn plan_removals_protecting(
    versions: &[Version],
    now: u64,
    limits: &Limits,
    protect: &[usize],
    by_period: bool,
) -> Vec<usize> {
    let Some(latest) = versions.iter().map(|v| v.at).max() else {
        return Vec::new();
    };
    let protected = |i: usize| protect.contains(&i);
    let mut remove = vec![false; versions.len()];

    if by_period {
        let oldest_kept = latest.min(now).saturating_sub(limits.keep_ms);
        for (i, v) in versions.iter().enumerate() {
            if v.at < oldest_kept && !protected(i) {
                remove[i] = true;
            }
        }
    }

    let thin_before = now.saturating_sub(limits.thin_after_ms);
    let mut last_of_day: HashMap<u64, usize> = HashMap::new();
    for (i, v) in versions.iter().enumerate() {
        if remove[i] || v.at >= thin_before || v.trigger.is_never_thinned() || protected(i) {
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
        let excess = kept.len() - limits.max_versions_per_document;
        let mut by_age: Vec<usize> = kept.into_iter().filter(|&i| !protected(i)).collect();
        by_age.sort_by_key(|&i| (versions[i].at, versions[i].file.clone()));
        for &i in by_age.iter().take(excess) {
            remove[i] = true;
        }
    }

    (0..versions.len()).filter(|&i| remove[i]).collect()
}

/// その文書の版を、すべての規則（「最後の版から 30 日」を含む）で掃除する。起動後の全体の掃除で使う。
/// 版が 1 つも残らなければディレクトリごと消す。
pub fn prune_document(dir: &Path, now: u64, limits: &Limits) {
    prune_document_with(dir, now, limits, &[], true);
}

/// 版を書いたあと・付け替えたあとの掃除。間引きと件数の上限だけを当て、`protect` の版は消さない。
pub fn prune_recent(dir: &Path, now: u64, limits: &Limits, protect: &[&Path]) {
    prune_document_with(dir, now, limits, protect, false);
}

fn prune_document_with(dir: &Path, now: u64, limits: &Limits, protect: &[&Path], by_period: bool) {
    if !is_key_dir(dir) {
        return;
    }
    let versions = list_versions(dir);
    let protect: Vec<usize> = (0..versions.len())
        .filter(|&i| protect.contains(&versions[i].file.as_path()))
        .collect();
    for i in plan_removals_protecting(&versions, now, limits, &protect, by_period) {
        remove_version(&versions[i].file);
    }
    remove_if_no_versions(dir);
}

/// 版を 1 つ消す。消せたら true。
fn remove_version(file: &Path) -> bool {
    match std::fs::remove_file(file) {
        Ok(()) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
        Err(e) => {
            log::warn!(
                "履歴の版を消せませんでした: {}: {}",
                file.display(),
                e.kind()
            );
            false
        }
    }
}

/// 版が 1 つも無い鍵のディレクトリを消す。
///
/// 鍵のディレクトリでなければ何もしない。`path.json` 以外のもの（一時ファイルなど）が
/// 残っていれば `path.json` も消さない（持ち主の分からない履歴を作らない）。
fn remove_if_no_versions(dir: &Path) {
    if !is_key_dir(dir) {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let only_owner = entries
        .filter_map(|e| e.ok())
        .all(|e| e.file_name() == PATH_FILE);
    if !only_owner {
        return;
    }
    let _ = std::fs::remove_file(dir.join(PATH_FILE));
    let _ = std::fs::remove_dir(dir);
}

/// `history/` の下の鍵のディレクトリ（`is_key_dir`）だけを返す。
fn document_dirs(root: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| is_key_dir(p))
        .collect()
}

/// 全文書をまたいで、合計が `max_total_bytes` を超える分を最も古い版から消す。
///
/// 消せなかった版（ほかのプロセスが開いている等）は数から引かず、次に古い版へ進む。
/// `protect` の版（今残したばかりの版）と、それより新しい版は消さない（`protect` の版に着いたら止める）。
/// 新しい版は、その版を残した依頼がこのあと上限を当てる。古い依頼が後から届いた版を消さないため。
/// 版の無くなった鍵のディレクトリは残し、
/// その文書の次の掃除か起動後の掃除で消す（記録と同時に走っても持ち主の記録を消さないため）。
pub fn enforce_total_size(root: &Path, max_total_bytes: u64, protect: &HashSet<PathBuf>) {
    let mut all: Vec<Version> = document_dirs(root)
        .iter()
        .flat_map(|dir| list_versions(dir.as_path()))
        .collect();
    let mut total: u64 = all.iter().map(|v| v.size).sum();
    if total <= max_total_bytes {
        return;
    }
    sort_versions(&mut all);
    for v in all {
        if total <= max_total_bytes {
            break;
        }
        if protect.contains(&v.file) {
            break;
        }
        if remove_version(&v.file) {
            total = total.saturating_sub(v.size);
        }
    }
}

/// 起動後に 1 回、全体を掃除する（ADR-037 §3）。
///
/// 持ち主のいない（外で改名・削除された）履歴は、最後の版が今から `keep_ms` より古ければ消す。
/// `history/` の外（原本・`recovery/`）と、`history/` の下の鍵でないもの（利用者のフォルダ・
/// ジャンクション）には触れない。`lock` は 1 つの鍵のディレクトリを掃除する間だけ持つ。
pub fn prune_all(root: &Path, now: u64, limits: &Limits, lock: &Mutex<()>) {
    for dir in document_dirs(root) {
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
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
    enforce_total_size(root, limits.max_total_bytes, &HashSet::new());
}

/* ------------------------------------------------------------ *
 * Rename の付け替え
 * ------------------------------------------------------------ */

/// 履歴を新しいパスの鍵へ付け替える（ADR-037 §2）。
///
/// 失敗したら（`path.json` の書き直しの失敗を含む）、移したものを旧い鍵へ戻して旧い鍵のまま残す（消さない）。
/// 新しい鍵に履歴が既にあれば、版を 1 つずつ移す。
pub fn relocate(root: &Path, from: &Path, to: &Path, now: u64, limits: &Limits) -> Result<()> {
    let source = document_dir(root, from);
    if !is_key_dir(&source) {
        return Ok(());
    }
    let target = document_dir(root, to);
    if source == target {
        return write_owner(&target, to);
    }
    if !target.exists() {
        std::fs::rename(&source, &target).map_err(|e| NativeError::from_io(&e, &target))?;
        if let Err(e) = write_owner(&target, to) {
            // path.json が旧いパスのままだと、持ち主のいない履歴として消されうる。旧い鍵へ戻す。
            if let Err(back) = std::fs::rename(&target, &source) {
                log::warn!(
                    "変更履歴を旧い鍵へ戻せませんでした: {} -> {}: {}",
                    target.display(),
                    source.display(),
                    back.kind()
                );
            }
            return Err(e);
        }
    } else {
        if !is_key_dir(&target) {
            return Err(NativeError::IoError {
                message: format!("履歴のディレクトリではありません: {}", target.display()),
            });
        }
        let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
        let mut duplicates = Vec::new();
        let result = (|| -> Result<()> {
            for v in list_versions(&source) {
                let name = v.file.file_name().unwrap_or_default();
                let dest = target.join(name);
                if dest.exists() {
                    // 同じ時刻・きっかけ・内容の版。付け替えが済んでから旧い方を消す。
                    duplicates.push(v.file.clone());
                    continue;
                }
                std::fs::rename(&v.file, &dest).map_err(|e| NativeError::from_io(&e, &dest))?;
                moved.push((v.file.clone(), dest));
            }
            write_owner(&target, to)
        })();
        if let Err(e) = result {
            for (original, dest) in moved.iter().rev() {
                if let Err(back) = std::fs::rename(dest, original) {
                    log::warn!(
                        "変更履歴の版を旧い鍵へ戻せませんでした: {}: {}",
                        dest.display(),
                        back.kind()
                    );
                }
            }
            return Err(e);
        }
        for file in duplicates {
            remove_version(&file);
        }
        remove_if_no_versions(&source);
    }
    prune_recent(&target, now, limits, &[]);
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

/// 掃除の thread への依頼。
enum Job {
    /// 版を残した文書を掃除し（`prune_recent`）、全体の容量の上限を当てる。残した版 `file` は消さない。
    Prune {
        root: PathBuf,
        file: PathBuf,
        now: u64,
    },
    /// それまでの依頼が済んだら知らせる（テスト用）。
    Barrier(mpsc::Sender<()>),
}

/// command から使う履歴。App Data の場所が決まるまで（と単体テストの既定）は何もしない。
///
/// どのメソッドも失敗を呼び出し元へ返さない。原本の保存を履歴の失敗で止めないため（ADR-037 §6）。
pub struct History {
    root: Mutex<Option<PathBuf>>,
    clock: Clock,
    limits: Limits,
    failures: Mutex<HashMap<PathBuf, u64>>,
    /// 鍵のディレクトリへの書き込みと、そのディレクトリを消しうる掃除を順に行う。
    io: Arc<Mutex<()>>,
    /// このプロセスで文書の版を最後に残した時点（単調時計）。時計が戻ったときの間隔に使う。
    recorded: Mutex<HashMap<PathBuf, Instant>>,
    /// 文書ごとの掃除と全体の容量の上限を当てる thread。最初の版を残したときに作る。
    maintenance: Mutex<Option<mpsc::Sender<Job>>>,
}

impl Default for History {
    fn default() -> Self {
        Self::with(None, Arc::new(system_clock), Limits::DEFAULT)
    }
}

impl History {
    pub fn new(root: PathBuf, clock: Clock, limits: Limits) -> Self {
        Self::with(Some(root), clock, limits)
    }

    fn with(root: Option<PathBuf>, clock: Clock, limits: Limits) -> Self {
        Self {
            root: Mutex::new(root),
            clock,
            limits,
            failures: Mutex::new(HashMap::new()),
            io: Arc::new(Mutex::new(())),
            recorded: Mutex::new(HashMap::new()),
            maintenance: Mutex::new(None),
        }
    }

    /// 版を残した文書の掃除と全体の容量の上限を、保存の command の外で行う（ADR-037 §3「UI thread の外」）。
    /// 続けて届いた依頼はまとめて 1 回にする。
    fn schedule_prune(&self, root: PathBuf, file: PathBuf, now: u64) {
        let Ok(mut slot) = self.maintenance.lock() else {
            return;
        };
        let mut job = Job::Prune { root, file, now };
        if let Some(tx) = slot.as_ref() {
            match tx.send(job) {
                Ok(()) => return,
                // thread が止まっていたら作り直す。
                Err(mpsc::SendError(returned)) => job = returned,
            }
        }
        let (tx, rx) = mpsc::channel::<Job>();
        let limits = self.limits;
        let io = Arc::clone(&self.io);
        let spawned = std::thread::Builder::new()
            .name("quiet-history".into())
            .spawn(move || maintenance_loop(rx, limits, io));
        if spawned.is_ok() && tx.send(job).is_ok() {
            *slot = Some(tx);
        }
    }

    /// それまでに頼んだ掃除と容量の上限が済むまで待つ（テスト用）。
    pub fn wait_for_maintenance(&self) {
        let tx = self.maintenance.lock().ok().and_then(|s| s.clone());
        if let Some(tx) = tx {
            let (done_tx, done_rx) = mpsc::channel();
            if tx.send(Job::Barrier(done_tx)).is_ok() {
                let _ = done_rx.recv();
            }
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

    /// 最後に版を残せなかった時刻。一覧の先頭に出す（ADR-037 §6）。
    pub fn last_failure(&self, doc: &Path) -> Option<u64> {
        self.failures.lock().ok()?.get(doc).copied()
    }

    fn keep(&self, doc: &Path, bytes: &[u8], trigger: Trigger) -> Option<Outcome> {
        let root = self.root()?;
        let now = self.now();
        let since_last = self
            .recorded
            .lock()
            .ok()
            .and_then(|r| r.get(doc).map(|t| t.elapsed().as_millis() as u64));
        let result = {
            let _guard = self.io.lock().unwrap_or_else(|e| e.into_inner());
            write_version(&root, doc, bytes, trigger, now, since_last, &self.limits)
        };
        match result {
            Ok(outcome) => {
                if let Outcome::Recorded(file) = &outcome {
                    if let Ok(mut recorded) = self.recorded.lock() {
                        recorded.insert(doc.to_path_buf(), Instant::now());
                    }
                    self.schedule_prune(root, file.clone(), now);
                }
                Some(outcome)
            }
            Err(e) => {
                // 本文はログに出さない（NFR §11）。パスと種別までに留める。
                log::warn!(
                    "変更履歴の版を残せませんでした: {} ({}): {e}",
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

    /// 競合を解いて上書きする直前（ADR-038 §3・AC-T-6）。`current` は照合済みの外部の版 B。
    ///
    /// ふだんの `before_overwrite` と違い、記録は必須で、Quiet が前に書いた内容と同じでも
    /// `external` として残す（AC-S-6。重複でも間引かない）。残せなければ理由を返し、呼び出し元は上書きしない。
    pub fn keep_external(
        &self,
        doc: &Path,
        current: &[u8],
    ) -> std::result::Result<(), ExternalNotKept> {
        // 上限は置き場所より先に見る。置き場所が無くても、大きすぎる版は再試行しても残せないことを返す。
        if current.len() as u64 > self.limits.max_version_bytes {
            return Err(ExternalNotKept::TooLarge);
        }
        match self.keep(doc, current, Trigger::External) {
            Some(Outcome::Recorded(_)) | Some(Outcome::Unchanged) => Ok(()),
            Some(Outcome::TooLarge) => Err(ExternalNotKept::TooLarge),
            // `external` は間隔で間引かないので TooSoon は来ないが、来ても残していないので失敗にする。
            Some(Outcome::TooSoon) | None => Err(ExternalNotKept::Failed),
        }
    }

    /// 「戻す」の直前（ADR-037 §1 の 4）。`current` はディスクの今の内容。
    ///
    /// 最新の版と同じ内容でも `restore` として残す（AC-S-6）。残せたときだけ true。呼び出し元は false なら戻さない。
    pub fn keep_restore(&self, doc: &Path, current: &[u8]) -> bool {
        matches!(
            self.keep(doc, current, Trigger::Restore),
            Some(Outcome::Recorded(_))
        )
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
        let result = {
            let _guard = self.io.lock().unwrap_or_else(|e| e.into_inner());
            relocate(&root, from, to, self.now(), &self.limits)
        };
        if let Err(e) = result {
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
            prune_all(&root, self.now(), &self.limits, &self.io);
        }
    }
}

fn maintenance_loop(rx: mpsc::Receiver<Job>, limits: Limits, io: Arc<Mutex<()>>) {
    while let Ok(first) = rx.recv() {
        // 続けて届いた依頼は 1 回にまとめる。文書ごとの掃除では、まとめた依頼で残した版をどれも消さない。
        // 全体の上限で守るのは最後に残した版だけ（まとめて守ると上限を超えたままになりうる）。
        let mut latest: Option<(PathBuf, PathBuf)> = None;
        let mut by_dir: HashMap<PathBuf, (u64, Vec<PathBuf>)> = HashMap::new();
        let mut barriers = Vec::new();
        let mut job = Some(first);
        while let Some(j) = job.take() {
            match j {
                Job::Prune { root: r, file, now } => {
                    if let Some(dir) = file.parent() {
                        let entry = by_dir.entry(dir.to_path_buf()).or_insert((now, Vec::new()));
                        entry.0 = entry.0.max(now);
                        entry.1.push(file.clone());
                    }
                    latest = Some((r, file));
                }
                Job::Barrier(done) => barriers.push(done),
            }
            job = rx.try_recv().ok();
        }
        for (dir, (now, files)) in by_dir {
            let _guard = io.lock().unwrap_or_else(|e| e.into_inner());
            let keep: Vec<&Path> = files.iter().map(PathBuf::as_path).collect();
            prune_recent(&dir, now, &limits, &keep);
        }
        if let Some((root, file)) = latest {
            enforce_total_size(&root, limits.max_total_bytes, &HashSet::from([file]));
        }
        for done in barriers {
            let _ = done.send(());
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

    /// AC-S-6: external と restore は最新の版と同じ内容（重複）でも残し、間引かない。open は重複なら残さない。
    /// 再現: 外のツールが原本を最新の save 版と同じ内容に戻す →「自分の変更を残す」→ その日のうちに保存を続ける
    /// → 24 時間後の間引きのあとも、外部の版が external として残っている。
    #[test]
    fn ac_s_6_external_and_restore_are_kept_even_when_duplicate() {
        let root = temp_dir("duplicate-external");
        let doc = Path::new("C:/notes/a.md");
        let limits = Limits::DEFAULT;
        let day = (T0 / DAY) * DAY;
        record(&root, doc, b"A", Trigger::Save, day + MINUTE, &limits).unwrap();
        assert_eq!(
            record(&root, doc, b"A", Trigger::Open, day + 2 * MINUTE, &limits).unwrap(),
            Outcome::Unchanged
        );
        let Outcome::Recorded(external) = record(
            &root,
            doc,
            b"A",
            Trigger::External,
            day + 3 * MINUTE,
            &limits,
        )
        .unwrap() else {
            panic!("duplicate external was not kept");
        };
        record(&root, doc, b"B", Trigger::Save, day + 20 * MINUTE, &limits).unwrap();
        let Outcome::Recorded(restore) = record(
            &root,
            doc,
            b"B",
            Trigger::Restore,
            day + 21 * MINUTE,
            &limits,
        )
        .unwrap() else {
            panic!("duplicate restore was not kept");
        };
        record(&root, doc, b"C", Trigger::Save, day + 40 * MINUTE, &limits).unwrap();

        // 24 時間より後の掃除（その日は 1 版に間引かれる）。
        prune_document(&document_dir(&root, doc), day + 2 * DAY, &limits);

        let kept: Vec<_> = list_versions(&document_dir(&root, doc))
            .into_iter()
            .map(|v| v.file)
            .collect();
        assert!(kept.contains(&external));
        assert!(kept.contains(&restore));
        assert_eq!(std::fs::read(&external).unwrap(), b"A");
        assert_eq!(kept.len(), 3);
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

        enforce_total_size(&root, 8, &HashSet::new());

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

        enforce_total_size(&root, 4, &HashSet::new());
        // 版の無くなった鍵のディレクトリは、その文書の次の掃除か起動後の掃除で消す。
        assert!(list_versions(&document_dir(&root, b)).is_empty());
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

        prune_all(&root, T0 + 31 * DAY, &limits, &Mutex::new(()));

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

    /// 時計が 32 日戻っても、残した external / restore の版は掃除で消えず、`Recorded` が本当になる。
    /// 版の時刻は最新の版の直後にし、文書の中の順序を保つ。
    #[test]
    fn clock_moved_back_does_not_drop_new_external_or_restore_versions() {
        let root = temp_dir("clock-back");
        let doc = Path::new("C:/notes/a.md");
        let limits = Limits::DEFAULT;
        record(&root, doc, b"before", Trigger::Save, T0, &limits).unwrap();

        let back = T0 - 32 * DAY;
        for (bytes, trigger) in [
            (&b"theirs"[..], Trigger::External),
            (&b"current"[..], Trigger::Restore),
        ] {
            let Outcome::Recorded(file) =
                record(&root, doc, bytes, trigger, back, &limits).unwrap()
            else {
                panic!("not recorded");
            };
            assert_eq!(std::fs::read(&file).unwrap(), bytes);
        }

        let versions = list_versions(&document_dir(&root, doc));
        let got: Vec<_> = versions.iter().map(|v| (v.at - T0, v.trigger)).collect();
        assert_eq!(
            got,
            vec![
                (0, Trigger::Save),
                (1, Trigger::External),
                (2, Trigger::Restore)
            ]
        );
        let _ = std::fs::remove_dir_all(root);
    }

    /// 時計が 31 日以上先へ進んだまま保存しても、過去の版は消えない（「最後の版から 30 日」は版を書いた
    /// あとには当てない）。時計を戻したあとの起動時の掃除でも、先の時刻の版を基準にして消さない。
    #[test]
    fn clock_moved_forward_does_not_drop_past_versions() {
        let root = temp_dir("clock-forward");
        // 先へ進んだ時計では、それまでの版は 24 時間より古く見えて 1 日 1 版に間引かれる。
        // ここで確かめるのは 30 日の規則なので、版を別々の日に置く。
        let (clock_handle, clock) = FakeClock::new(T0 - 2 * DAY);
        let history = History::new(root.clone(), clock, Limits::DEFAULT);
        let writes = SelfWrites::default();
        let doc = Path::new("C:/notes/a.md");

        history.before_overwrite(doc, b"opened", &writes);
        clock_handle.set(T0 - DAY);
        history.after_save(doc, b"v1");
        writes.record(doc, &hash_bytes(b"v1"));
        clock_handle.set(T0);
        history.before_overwrite(doc, b"theirs", &writes);

        let ahead = T0 + 40 * DAY;
        for (i, bytes) in [&b"v2"[..], &b"v3"[..]].into_iter().enumerate() {
            clock_handle.set(ahead + i as u64 * 10 * MINUTE);
            history.after_save(doc, bytes);
        }
        history.wait_for_maintenance();
        let dir = document_dir(&root, doc);
        let contents = |dir: &Path| -> Vec<Vec<u8>> {
            list_versions(dir)
                .iter()
                .map(|v| std::fs::read(&v.file).unwrap())
                .collect()
        };
        let all = vec![
            b"opened".to_vec(),
            b"v1".to_vec(),
            b"theirs".to_vec(),
            b"v2".to_vec(),
            b"v3".to_vec(),
        ];
        assert_eq!(contents(&dir), all);

        // 時計を戻して起動したときの掃除。原本が無いと持ち主のいない履歴になるので、原本を置く。
        let workspace = temp_dir("clock-forward-doc");
        let owned = workspace.join("a.md");
        std::fs::write(&owned, b"v3").unwrap();
        history.relocate(doc, &owned);
        clock_handle.set(T0 + 2 * MINUTE);
        history.prune_all();
        assert_eq!(contents(&document_dir(&root, &owned)), all);
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(workspace);
    }

    /// 起動時の「最後の版から 30 日」は、最後の版が今より先なら今から測る。
    #[test]
    fn period_is_measured_from_now_when_the_latest_version_is_in_the_future() {
        let now = T0 + 40 * DAY;
        let versions = vec![
            version(now - 31 * DAY, Trigger::External),
            version(now - 29 * DAY, Trigger::External),
            version(now + 60 * DAY, Trigger::Save),
        ];
        assert_eq!(
            kept(&versions, now, &Limits::DEFAULT),
            vec![now - 29 * DAY, now + 60 * DAY]
        );
    }

    /// 時計が戻っている間の `Save` の間隔は、このプロセスの単調時計で測る（autosave ごとに版を作らない）。
    #[test]
    fn clock_moved_back_spaces_save_versions_by_monotonic_time() {
        let root = temp_dir("clock-back-save");
        let doc = Path::new("C:/notes/a.md");
        let limits = Limits::DEFAULT;
        record(&root, doc, b"v1", Trigger::Save, T0, &limits).unwrap();
        let back = T0 - DAY;
        assert_eq!(
            record_with(
                &root,
                doc,
                b"v2",
                Trigger::Save,
                back,
                Some(MINUTE),
                &limits
            )
            .unwrap(),
            Outcome::TooSoon
        );
        assert!(matches!(
            record_with(
                &root,
                doc,
                b"v2",
                Trigger::Save,
                back,
                Some(10 * MINUTE),
                &limits
            )
            .unwrap(),
            Outcome::Recorded(_)
        ));
        // このプロセスでまだ残していなければ測れないので残す（取りこぼさない向き）。
        assert!(matches!(
            record_with(&root, doc, b"v3", Trigger::Save, back, None, &limits).unwrap(),
            Outcome::Recorded(_)
        ));
        let _ = std::fs::remove_dir_all(root);
    }

    /// 件数の上限でも、今残したばかりの版は（時刻が最も古くても）消さず、ほかの古い版から消す。
    #[test]
    fn count_cap_never_removes_the_version_just_recorded() {
        let limits = Limits {
            max_versions_per_document: 2,
            ..Limits::DEFAULT
        };
        let versions = vec![
            version(T0, Trigger::Save),
            version(T0 + 1, Trigger::Save),
            version(T0 + 2, Trigger::Save),
        ];
        let removed = plan_removals_protecting(&versions, T0 + 2, &limits, &[0], true);
        assert_eq!(removed, vec![1]);
    }

    /// 全体の上限: 最も古い版を消せなくても（ほかのプロセスが開いている）、次に古い版を消して上限まで下げる。
    #[cfg(windows)]
    #[test]
    fn total_size_cap_skips_a_locked_version_and_keeps_going() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = temp_dir("total-locked");
        let limits = Limits::DEFAULT;
        let docs = ["C:/notes/a.md", "C:/notes/b.md", "C:/notes/c.md"];
        let mut files = Vec::new();
        for (i, doc) in docs.iter().enumerate() {
            let Outcome::Recorded(file) = record(
                &root,
                Path::new(doc),
                b"abc",
                Trigger::Open,
                T0 + i as u64,
                &limits,
            )
            .unwrap() else {
                panic!("not recorded");
            };
            files.push(file);
        }
        // 共有なしで開き、消せないようにする。
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&files[0])
            .unwrap();

        enforce_total_size(&root, 3, &HashSet::new());

        let remaining: u64 = docs
            .iter()
            .flat_map(|d| list_versions(&document_dir(&root, Path::new(d))))
            .map(|v| v.size)
            .sum();
        assert_eq!(remaining, 3);
        assert!(files[0].exists());
        drop(lock);
        let _ = std::fs::remove_dir_all(root);
    }

    /// 掃除は鍵でないフォルダ（利用者が置いたもの）の path.json を消さない。
    /// 鍵のディレクトリでも、知らないファイルが残っていれば path.json を消さない。
    #[test]
    fn pruning_touches_only_key_directories() {
        let root = temp_dir("non-key");
        let foreign = root.join("notes");
        std::fs::create_dir_all(&foreign).unwrap();
        std::fs::write(foreign.join(PATH_FILE), r#"{"path":"C:/x.md"}"#).unwrap();
        let doc = Path::new("C:/notes/a.md");
        let key = document_dir(&root, doc);
        write_owner(&key, doc).unwrap();
        std::fs::write(key.join("unknown.bin"), "keep").unwrap();
        let empty_key = document_dir(&root, Path::new("C:/notes/empty.md"));
        write_owner(&empty_key, Path::new("C:/notes/empty.md")).unwrap();

        prune_all(&root, T0, &Limits::DEFAULT, &Mutex::new(()));
        enforce_total_size(&root, 0, &HashSet::new());

        assert!(foreign.join(PATH_FILE).exists());
        assert_eq!(owner_of(&key).unwrap(), doc);
        assert!(key.join("unknown.bin").exists());
        // 鍵のディレクトリで path.json しか無ければ消す（従来どおり）。
        assert!(!empty_key.exists());
        let _ = std::fs::remove_dir_all(root);
    }

    /// 鍵の名前のジャンクションはたどらない。行き先の path.json と版のファイルに触れない。
    #[cfg(windows)]
    #[test]
    fn pruning_does_not_follow_a_junction_with_a_key_name() {
        let app = temp_dir("junction");
        let root = app.join(HISTORY_DIR);
        std::fs::create_dir_all(&root).unwrap();
        let outside = app.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join(PATH_FILE), r#"{"path":"C:/gone.md"}"#).unwrap();
        let version_file = outside.join(version_name(T0, Trigger::Save, &hash_bytes(b"x")));
        std::fs::write(&version_file, "x").unwrap();
        let link = document_dir(&root, Path::new("C:/gone.md"));
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&outside)
            .output()
            .unwrap();
        assert!(status.status.success(), "mklink /J failed: {status:?}");
        assert!(!is_key_dir(&link));

        prune_all(&root, T0 + 365 * DAY, &Limits::DEFAULT, &Mutex::new(()));
        enforce_total_size(&root, 0, &HashSet::new());
        assert!(record(
            &root,
            Path::new("C:/gone.md"),
            b"y",
            Trigger::Save,
            T0,
            &Limits::DEFAULT
        )
        .is_err());

        assert!(outside.join(PATH_FILE).exists());
        assert_eq!(std::fs::read(&version_file).unwrap(), b"x");
        assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 2);
        let _ = std::fs::remove_dir(&link);
        let _ = std::fs::remove_dir_all(app);
    }

    /// 付け替え: ディレクトリごと移したあと path.json を書けなければ、旧い鍵へ戻す。
    #[test]
    fn relocate_rolls_back_when_the_owner_cannot_be_rewritten() {
        let root = temp_dir("relocate-owner-fail");
        let from = Path::new("C:/notes/old.md");
        let to = Path::new("C:/notes/new.md");
        let source = document_dir(&root, from);
        let version_file = source.join(version_name(T0, Trigger::Open, &hash_bytes(b"one")));
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(&version_file, "one").unwrap();
        // path.json の場所を空でないディレクトリで塞ぎ、書き直しを失敗させる。
        std::fs::create_dir_all(source.join(PATH_FILE).join("blocker")).unwrap();

        assert!(relocate(&root, from, to, T0, &Limits::DEFAULT).is_err());

        assert!(!document_dir(&root, to).exists());
        assert_eq!(std::fs::read(&version_file).unwrap(), b"one");
        let _ = std::fs::remove_dir_all(root);
    }

    /// 付け替え: 新しい鍵へ版を合わせたあと path.json を書けなければ、移した版を旧い鍵へ戻す。
    #[test]
    fn relocate_merge_rolls_back_when_the_owner_cannot_be_rewritten() {
        let root = temp_dir("relocate-merge-fail");
        let from = Path::new("C:/notes/old.md");
        let to = Path::new("C:/notes/new.md");
        record(&root, from, b"one", Trigger::Open, T0, &Limits::DEFAULT).unwrap();
        let target = document_dir(&root, to);
        std::fs::create_dir_all(target.join(PATH_FILE).join("blocker")).unwrap();

        assert!(relocate(&root, from, to, T0, &Limits::DEFAULT).is_err());

        let old = list_versions(&document_dir(&root, from));
        assert_eq!(old.len(), 1);
        assert_eq!(std::fs::read(&old[0].file).unwrap(), b"one");
        assert_eq!(owner_of(&document_dir(&root, from)).unwrap(), from);
        assert!(list_versions(&target).is_empty());
        let _ = std::fs::remove_dir_all(root);
    }

    /// 全体の上限は保存の command の外で当てる。当てるときも今残した版は消さない。
    #[test]
    fn history_enforces_the_total_cap_in_the_background() {
        let root = temp_dir("background-total");
        let (clock_handle, clock) = FakeClock::new(T0);
        let history = History::new(
            root.clone(),
            clock,
            Limits {
                max_total_bytes: 4,
                ..Limits::DEFAULT
            },
        );
        let a = Path::new("C:/notes/a.md");
        let b = Path::new("C:/notes/b.md");
        history.after_save(a, b"aaaa");
        clock_handle.set(T0 + 1);
        history.after_save(b, b"bbbb");
        history.wait_for_maintenance();

        assert!(list_versions(&document_dir(&root, a)).is_empty());
        assert_eq!(list_versions(&document_dir(&root, b)).len(), 1);
        let _ = std::fs::remove_dir_all(root);
    }

    /// 全体の上限: 古い依頼（a を残した）が、そのあと残された版（b）を消さない。b の依頼で a が消える。
    #[test]
    fn total_size_cap_does_not_remove_versions_newer_than_the_protected_one() {
        let root = temp_dir("total-newer");
        let limits = Limits::DEFAULT;
        let Outcome::Recorded(a) =
            record(&root, Path::new("C:/notes/a.md"), b"aaaa", Trigger::Save, T0, &limits).unwrap()
        else {
            panic!("not recorded");
        };
        let Outcome::Recorded(b) = record(
            &root,
            Path::new("C:/notes/b.md"),
            b"bbbb",
            Trigger::Save,
            T0 + 1,
            &limits,
        )
        .unwrap() else {
            panic!("not recorded");
        };

        enforce_total_size(&root, 4, &HashSet::from([a.clone()]));
        assert!(a.is_file() && b.is_file());
        enforce_total_size(&root, 4, &HashSet::from([b.clone()]));
        assert!(!a.is_file() && b.is_file());
        let _ = std::fs::remove_dir_all(root);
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
