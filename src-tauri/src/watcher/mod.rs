//! File watcher.
//!
//! `architecture/architecture.md` §10: Frontend へ送る前に
//! path normalize / debounce / self-save suppression を行う。
//!
//! self-save の判定は時間ではなく content hash で行う（U-028）。
//! 同期フォルダ経由のイベントは遅れて届くため、時間窓では取りこぼす。

use crate::errors::NativeError;
use crate::filesystem;
use notify::RecursiveMode;
use notify_debouncer_full::{new_debouncer, DebouncedEvent, Debouncer, RecommendedCache};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const DEBOUNCE: Duration = Duration::from_millis(300);
pub const EVENT_NAME: &str = "quiet://file-change";

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum FileWatchEvent {
    #[serde(rename_all = "camelCase")]
    Changed {
        path: String,
        revision: filesystem::DiskRevision,
    },
    #[serde(rename_all = "camelCase")]
    Removed { path: String },
    #[serde(rename_all = "camelCase")]
    Created { path: String },
}

struct SelfWrite {
    hash: String,
    suppress_notifications: bool,
}

#[derive(Default)]
pub struct SelfWrites {
    writes: Mutex<HashMap<PathBuf, SelfWrite>>,
}

impl SelfWrites {
    pub fn record(&self, path: &Path, hash: &str) {
        if let Ok(mut map) = self.writes.lock() {
            map.insert(
                path.to_path_buf(),
                SelfWrite {
                    hash: hash.to_string(),
                    suppress_notifications: true,
                },
            );
        }
    }

    pub fn forget(&self, path: &Path) {
        if let Ok(mut map) = self.writes.lock() {
            map.remove(path);
        }
    }

    /// Quiet がこのプロセスで最後に書いた内容の hash。変更履歴の「上書きの前」の判定に使う（ADR-037 §1）。
    pub fn last_written(&self, path: &Path) -> Option<String> {
        Some(self.writes.lock().ok()?.get(path)?.hash.clone())
    }

    /// 画面へ渡す内容や版を読む。監視が止まっているあいだの外部変更は watcher に届かないので、
    /// 読んだ内容が最後の自己保存と違えば、ここでも通知の抑制を解除する（#78）。
    ///
    /// 読み始めに抑制していた内容と違うものを読んだら、読み直す。そのあいだに元の内容へ戻った通知は
    /// 自己保存として捨てられているかもしれない。抑制は窓をまたいで共有するので、別の窓の watcher が
    /// 先に解除していても読み直す。読み直したあとの変更は watcher が通知する。
    pub fn read_observed<T>(
        &self,
        path: &Path,
        mut read: impl FnMut() -> Result<T, NativeError>,
        hash: impl Fn(&T) -> &str,
    ) -> Result<T, NativeError> {
        let suppressed = self.suppressed_hash(path);
        let value = read()?;
        let observed = hash(&value);
        let lifted = self.observe(path, observed) == Observation::Lifted;
        if lifted || suppressed.is_some_and(|before| before != observed) {
            let value = read()?;
            self.observe(path, hash(&value));
            return Ok(value);
        }
        Ok(value)
    }

    /// 通知を抑制しているときの最後の自己保存の hash。
    fn suppressed_hash(&self, path: &Path) -> Option<String> {
        let map = self.writes.lock().ok()?;
        let last = map.get(path)?;
        last.suppress_notifications.then(|| last.hash.clone())
    }

    /// 見た内容を最後の自己保存と比べる。違えば次の自己保存まで抑制を解除する。履歴用の hash は残す。
    /// 比較・解除・判定を 1 つのロックの中で行い、そのあいだに入る record で判定が変わらないようにする。
    fn observe(&self, path: &Path, hash: &str) -> Observation {
        let Ok(mut map) = self.writes.lock() else {
            return Observation::Other;
        };
        match map.get_mut(path) {
            Some(last) if last.suppress_notifications && last.hash == hash => {
                Observation::SelfWrite
            }
            Some(last) if last.suppress_notifications => {
                last.suppress_notifications = false;
                Observation::Lifted
            }
            _ => Observation::Other,
        }
    }

    fn is_self_write(&self, path: &Path, hash: &str) -> bool {
        self.observe(path, hash) == Observation::SelfWrite
    }
}

/// `SelfWrites::observe` の結果。
#[derive(Debug, PartialEq, Eq)]
enum Observation {
    /// 抑制中の自己保存と同じ内容。
    SelfWrite,
    /// 自己保存と違う内容を見て、今回の呼び出しで抑制を解除した。
    Lifted,
    /// 抑制していない（記録が無い、または既に解除済み）。
    Other,
}

pub type WorkspaceWatcher = Debouncer<notify::RecommendedWatcher, RecommendedCache>;

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| {
            let e = e.to_ascii_lowercase();
            e == "md" || e == "markdown"
        })
        .unwrap_or(false)
}

fn is_ignored(path: &Path) -> bool {
    path.components().any(|c| {
        let name = c.as_os_str().to_string_lossy();
        name.starts_with('.') || name == "node_modules" || name == "target"
    })
}

pub(crate) fn handle_events(
    self_writes: &SelfWrites,
    events: Vec<DebouncedEvent>,
    mut emit: impl FnMut(FileWatchEvent),
) {
    for event in events {
        for path in &event.paths {
            // 一時ファイルと ignore 対象は無視する。atomic save の .tmp を拾わない。
            if !is_markdown(path) || is_ignored(path) {
                continue;
            }

            let payload = if path.exists() {
                match filesystem::current_revision(path) {
                    Ok(revision) => {
                        if self_writes.is_self_write(path, &revision.content_hash) {
                            // 自分の save。外部変更として扱わない。
                            continue;
                        }
                        if event.kind.is_create() {
                            FileWatchEvent::Created {
                                path: path.display().to_string(),
                            }
                        } else {
                            FileWatchEvent::Changed {
                                path: path.display().to_string(),
                                revision,
                            }
                        }
                    }
                    Err(_) => continue,
                }
            } else {
                self_writes.forget(path);
                FileWatchEvent::Removed {
                    path: path.display().to_string(),
                }
            };

            emit(payload);
        }
    }
}

/// この Workspace を開いた Window だけに変更を送る。
pub fn watch(
    app: &AppHandle,
    label: String,
    self_writes: Arc<SelfWrites>,
    root: &Path,
) -> Result<WorkspaceWatcher, String> {
    let app = app.clone();

    let mut debouncer = new_debouncer(DEBOUNCE, None, move |result| match result {
        Ok(events) => handle_events(&self_writes, events, |payload| {
            if let Err(e) = app.emit_to(label.as_str(), EVENT_NAME, payload) {
                log::warn!("failed to emit watch event: {e}");
            }
        }),
        Err(errors) => {
            for e in errors {
                log::warn!("watch error: {e}");
            }
        }
    })
    .map_err(|e| e.to_string())?;

    debouncer
        .watch(root, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;

    Ok(debouncer)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #78: B を読んでから抑制を解除するまでに外部で A に戻り、その通知が捨てられても、B を画面へ渡さない。
    /// 抑制は窓をまたいで共有するので、別の窓の watcher が先に取得済みの B で解除しても同じ（PR #125 の再レビュー）。
    #[test]
    fn ac_k_1_rereads_when_saved_content_returns_before_suppression_is_lifted() {
        for other_window_lifts_first in [false, true] {
            let path = std::env::temp_dir().join(format!(
                "quiet-reread-{other_window_lifts_first}-{}.md",
                std::process::id()
            ));
            let writes = SelfWrites::default();
            let saved = filesystem::atomic::write_atomic(&path, b"A").unwrap();
            writes.record(&path, &saved.content_hash);
            std::fs::write(&path, b"B").unwrap();
            let b = filesystem::hash_bytes(b"B");

            let mut reads = Vec::new();
            let revision = writes
                .read_observed(
                    &path,
                    || {
                        let revision = filesystem::current_revision(&path)?;
                        if reads.is_empty() {
                            std::fs::write(&path, b"A").unwrap();
                            let event = notify::Event::new(notify::EventKind::Modify(
                                notify::event::ModifyKind::Any,
                            ))
                            .add_path(path.clone());
                            let event = DebouncedEvent::new(event, std::time::Instant::now());
                            // まだ解除していないので、A の通知は自己保存として捨てられる。
                            handle_events(&writes, vec![event], |payload| panic!("{payload:?}"));
                            if other_window_lifts_first {
                                // 別の窓の watcher が、先に取得していた B で解除する。その通知はこの窓に届かない。
                                assert!(!writes.is_self_write(&path, &b));
                            }
                        }
                        reads.push(revision.content_hash.clone());
                        Ok(revision)
                    },
                    |revision| &revision.content_hash,
                )
                .unwrap();

            assert_eq!(
                reads,
                [b.clone(), saved.content_hash.clone()],
                "other_window_lifts_first: {other_window_lifts_first}"
            );
            assert_eq!(revision.content_hash, saved.content_hash);
            std::fs::remove_file(path).unwrap();
        }
    }

    /// 抑制していない内容を読んでも読み直さない。抑制中の自己保存と同じ内容でも読み直さない。
    #[test]
    fn read_observed_reads_once_unless_suppressed_content_differs() {
        let path = std::env::temp_dir().join(format!("quiet-read-once-{}.md", std::process::id()));
        let writes = SelfWrites::default();
        let read_count = |writes: &SelfWrites| {
            let mut count = 0;
            writes
                .read_observed(
                    &path,
                    || {
                        count += 1;
                        filesystem::current_revision(&path)
                    },
                    |revision| &revision.content_hash,
                )
                .unwrap();
            count
        };
        let saved = filesystem::atomic::write_atomic(&path, b"A").unwrap();
        assert_eq!(read_count(&writes), 1, "記録なし");
        writes.record(&path, &saved.content_hash);
        assert_eq!(read_count(&writes), 1, "自己保存と同じ");
        std::fs::write(&path, b"B").unwrap();
        assert_eq!(read_count(&writes), 2, "抑制中に別の内容");
        assert_eq!(read_count(&writes), 1, "解除済み");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn ac_j_15_ac_k_1_reports_return_to_saved_content_after_external_edit() {
        let path = std::env::temp_dir().join(format!("quiet-watch-{}.md", std::process::id()));
        let writes = SelfWrites::default();
        let saved = filesystem::atomic::write_atomic(&path, b"A").unwrap();
        writes.record(&path, &saved.content_hash);

        let observe = || {
            let event =
                notify::Event::new(notify::EventKind::Modify(notify::event::ModifyKind::Any))
                    .add_path(path.clone());
            let mut events = Vec::new();
            handle_events(
                &writes,
                vec![DebouncedEvent::new(event, std::time::Instant::now())],
                |payload| events.push(payload),
            );
            events
        };
        assert!(observe().is_empty());
        assert!(observe().is_empty());
        for bytes in [b"B", b"A"] {
            std::fs::write(&path, bytes).unwrap();
            assert!(matches!(observe().as_slice(),
                [FileWatchEvent::Changed { revision, .. }]
                if revision.content_hash == filesystem::hash_bytes(bytes)
            ));
            // 外部版を履歴で open と誤判定しないよう、Quiet が最後に書いた版は保持する。
            assert_eq!(
                writes.last_written(&path).as_ref(),
                Some(&saved.content_hash)
            );
        }
        writes.record(&path, &saved.content_hash);
        assert!(observe().is_empty());
        std::fs::remove_file(path).unwrap();
    }
}
