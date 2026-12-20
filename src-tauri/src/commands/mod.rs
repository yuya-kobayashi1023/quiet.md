//! Tauri commands.
//!
//! Frontend からの唯一の入口。名前は `architecture/interfaces.md` に合わせる。

pub mod document;
pub mod history;
pub mod system;
pub mod workspace;

use crate::history::History;
use crate::launch::OpenTarget;
use crate::watcher::{SelfWrites, WorkspaceWatcher};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::ipc::{CommandArg, CommandItem, InvokeError};
use tauri::Manager;

struct Workspace {
    root: PathBuf,
    // Workspace の切替・Window の破棄で drop して監視を止める。
    _watcher: Option<WorkspaceWatcher>,
}

#[derive(Clone, Default)]
pub struct WindowState {
    workspace: Arc<Mutex<Option<Workspace>>>,
    allowed_files: Arc<Mutex<Vec<PathBuf>>>,
    self_writes: Arc<SelfWrites>,
    history: Arc<History>,
}

/// IPC の引数で他の Window を指定できないよう、呼び出し元から解決する。
impl<'a, R: tauri::Runtime> CommandArg<'a, R> for WindowState {
    fn from_command(command: CommandItem<'a, R>) -> Result<Self, InvokeError> {
        let webview = command.message.webview_ref();
        let app = webview.state::<AppState>();
        Ok(app.for_window(webview.window().label())?)
    }
}

#[derive(Default)]
pub struct AppState {
    windows: Mutex<HashMap<String, WindowState>>,
    // 同じ Workspace を複数窓で開けるため、自己保存はプロセス単位で抑制する（U-021）。
    self_writes: Arc<SelfWrites>,
    /// 変更履歴（ADR-037）。全 Window で 1 つ。
    history: Arc<History>,
    /// 起動時に渡された対象。Frontend が初期化時に 1 度だけ引き取る（ADR-013）。
    pub pending_open: Mutex<Option<OpenTarget>>,
    /// どの Window がどの文書を開いているか。同一ファイル 1 Window の判定に使う（U-021）。
    pub document_windows: Mutex<Vec<(String, PathBuf)>>,
    /// Window label を focus した順（新しい順）に並べたもの。
    /// 外から渡された対象の配り先を決めるのに使う（ADR-018）。
    pub focus_order: Mutex<Vec<String>>,
}

impl AppState {
    fn for_window(&self, label: &str) -> crate::errors::Result<WindowState> {
        let mut windows = self
            .windows
            .lock()
            .map_err(|_| crate::errors::NativeError::IoError {
                message: "Window state unavailable".into(),
            })?;
        Ok(windows
            .entry(label.to_owned())
            .or_insert_with(|| WindowState {
                self_writes: Arc::clone(&self.self_writes),
                history: Arc::clone(&self.history),
                ..WindowState::default()
            })
            .clone())
    }

    /* ------------------------------------------------------------ *
     * 起動対象（ADR-013）
     * ------------------------------------------------------------ */

    pub fn set_pending_open(&self, target: Option<OpenTarget>) {
        if let Ok(mut slot) = self.pending_open.lock() {
            *slot = target;
        }
    }

    /// 起動対象を引き取る。2 度目は None を返す。
    pub fn take_pending_open(&self) -> Option<OpenTarget> {
        self.pending_open
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
    }

    /* ------------------------------------------------------------ *
     * Window と文書の対応（U-021）
     * ------------------------------------------------------------ */

    pub fn history(&self) -> Arc<History> {
        Arc::clone(&self.history)
    }

    /// Window が今どの文書を開いているかを記録する。None で登録を外す。
    ///
    /// 前の文書から離れたら、最後に保存した内容を変更履歴に残す（ADR-037 §1 の 3）。
    /// 文書の切り替え・閉じる・終了はどれもここを通る（Frontend は開いている文書が
    /// 変わるたびに `register_document_window` を呼び、Window を閉じると `forget_window` が呼ばれる）。
    pub fn set_window_document(&self, label: &str, path: Option<PathBuf>) {
        let mut left = Vec::new();
        if let Ok(mut windows) = self.document_windows.lock() {
            windows.retain(|(l, previous)| {
                if l != label {
                    return true;
                }
                let same = path
                    .as_deref()
                    .is_some_and(|p| crate::filesystem::paths::same_path(p, previous));
                if !same {
                    left.push(previous.clone());
                }
                false
            });
            if let Some(path) = path {
                windows.push((label.to_string(), path));
            }
        }
        // ディスクを読むので lock の外で行う。
        for previous in left {
            self.history.on_leave(&previous, &self.self_writes);
        }
    }

    pub fn window_for_document(&self, path: &Path) -> Option<String> {
        let windows = self.document_windows.lock().ok()?;
        windows
            .iter()
            .find(|(_, p)| crate::filesystem::paths::same_path(p, path))
            .map(|(label, _)| label.clone())
    }

    /* ------------------------------------------------------------ *
     * Window の focus 順（ADR-018）
     * ------------------------------------------------------------ */

    /// focus された Window を先頭へ置く。同じ label は 1 件に畳む。
    pub fn note_focus(&self, label: &str) {
        if let Ok(mut order) = self.focus_order.lock() {
            order.retain(|l| l != label);
            order.insert(0, label.to_string());
        }
    }

    /// focus した順（新しい順）。破棄済みの label が残りうるので、
    /// 使う側が `get_webview_window` で実在を確かめる。
    pub fn focus_order(&self) -> Vec<String> {
        self.focus_order
            .lock()
            .map(|order| order.clone())
            .unwrap_or_default()
    }

    pub fn forget_window(&self, label: &str) {
        if let Ok(mut windows) = self.windows.lock() {
            windows.remove(label);
        }
        self.set_window_document(label, None);
        if let Ok(mut order) = self.focus_order.lock() {
            order.retain(|l| l != label);
        }
    }
}

impl WindowState {
    pub fn set_workspace(
        &self,
        root: PathBuf,
        watcher: Option<WorkspaceWatcher>,
    ) -> crate::errors::Result<()> {
        let mut workspace =
            self.workspace
                .lock()
                .map_err(|_| crate::errors::NativeError::IoError {
                    message: "Workspace unavailable".into(),
                })?;
        *workspace = Some(Workspace {
            root,
            _watcher: watcher,
        });
        Ok(())
    }

    pub fn root(&self) -> Option<PathBuf> {
        self.workspace.lock().ok()?.as_ref().map(|w| w.root.clone())
    }

    pub fn allow_file(&self, path: &std::path::Path) {
        if let Ok(mut files) = self.allowed_files.lock() {
            if !files.iter().any(|p| p == path) {
                files.push(path.to_path_buf());
            }
        }
    }

    /// 書込み・読込を許可してよいパスか。
    ///
    /// Workspace 内か、ユーザーが明示的に開いたファイルだけを通す
    /// （`architecture/architecture.md` §12）。
    pub fn ensure_allowed(&self, path: &std::path::Path) -> crate::errors::Result<()> {
        if let Some(root) = self.root() {
            if crate::filesystem::paths::is_inside(&root, path) {
                return Ok(());
            }
        }
        let allowed = self
            .allowed_files
            .lock()
            .map(|files| {
                files
                    .iter()
                    .any(|p| crate::filesystem::paths::same_path(p, path))
            })
            .unwrap_or(false);
        if allowed {
            Ok(())
        } else {
            Err(crate::errors::NativeError::OutOfScope {
                path: path.display().to_string(),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_scopes_are_independent_and_released_on_destroy() {
        let app = AppState::default();
        let a = app.for_window("main").unwrap();
        let b = app.for_window("doc-1").unwrap();
        a.set_workspace("A".into(), None).unwrap();
        b.set_workspace("B".into(), None).unwrap();
        let single = Path::new("other/note.md");
        b.allow_file(single);
        let a = app.for_window("main").unwrap();
        assert!(a.ensure_allowed(Path::new("A/a.md")).is_ok());
        assert!(a.ensure_allowed(Path::new("B/b.md")).is_err());
        assert!(a.ensure_allowed(single).is_err());
        assert!(b.ensure_allowed(single).is_ok());
        assert!(b.ensure_allowed(Path::new("other/sibling.md")).is_err());
        assert!(b.ensure_allowed(Path::new("A/a.md")).is_err());
        assert!(Arc::ptr_eq(&a.self_writes, &b.self_writes));
        let workspace = Arc::downgrade(&b.workspace);
        drop(b);
        app.forget_window("doc-1");
        assert!(workspace.upgrade().is_none());
        let reopened = app.for_window("doc-1").unwrap();
        assert!(reopened.root().is_none());
        assert!(reopened.ensure_allowed(single).is_err());
        assert!(app
            .for_window("main")
            .unwrap()
            .ensure_allowed(Path::new("A/a.md"))
            .is_ok());
    }

    #[test]
    fn focus_order_starts_with_the_newest_label() {
        let state = AppState::default();
        state.note_focus("main");
        state.note_focus("doc-1");

        assert_eq!(state.focus_order(), ["doc-1", "main"]);
    }

    #[test]
    fn re_focusing_moves_a_label_to_the_front() {
        let state = AppState::default();
        state.note_focus("main");
        state.note_focus("doc-1");
        state.note_focus("main");

        assert_eq!(state.focus_order(), ["main", "doc-1"]);
    }

    #[test]
    fn forget_window_clears_both_registries() {
        let state = AppState::default();
        let note = PathBuf::from("C:/notes/a.md");
        state.note_focus("doc-1");
        state.note_focus("main");
        state.set_window_document("doc-1", Some(note.clone()));

        state.forget_window("doc-1");

        assert_eq!(state.focus_order(), ["main"]);
        assert_eq!(state.window_for_document(&note), None);
    }

    /// AC-S-3: 文書の切り替えと Window を閉じる（終了を含む）ときに、最後に保存した内容を版として残す。
    /// 同じ文書の登録し直しでは残さない。
    #[test]
    fn ac_s_3_leaving_a_document_keeps_its_last_save() {
        use crate::history::{self, Limits, Trigger};

        let base = std::env::temp_dir().join(format!("quiet-history-leave-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let root = base.join(history::HISTORY_DIR);
        let state = AppState {
            history: Arc::new(History::new(
                root.clone(),
                Arc::new(|| 1_800_000_000_000_u64),
                Limits::DEFAULT,
            )),
            ..AppState::default()
        };
        let a = base.join("a.md");
        let b = base.join("b.md");
        for (path, text) in [(&a, "saved a"), (&b, "saved b")] {
            std::fs::write(path, text).unwrap();
            state
                .self_writes
                .record(path, &crate::filesystem::hash_bytes(text.as_bytes()));
        }
        let leaves = |path: &Path| -> Vec<Trigger> {
            history::list_versions(&history::document_dir(&root, path))
                .iter()
                .map(|v| v.trigger)
                .collect()
        };

        state.set_window_document("main", Some(a.clone()));
        state.set_window_document("main", Some(a.clone()));
        assert!(leaves(&a).is_empty());

        state.set_window_document("main", Some(b.clone()));
        assert_eq!(leaves(&a), vec![Trigger::Leave]);
        assert!(leaves(&b).is_empty());

        state.forget_window("main");
        assert_eq!(leaves(&b), vec![Trigger::Leave]);

        let _ = std::fs::remove_dir_all(&base);
    }
}
