//! Window を前面へ出す処理の一本化（U-021 / ADR-018 / AUTO-110）。
//!
//! 前面化は「同じファイルを開いている Window を前へ出す」「二重起動で既存の Window を前へ出す」
//! 「外から渡された対象を受けた Window を前へ出す」の 3 経路から呼ばれる。すべてここを通す。
//!
//! 実アプリの E2E（`src-tauri/tauri.e2e.conf.json`）は main window を `focus: false` で開く。
//! そのときは OS の前面化（`unminimize` / `set_focus`）をしない。tao の `set_focus` は
//! `SetForegroundWindow` が拒まれると Alt キーを `SendInput` で送って前面化の権限を奪うので、
//! テスト中に利用者が使っている画面のフォーカスとキー入力を乱す。代わりに、前へ出すはずだった
//! Window のページへ回数だけを残し、E2E は「どの Window を前へ出そうとしたか」を確かめる。
//!
//! 本番の設定は `focus` を書かない（既定は true）ので、常に OS の前面化をする。

use tauri::{AppHandle, Manager};

/// 前面化の扱い。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FocusPolicy {
    /// OS の前面化をする（本番）。
    Foreground,
    /// OS の前面化をせず、ページへ要求の回数だけを残す（E2E）。
    Background,
}

/// main window の設定の `focus` から扱いを決める。main window の設定が無ければ本番扱い。
pub fn policy_for(main_window_focus: Option<bool>) -> FocusPolicy {
    match main_window_focus {
        Some(false) => FocusPolicy::Background,
        _ => FocusPolicy::Foreground,
    }
}

/// このアプリの設定での扱い。
pub fn policy(app: &AppHandle) -> FocusPolicy {
    policy_for(app.config().app.windows.first().map(|w| w.focus))
}

/// Background のとき、前へ出すはずだった Window のページで数える。E2E が読む。
pub const FOCUS_REQUEST_SCRIPT: &str =
    "window.__quietFocusRequests = (window.__quietFocusRequests || 0) + 1;";

/// Window を前へ出す。Background では OS に触れず、ページへ要求を残すだけにする。
pub fn bring_to_front(window: &tauri::WebviewWindow) {
    match policy(window.app_handle()) {
        FocusPolicy::Foreground => {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        FocusPolicy::Background => {
            if let Err(e) = window.eval(FOCUS_REQUEST_SCRIPT) {
                log::warn!("failed to record focus request: {e}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_explicit_focus_false_keeps_windows_in_the_background() {
        assert_eq!(policy_for(Some(false)), FocusPolicy::Background);
        assert_eq!(policy_for(Some(true)), FocusPolicy::Foreground);
        assert_eq!(policy_for(None), FocusPolicy::Foreground);
    }

    #[test]
    fn production_config_brings_windows_to_the_front() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let main = &config["app"]["windows"][0];
        assert_eq!(main["label"], "main");
        let focus = main.get("focus").map(|v| v.as_bool().unwrap());
        assert_eq!(policy_for(focus), FocusPolicy::Foreground);
    }

    #[test]
    fn e2e_config_keeps_windows_in_the_background() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.e2e.conf.json")).unwrap();
        let main = &config["app"]["windows"][0];
        assert_eq!(main["label"], "main");
        let focus = main.get("focus").map(|v| v.as_bool().unwrap());
        assert_eq!(policy_for(focus), FocusPolicy::Background);
    }
}
