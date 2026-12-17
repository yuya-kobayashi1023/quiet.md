//! Workspace 系コマンド。

use crate::commands::WindowState;
use crate::errors::{NativeError, Result};
use crate::filesystem::paths;
use crate::filesystem::scan::{self, WorkspaceSnapshot};
use crate::filesystem::search;
use crate::settings::{self, WorkspaceMetadata};
use crate::watcher;
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenWorkspaceResult {
    #[serde(flatten)]
    pub snapshot: WorkspaceSnapshot,
    pub metadata: WorkspaceMetadata,
}

#[tauri::command]
pub fn open_workspace(
    window: tauri::Window,
    state: WindowState,
    path: String,
) -> Result<OpenWorkspaceResult> {
    let root = paths::canonicalize(Path::new(&path))?;
    if !root.is_dir() {
        return Err(NativeError::NotFound {
            path: root.display().to_string(),
        });
    }

    let snapshot = scan::scan_workspace(&root)?;
    let metadata = settings::load_workspace_metadata(&root);

    // 画像を Preview で表示できるようにする（U-023）。Workspace 内に限る。
    window.asset_protocol_scope().allow_directory(&root, true).ok();

    // 監視はこの Window に結びつける。差し替えた旧 Workspace の監視は drop で止まる。
    // 別 Window の Workspace と監視には触れない（監査 4）。
    let label = window.label().to_owned();
    let self_writes = state.self_writes.clone();
    let watcher = match watcher::watch(window.app_handle(), label, self_writes, &root) {
        Ok(watcher) => Some(watcher),
        Err(e) => {
            // 監視に失敗しても Workspace は開ける。旧 Workspace の監視は残さない。
            log::warn!("failed to start watcher: {e}");
            None
        }
    };
    state.set_workspace(root, watcher)?;

    Ok(OpenWorkspaceResult { snapshot, metadata })
}

#[tauri::command]
pub fn list_documents(state: WindowState) -> Result<WorkspaceSnapshot> {
    let root = state.root().ok_or_else(|| NativeError::NotFound {
        path: "<no workspace>".to_string(),
    })?;
    scan::scan_workspace(&root)
}

/// Workspace 外の単体ファイルを開く（U-001）。
#[tauri::command]
pub fn allow_single_file(app: AppHandle, state: WindowState, path: String) -> Result<String> {
    let path = paths::canonicalize(Path::new(&path))?;
    if !path.is_file() {
        return Err(NativeError::NotFound {
            path: path.display().to_string(),
        });
    }
    state.allow_file(&path);
    if let Some(parent) = path.parent() {
        app.asset_protocol_scope().allow_directory(parent, false).ok();
    }
    Ok(path.display().to_string())
}

#[tauri::command]
pub fn load_workspace_metadata(state: WindowState) -> Result<WorkspaceMetadata> {
    let root = state.root().ok_or_else(|| NativeError::NotFound {
        path: "<no workspace>".to_string(),
    })?;
    Ok(settings::load_workspace_metadata(&root))
}

#[tauri::command]
pub fn save_workspace_metadata(
    state: WindowState,
    metadata: WorkspaceMetadata,
) -> Result<()> {
    let root = state.root().ok_or_else(|| NativeError::NotFound {
        path: "<no workspace>".to_string(),
    })?;
    settings::save_workspace_metadata(&root, &metadata)
}

/// Workspace 全体の全文検索（U-013 / ADR-011）。
///
/// Archive の扱いは Frontend が決める。Rust は metadata から Archive 一覧を読み、
/// `include_archived` に従って絞るだけ。
#[tauri::command]
pub fn search_workspace(
    state: WindowState,
    query: search::SearchQuery,
) -> Result<search::SearchResults> {
    let root = state.root().ok_or_else(|| NativeError::NotFound {
        path: "<no workspace>".to_string(),
    })?;
    let metadata = settings::load_workspace_metadata(&root);
    search::search_workspace(&root, &metadata.archived, &query)
}

/// 論理 Archive（U-005）。ファイルは移動しない。
///
/// 相対パスは一覧で受け取り、`workspace.json` の書き込みは 1 回にまとめる（ADR-024 §10）。
#[tauri::command]
pub fn set_archived(
    state: WindowState,
    relative_paths: Vec<String>,
    archived: bool,
) -> Result<WorkspaceMetadata> {
    let root = state.root().ok_or_else(|| NativeError::NotFound {
        path: "<no workspace>".to_string(),
    })?;
    let mut metadata = settings::load_workspace_metadata(&root);
    metadata.archived.retain(|p| !relative_paths.contains(p));
    if archived {
        // Archive は論理的でファイルを動かさない（U-005）ので、履歴の鍵は変わらない。
        // 離れる前に最後に保存した内容だけ残す（ADR-037 §1 の 3）。
        for relative in &relative_paths {
            if let Ok(path) = paths::canonicalize(&root.join(relative)) {
                if paths::is_inside(&root, &path) {
                    state.history.on_leave(&path, &state.self_writes);
                }
            }
        }
        metadata.archived.extend(relative_paths);
    }
    settings::save_workspace_metadata(&root, &metadata)?;
    Ok(metadata)
}

/// ピン止め（ADR-020）。Archive とは独立した flag。
#[tauri::command]
pub fn set_pinned(
    state: WindowState,
    relative_paths: Vec<String>,
    pinned: bool,
) -> Result<WorkspaceMetadata> {
    let root = state.root().ok_or_else(|| NativeError::NotFound {
        path: "<no workspace>".to_string(),
    })?;
    let mut metadata = settings::load_workspace_metadata(&root);
    metadata.pinned.retain(|p| !relative_paths.contains(p));
    if pinned {
        metadata.pinned.extend(relative_paths);
    }
    settings::save_workspace_metadata(&root, &metadata)?;
    Ok(metadata)
}

fn app_data_dir(app: &AppHandle) -> Result<PathBuf> {
    app.path()
        .app_data_dir()
        .map_err(|e| NativeError::IoError {
            message: e.to_string(),
        })
}

#[tauri::command]
pub fn load_app_settings(app: AppHandle) -> Result<serde_json::Value> {
    Ok(settings::load_app_settings(&app_data_dir(&app)?))
}

#[tauri::command]
pub fn save_app_settings(app: AppHandle, settings_json: serde_json::Value) -> Result<()> {
    settings::save_app_settings(&app_data_dir(&app)?, &settings_json)
}
