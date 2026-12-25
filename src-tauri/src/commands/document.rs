//! Document 系コマンド。
//!
//! save の所有権は Document service 側（Frontend）にあるが、
//! 実際の書込み・競合判定・self-write の記録はここで完結させる。

use crate::commands::WindowState;
use crate::errors::{NativeError, Result};
use crate::filesystem::{
    self, assets, atomic, paths, scan, DiskRevision, DocumentContent, LineEnding,
};
use crate::history::ExternalNotKept;
use crate::settings;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

#[tauri::command]
pub fn read_document(state: WindowState, path: String) -> Result<DocumentContent> {
    let path = paths::canonicalize(Path::new(&path))?;
    state.ensure_allowed(&path)?;
    state.self_writes.read_observed(
        &path,
        || filesystem::read_document(&path),
        |document| &document.revision.content_hash,
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveInput {
    pub path: String,
    pub content: String,
    pub line_ending: LineEnding,
    pub has_bom: bool,
    /// 直前に読み書きした版。None なら競合チェックを行わない（新規作成時）。
    pub expected_revision: Option<DiskRevision>,
    /// 競合の解消（「自分の変更を残す」）で true。上書きの前に `expected_revision` の外部の版を
    /// 履歴に `external` として必ず残し、残せなければ原本を書かずに失敗を返す（ADR-038 §3・AC-T-6）。
    #[serde(default)]
    pub keep_external: bool,
}

#[tauri::command]
pub fn save_document(state: WindowState, input: SaveInput) -> Result<DiskRevision> {
    save_checked(&state, input)
}

/// 保存の command がこれより長くかかったら、どこで時間を使ったかをログに残す。
/// 実アプリの E2E は Quiet の標準出力をテストの添付（quiet.log）に残すので、保存が遅れて落ちたときに
/// 履歴の版・原本の書込み・保存後の版のどれが遅いかを切り分けられる（PR #100、G-029）。
const SLOW_SAVE: std::time::Duration = std::time::Duration::from_secs(1);

fn save_checked(state: &WindowState, input: SaveInput) -> Result<DiskRevision> {
    let started = std::time::Instant::now();
    let path = paths::canonicalize(Path::new(&input.path))?;
    state.ensure_allowed(&path)?;

    let bytes = filesystem::serialize(&input.content, input.line_ending, input.has_bom);
    let expected = input.expected_revision.as_ref();
    if input.keep_external {
        keep_external_before_overwrite(state, &path, expected)?;
    } else {
        keep_before_overwrite(state, &path, expected)?;
    }
    let before_write = started.elapsed();
    // 履歴の記録と一時ファイルの同期を終えてから、置換直前に照合する（U-028）。
    let revision = atomic::write_atomic_checked(&path, &bytes, expected)?;
    let written = started.elapsed();

    // 自分の書込みを watcher が外部変更として拾わないようにする。
    state.self_writes.record(&path, &revision.content_hash);
    // 履歴の失敗は保存の結果に影響させない（ADR-037 §6）。
    state.history.after_save(&path, &bytes);

    let total = started.elapsed();
    if total >= SLOW_SAVE {
        log::warn!(
            "保存に時間がかかりました: {} 合計 {}ms（上書き前の照合と版 {}ms・原本の書込み {}ms・保存後の版 {}ms）",
            path.display(),
            total.as_millis(),
            before_write.as_millis(),
            (written - before_write).as_millis(),
            (total - written).as_millis()
        );
    }

    Ok(revision)
}

/// 上書きの直前に、ディスクの内容が Quiet 自身の書いたものでなければ版として残す（ADR-037 §1 の 1）。
///
/// どの経路（autosave・Ctrl+S・競合の解消・終了時の保存）の保存もここを通る。
/// 期待版が Quiet の最後に書いた内容なら、履歴用の読取りを省く（autosave の大半）。
///
/// 履歴用に読んだ内容が期待版と違えば、版も原本も書かずに競合を返す。
fn keep_before_overwrite(
    state: &WindowState,
    path: &Path,
    expected: Option<&DiskRevision>,
) -> Result<()> {
    let last = state.self_writes.last_written(path);
    if let (Some(expected), Some(last)) = (expected, last.as_deref()) {
        if expected.content_hash == last {
            return Ok(());
        }
    }
    match std::fs::read(path) {
        Ok(current) => {
            if expected.is_some_and(|e| filesystem::hash_bytes(&current) != e.content_hash) {
                return Err(NativeError::Conflict {
                    path: path.display().to_string(),
                });
            }
            state
                .history
                .before_overwrite(path, &current, &state.self_writes);
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => log::warn!(
            "上書きの前の内容を読めないので変更履歴に残せません（原本の保存は続けます）: {}: {}",
            path.display(),
            e.kind()
        ),
    }
    Ok(())
}

/// 競合の解消で上書きする直前に、照合した外部の版 B を履歴に必ず残す（ADR-038 §3・AC-T-6/T-8）。
///
/// B（`expected`）が無い・ディスクが B でない・版を残せない、のどれでも原本を書かせない。
/// 版を書いている間にディスクが変わっていないかは、原本の置換直前の照合（`write_atomic_checked`）で確かめる。
fn keep_external_before_overwrite(
    state: &WindowState,
    path: &Path,
    expected: Option<&DiskRevision>,
) -> Result<()> {
    let conflict = || NativeError::Conflict {
        path: path.display().to_string(),
    };
    // 照合する B が無いまま「記録が必須」で上書きすることはしない。
    let expected = expected.ok_or_else(conflict)?;
    let current = std::fs::read(path).map_err(|e| NativeError::from_io(&e, path))?;
    if filesystem::hash_bytes(&current) != expected.content_hash {
        return Err(conflict());
    }
    let p = path.display().to_string();
    state
        .history
        .keep_external(path, &current)
        .map_err(|reason| match reason {
            ExternalNotKept::TooLarge => NativeError::ExternalTooLarge { path: p },
            ExternalNotKept::Failed => NativeError::ExternalNotKept { path: p },
        })
}

/// 退避用。通常の保存スコープは広げず、OS で選んだ保存先にだけ書く。
#[tauri::command]
pub async fn save_markdown_copy(window: tauri::WebviewWindow, input: SaveInput) -> Result<bool> {
    let stem = Path::new(&input.path)
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or("Untitled");
    let selected = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(format!("{stem} - コピー.md"))
        .add_filter("Markdown", &["md", "markdown"])
        .blocking_save_file();
    let Some(selected) = selected else {
        return Ok(false);
    };
    let target = selected.into_path().map_err(|e| NativeError::IoError {
        message: e.to_string(),
    })?;
    write_copy(&input, &target)?;
    Ok(true)
}

fn write_copy(input: &SaveInput, target: &Path) -> Result<()> {
    if !scan::is_markdown_path(target) || target.is_symlink() {
        return Err(NativeError::InvalidFilename {
            filename: target.display().to_string(),
            reason: "拡張子が .md または .markdown の通常ファイルを選んでください".into(),
        });
    }
    let target = paths::canonicalize(target)?;
    // 元のフォルダ自体が消えている場合にも、別の場所への退避は可能にする。
    let source = Path::new(&input.path);
    let source = paths::canonicalize(source).unwrap_or_else(|_| source.to_owned());
    if paths::same_path(&source, &target) {
        return Err(NativeError::InvalidFilename {
            filename: input.path.clone(),
            reason: "元のファイルとは別の保存先を選んでください".into(),
        });
    }
    let bytes = filesystem::serialize(&input.content, input.line_ending, input.has_bom);
    atomic::write_atomic(&target, &bytes)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::watcher::{handle_events, FileWatchEvent};

    #[test]
    fn copy_preserves_bom_and_crlf_and_never_replaces_the_source() {
        let dir = std::env::temp_dir().join(format!("quiet-copy-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let source = dir.join("original.md");
        let target = dir.join("copy.markdown");
        let input = SaveInput {
            keep_external: false,
            path: source.display().to_string(),
            content: "a\nb".into(),
            has_bom: true,
            line_ending: LineEnding::Crlf,
            expected_revision: None,
        };
        assert!(write_copy(&input, &source).is_err());
        assert!(write_copy(&input, &dir.join("other.txt")).is_err());
        write_copy(&input, &target).unwrap();
        assert!(!source.exists());
        assert_eq!(std::fs::read(&target).unwrap(), b"\xef\xbb\xbfa\r\nb");
        std::fs::remove_file(target).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn stale_revision_cannot_overwrite_a_second_external_change() {
        let dir = std::env::temp_dir().join(format!("quiet-conflict-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("原本.md");
        std::fs::write(&file, "外部版1\r\n").unwrap();
        let path = paths::canonicalize(&file).unwrap();
        let state = WindowState::default();
        state.allow_file(&path);
        let mut expected = filesystem::current_revision(&path).unwrap();
        std::fs::write(&path, "外部版2\r\n").unwrap();
        // 同サイズ・同一 mtime の条件でも hash が異なれば保存を拒否する（U-028）。
        expected.modified_at = filesystem::current_revision(&path).unwrap().modified_at;
        let input = SaveInput {
            keep_external: false,
            path: path.display().to_string(),
            content: "未保存の本文".into(),
            has_bom: false,
            line_ending: LineEnding::Crlf,
            expected_revision: Some(expected),
        };
        assert!(matches!(
            save_checked(&state, input),
            Err(NativeError::Conflict { .. })
        ));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "外部版2\r\n");
        std::fs::remove_dir_all(dir).unwrap();
    }

    mod history_on_save {
        use super::*;
        use crate::history::{self, History, Limits, Trigger};
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::sync::Arc;

        const T0: u64 = 1_800_000_000_000;

        struct Fixture {
            base: PathBuf,
            workspace: PathBuf,
            history_root: PathBuf,
            now: Arc<AtomicU64>,
            state: WindowState,
        }

        impl Fixture {
            fn new(name: &str) -> Self {
                let base = std::env::temp_dir().join(format!(
                    "quiet-history-save-{name}-{}",
                    std::process::id()
                ));
                let _ = std::fs::remove_dir_all(&base);
                let workspace = base.join("workspace");
                std::fs::create_dir_all(&workspace).unwrap();
                let history_root = base.join("appdata").join(history::HISTORY_DIR);
                let now = Arc::new(AtomicU64::new(T0));
                let read = Arc::clone(&now);
                let state = WindowState {
                    history: Arc::new(History::new(
                        history_root.clone(),
                        Arc::new(move || read.load(Ordering::SeqCst)),
                        Limits::DEFAULT,
                    )),
                    ..WindowState::default()
                };
                Self {
                    workspace: paths::canonicalize(&workspace).unwrap(),
                    base,
                    history_root,
                    now,
                    state,
                }
            }

            fn note(&self, name: &str, bytes: &[u8]) -> PathBuf {
                let path = self.workspace.join(name);
                std::fs::write(&path, bytes).unwrap();
                let path = paths::canonicalize(&path).unwrap();
                self.state.allow_file(&path);
                path
            }

            fn save(&self, path: &Path, content: &str) -> DiskRevision {
                let input = SaveInput {
                    keep_external: false,
                    path: path.display().to_string(),
                    content: content.into(),
                    has_bom: true,
                    line_ending: LineEnding::Crlf,
                    expected_revision: Some(filesystem::current_revision(path).unwrap()),
                };
                save_checked(&self.state, input).unwrap()
            }

            fn versions(&self, path: &Path) -> Vec<(Trigger, Vec<u8>)> {
                history::list_versions(&history::document_dir(&self.history_root, path))
                    .iter()
                    .map(|v| (v.trigger, std::fs::read(&v.file).unwrap()))
                    .collect()
            }

            fn tick(&self, ms: u64) {
                self.now.fetch_add(ms, Ordering::SeqCst);
            }
        }

        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.base);
            }
        }

        /// AC-S-2 / AC-S-4 / AC-S-5 / AC-S-14: 開いたときの内容と外部の版は、上書きの直前にバイト列のまま残る。
        /// 版は App Data にだけ置き、recovery snapshot は版にならない。
        #[test]
        fn ac_s_2_overwriting_opened_and_external_content_keeps_it_first() {
            let fx = Fixture::new("before-overwrite");
            let opened: &[u8] = b"\xef\xbb\xbf# opened\r\n";
            let note = fx.note("note.md", opened);
            let app_data = fx.history_root.parent().unwrap().to_path_buf();
            settings::write_recovery(
                &app_data,
                &settings::RecoverySnapshot {
                    path: note.display().to_string(),
                    content: "未保存の snapshot".into(),
                    saved_at: T0,
                    base: None,
                },
            )
            .unwrap();

            fx.save(&note, "# mine");
            fx.tick(1000);
            // autosave が続いても、Quiet の書いた内容を上書きするだけなので版は増えない。
            fx.save(&note, "# mine 2");
            fx.tick(1000);
            let external: &[u8] = b"# external\n";
            std::fs::write(&note, external).unwrap();
            fx.save(&note, "# mine 3");

            assert_eq!(
                fx.versions(&note),
                vec![
                    (Trigger::Open, opened.to_vec()),
                    (Trigger::External, external.to_vec())
                ]
            );
            assert_eq!(std::fs::read(&note).unwrap(), b"\xef\xbb\xbf# mine 3");
            // Workspace には原本しかない（AC-S-4）。recovery は触らない（AC-S-14）。
            let names: Vec<_> = std::fs::read_dir(&fx.workspace)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            assert_eq!(names, vec!["note.md"]);
            assert_eq!(
                settings::read_recovery(&app_data, &note).unwrap().content,
                "未保存の snapshot"
            );
        }

        /// U-028: 照合のあと、上書きの前の版を履歴に書いている間に外部の版が届いたら、
        /// 照合し直して競合にし、届いた外部の版を上書きしない。
        #[test]
        fn external_change_during_history_write_is_not_overwritten() {
            let fx = Fixture::new("race");
            let note = fx.note("note.md", b"opened");
            let expected = filesystem::current_revision(&note).unwrap();
            // 履歴が版の時刻を読む瞬間（照合のあと・版を書く前）に、外部の版を書く。
            let racing = note.clone();
            let state = WindowState {
                history: Arc::new(History::new(
                    fx.history_root.clone(),
                    Arc::new(move || {
                        std::fs::write(&racing, "外部版C").unwrap();
                        T0
                    }),
                    Limits::DEFAULT,
                )),
                ..fx.state.clone()
            };
            let input = SaveInput {
                keep_external: false,
                path: note.display().to_string(),
                content: "mine".into(),
                has_bom: false,
                line_ending: LineEnding::Lf,
                expected_revision: Some(expected),
            };

            assert!(matches!(
                save_checked(&state, input),
                Err(NativeError::Conflict { .. })
            ));
            assert_eq!(std::fs::read_to_string(&note).unwrap(), "外部版C");
            // 照合した版（開いたときの内容）は履歴に残っている。
            assert_eq!(fx.versions(&note), vec![(Trigger::Open, b"opened".to_vec())]);
        }

        /// #77: 同じ順序で、履歴を書いている間に原本が削除されたら NotFound にし、作り直さない。
        #[test]
        fn external_deletion_during_history_write_is_not_recreated() {
            let fx = Fixture::new("race-delete");
            let note = fx.note("note.md", b"opened");
            let expected = filesystem::current_revision(&note).unwrap();
            let racing = note.clone();
            let state = WindowState {
                history: Arc::new(History::new(
                    fx.history_root.clone(),
                    Arc::new(move || {
                        let _ = std::fs::remove_file(&racing);
                        T0
                    }),
                    Limits::DEFAULT,
                )),
                ..fx.state.clone()
            };
            let input = SaveInput {
                keep_external: false,
                path: note.display().to_string(),
                content: "mine".into(),
                has_bom: false,
                line_ending: LineEnding::Lf,
                expected_revision: Some(expected),
            };

            let result = save_checked(&state, input);
            assert!(
                matches!(result, Err(NativeError::NotFound { .. })),
                "{result:?}"
            );
            // 原本も一時ファイルも無い。
            assert_eq!(std::fs::read_dir(&fx.workspace).unwrap().count(), 0);
            // 照合した版（開いたときの内容）は履歴に残っている。
            assert_eq!(fx.versions(&note), vec![(Trigger::Open, b"opened".to_vec())]);
        }

        /// 競合の解消（keep_external）の保存。B は照合済みの外部の版。
        fn keep_mine(state: &WindowState, path: &Path, expected: DiskRevision) -> Result<DiskRevision> {
            save_checked(
                state,
                SaveInput {
                    path: path.display().to_string(),
                    content: "mine".into(),
                    has_bom: false,
                    line_ending: LineEnding::Lf,
                    expected_revision: Some(expected),
                    keep_external: true,
                },
            )
        }

        /// 履歴の置き場所を差し替えた state。
        fn with_history(fx: &Fixture, root: PathBuf, limits: Limits) -> WindowState {
            WindowState {
                history: Arc::new(History::new(root, Arc::new(|| T0), limits)),
                ..fx.state.clone()
            }
        }

        /// AC-T-6: 「自分の変更を残す」は、上書きの直前に外部の版 B を external として残してから書く。
        /// B が Quiet の前に書いた内容と同じでも（ふだんの保存なら残さない）、必ず残す。
        #[test]
        fn ac_t_6_keep_mine_records_external_before_overwrite() {
            let fx = Fixture::new("keep-external");
            let note = fx.note("note.md", b"opened");
            fx.save(&note, "# mine");
            fx.tick(1000);
            std::fs::write(&note, b"# B\n").unwrap();
            let b = filesystem::current_revision(&note).unwrap();

            keep_mine(&fx.state, &note, b).unwrap();

            assert_eq!(std::fs::read(&note).unwrap(), b"mine");
            assert!(fx
                .versions(&note)
                .contains(&(Trigger::External, b"# B\n".to_vec())));

            // B が Quiet の最後に書いた内容と同じでも external として残す（重複でも間引かない。AC-S-6）。
            fx.tick(1000);
            let same = filesystem::current_revision(&note).unwrap();
            let before = fx.versions(&note).len();
            keep_mine(&fx.state, &note, same).unwrap();
            let versions = fx.versions(&note);
            assert_eq!(versions.len(), before + 1);
            assert_eq!(versions.last().unwrap(), &(Trigger::External, b"mine".to_vec()));
        }

        /// AC-T-6: 外部の版を履歴に残せなければ、原本を書かずに EXTERNAL_NOT_KEPT を返す。
        /// 履歴の置き場所がファイルで塞がれている（ディレクトリを作れない）ときで再現する。
        #[test]
        fn ac_t_6_external_not_kept_does_not_overwrite() {
            let fx = Fixture::new("keep-external-fail");
            let note = fx.note("note.md", b"# B\n");
            let blocked = fx.base.join("blocked");
            std::fs::write(&blocked, b"not a directory").unwrap();
            let state = with_history(&fx, blocked.join("history"), Limits::DEFAULT);
            let b = filesystem::current_revision(&note).unwrap();

            assert!(matches!(
                keep_mine(&state, &note, b.clone()),
                Err(NativeError::ExternalNotKept { .. })
            ));
            assert_eq!(std::fs::read(&note).unwrap(), b"# B\n");

            // 履歴の置き場所が無い（App Data を決められない）ときも上書きしない。
            let none = WindowState {
                history: Arc::new(History::default()),
                ..fx.state.clone()
            };
            assert!(matches!(
                keep_mine(&none, &note, b),
                Err(NativeError::ExternalNotKept { .. })
            ));
            assert_eq!(std::fs::read(&note).unwrap(), b"# B\n");
        }

        /// AC-T-6: 外部の版が 1 版の上限を超えるときは EXTERNAL_TOO_LARGE を返し、原本を書かない。
        #[test]
        fn ac_t_6_external_too_large_does_not_overwrite() {
            let fx = Fixture::new("keep-external-large");
            let note = fx.note("note.md", b"# large B\n");
            let limits = Limits {
                max_version_bytes: 4,
                ..Limits::DEFAULT
            };
            let state = with_history(&fx, fx.history_root.clone(), limits);
            let b = filesystem::current_revision(&note).unwrap();

            assert!(matches!(
                keep_mine(&state, &note, b),
                Err(NativeError::ExternalTooLarge { .. })
            ));
            assert_eq!(std::fs::read(&note).unwrap(), b"# large B\n");

            // 履歴の置き場所が無くても、上限を超える版は TooLarge（再試行を出さない）にする。
            let huge = vec![b'a'; (Limits::DEFAULT.max_version_bytes + 1) as usize];
            let big = fx.note("big.md", &huge);
            let none = WindowState {
                history: Arc::new(History::default()),
                ..fx.state.clone()
            };
            let b = filesystem::current_revision(&big).unwrap();
            assert!(matches!(
                keep_mine(&none, &big, b),
                Err(NativeError::ExternalTooLarge { .. })
            ));
            assert_eq!(std::fs::read(&big).unwrap(), huge);
        }

        /// AC-T-8: B に対してだけ書く。B のあとに届いた C は、記録も上書きもしない（競合のまま）。
        /// 版を書いている間に C が届いたとき（退避の書き込み中のディスクの再変更）も同じ。
        #[test]
        fn ac_t_8_keep_mine_writes_only_against_b() {
            let fx = Fixture::new("keep-external-b");
            let note = fx.note("note.md", b"# B\n");
            let b = filesystem::current_revision(&note).unwrap();
            std::fs::write(&note, "# C\n").unwrap();

            assert!(matches!(
                keep_mine(&fx.state, &note, b.clone()),
                Err(NativeError::Conflict { .. })
            ));
            assert_eq!(std::fs::read(&note).unwrap(), b"# C\n");
            assert!(fx.versions(&note).is_empty());

            // 照合のあと、B を履歴に書いている瞬間に C が届く。
            std::fs::write(&note, "# B\n").unwrap();
            let racing = note.clone();
            let state = WindowState {
                history: Arc::new(History::new(
                    fx.history_root.clone(),
                    Arc::new(move || {
                        std::fs::write(&racing, "# C\n").unwrap();
                        T0
                    }),
                    Limits::DEFAULT,
                )),
                ..fx.state.clone()
            };
            assert!(matches!(
                keep_mine(&state, &note, b),
                Err(NativeError::Conflict { .. })
            ));
            assert_eq!(std::fs::read(&note).unwrap(), b"# C\n");
            assert_eq!(fx.versions(&note), vec![(Trigger::External, b"# B\n".to_vec())]);
        }

        /// AC-S-1: 保存の成功のあと、最新の版から 10 分以上たっていれば保存した内容を残す。
        #[test]
        fn ac_s_1_saved_content_is_kept_every_ten_minutes() {
            let fx = Fixture::new("after-save");
            let note = fx.note("note.md", b"");
            // 空のファイルを開いて最初に保存すると、開いたときの内容（空）が open として残る。
            fx.save(&note, "a");
            fx.tick(9 * 60 * 1000);
            fx.save(&note, "b");
            fx.tick(60 * 1000);
            fx.save(&note, "c");

            let triggers = fx.versions(&note);
            assert_eq!(
                triggers,
                vec![
                    (Trigger::Open, b"".to_vec()),
                    (Trigger::Save, b"\xef\xbb\xbfc".to_vec())
                ]
            );
        }

        /// AC-S-12: 版を書けなくても原本の保存は止まらない。
        #[test]
        fn ac_s_12_history_failure_does_not_stop_saving() {
            let fx = Fixture::new("failure");
            std::fs::create_dir_all(fx.history_root.parent().unwrap()).unwrap();
            std::fs::write(&fx.history_root, "blocker").unwrap();
            let note = fx.note("note.md", b"opened");

            fx.save(&note, "saved");

            assert_eq!(std::fs::read(&note).unwrap(), b"\xef\xbb\xbfsaved");
            assert_eq!(fx.state.history.last_failure(&note), Some(T0));
        }

        /// AC-S-3 / AC-S-13: Rename の前に最後に保存した内容を残し、履歴を新しいパスへ付け替える。
        #[test]
        fn ac_s_13_rename_keeps_last_save_and_moves_history() {
            let fx = Fixture::new("rename");
            let note = fx.note("old.md", b"opened");
            fx.save(&note, "saved");
            fx.tick(1000);

            let app_data = fx.history_root.parent().unwrap().to_path_buf();
            settings::set_aside_body(&app_data, &note, "退避した原稿 M".into(), None).unwrap();

            let renamed = rename_document_in(
                &fx.state,
                Some(&app_data),
                &note.display().to_string(),
                "new.md".into(),
            )
            .unwrap();
            let to = PathBuf::from(renamed.path);

            assert!(!history::document_dir(&fx.history_root, &note).exists());
            assert_eq!(
                fx.versions(&to),
                vec![
                    (Trigger::Open, b"opened".to_vec()),
                    (Trigger::Leave, b"\xef\xbb\xbfsaved".to_vec())
                ]
            );
            assert_eq!(
                history::owner_of(&history::document_dir(&fx.history_root, &to)).unwrap(),
                to
            );
            assert!(settings::list_discarded(&app_data, &note).is_empty());
            let moved_discarded = settings::list_discarded(&app_data, &to);
            assert_eq!(moved_discarded.len(), 1);
            assert_eq!(moved_discarded[0].2.path, to.display().to_string());
            assert_eq!(moved_discarded[0].2.content, "退避した原稿 M");
        }

        /// AC-S-3: Archive の前に最後に保存した内容を残す。Archive はファイルを動かさないので鍵は変わらない。
        #[test]
        fn ac_s_3_archive_keeps_last_save_under_the_same_key() {
            let fx = Fixture::new("archive");
            fx.state.set_workspace(fx.workspace.clone(), None).unwrap();
            let note = fx.note("a.md", b"opened");
            fx.save(&note, "saved");
            fx.tick(1000);

            crate::commands::workspace::set_archived(fx.state.clone(), vec!["a.md".into()], true)
                .unwrap();

            assert_eq!(
                fx.versions(&note),
                vec![
                    (Trigger::Open, b"opened".to_vec()),
                    (Trigger::Leave, b"\xef\xbb\xbfsaved".to_vec())
                ]
            );
        }
    }

    #[test]
    fn ac_k_3_temp_creation_error_does_not_hide_conflict() {
        let dir = std::env::temp_dir().join(format!("q-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        // 原本名は 233 文字。一時名は時刻と拡張子で NTFS の 255 文字を超える。
        let file = dir.join(format!("{}.md", "x".repeat(230)));
        std::fs::write(&file, b"old").unwrap();
        let path = paths::canonicalize(&file).unwrap();
        let state = WindowState::default();
        state.allow_file(&path);
        // 履歴用の先行読取りを省く自己保存後の経路で、一時ファイルの作成まで進める。
        state.self_writes.record(&path, &filesystem::hash_bytes(b"old"));
        let input = SaveInput {
            keep_external: false,
            path: path.display().to_string(),
            content: "local".into(),
            has_bom: false,
            line_ending: LineEnding::Lf,
            expected_revision: Some(filesystem::current_revision(&path).unwrap()),
        };
        std::fs::write(&file, b"ext").unwrap();
        let result = save_document(state, input);
        assert_eq!(std::fs::read(&file).unwrap(), b"ext");
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(dir).unwrap();
        assert!(
            matches!(result, Err(NativeError::Conflict { .. })),
            "{result:?}"
        );
    }

    /// 1 件の変更通知を watcher の判定に通し、画面へ送るものを返す。
    fn notify_modified(state: &WindowState, path: &Path) -> Vec<FileWatchEvent> {
        let event = notify::Event::new(notify::EventKind::Modify(notify::event::ModifyKind::Any))
            .add_path(path.to_path_buf());
        let event = notify_debouncer_full::DebouncedEvent::new(event, std::time::Instant::now());
        let mut events = Vec::new();
        handle_events(&state.self_writes, vec![event], |payload| events.push(payload));
        events
    }

    /// #78: 自己保存した x.md が監視外で消え、別の文書を x.md に Rename したあと、
    /// 外部で以前の保存内容に書き換わった変更を自己保存と誤認しない。
    #[test]
    fn ac_k_1_rename_target_does_not_inherit_old_self_write() {
        let dir = std::env::temp_dir().join(format!("quiet-rename-target-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let dir = paths::canonicalize(&dir).unwrap();
        let (x, y) = (dir.join("x.md"), dir.join("y.md"));
        let state = WindowState::default();
        state.allow_file(&y);
        std::fs::write(&x, b"A").unwrap();
        state.self_writes.record(&x, &filesystem::hash_bytes(b"A"));
        std::fs::write(&y, b"B").unwrap();
        std::fs::remove_file(&x).unwrap();

        rename_document_in(&state, None, &y.display().to_string(), "x.md".into()).unwrap();
        std::fs::write(&x, b"A").unwrap();
        let events = notify_modified(&state, &x);
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(
            matches!(events.as_slice(), [FileWatchEvent::Changed { .. }]),
            "{events:?}"
        );
    }

    /// #78: 監視が止まっているあいだ（フォルダの切り替え中など）に外部で B になり、Quiet が B を
    /// 読み込みや版の問い合わせで知ったときも、そのあと外部で A に戻った変更を自己保存と誤認しない。
    #[test]
    fn ac_j_15_ac_k_1_reports_return_to_saved_content_after_reading_external_edit() {
        type Learn = fn(WindowState, String) -> String;
        let by_read: Learn = |s, p| read_document(s, p).unwrap().revision.content_hash;
        let by_revision: Learn = |s, p| document_revision(s, p).unwrap().content_hash;

        for (name, learn) in [("read", by_read), ("revision", by_revision)] {
            let path =
                std::env::temp_dir().join(format!("quiet-return-{name}-{}.md", std::process::id()));
            std::fs::write(&path, b"opened").unwrap();
            let path = paths::canonicalize(&path).unwrap();
            let state = WindowState::default();
            state.allow_file(&path);
            let save = || {
                let input = SaveInput {
                    keep_external: false,
                    path: path.display().to_string(),
                    content: "A".into(),
                    has_bom: false,
                    line_ending: LineEnding::Lf,
                    expected_revision: Some(filesystem::current_revision(&path).unwrap()),
                };
                save_document(state.clone(), input).unwrap()
            };
            let learned = || learn(state.clone(), path.display().to_string());
            let notified = || notify_modified(&state, &path);

            let saved = save();
            // 自分の保存した内容を読んでも、自己保存の通知は出さない。
            assert_eq!(learned(), saved.content_hash);
            assert!(notified().is_empty(), "{name}");

            // B は watcher に届かず、読み込みだけが B を知る。
            std::fs::write(&path, b"B").unwrap();
            assert_eq!(learned(), filesystem::hash_bytes(b"B"));

            std::fs::write(&path, b"A").unwrap();
            let events = notified();
            assert!(
                matches!(events.as_slice(), [FileWatchEvent::Changed { revision, .. }]
                    if revision.content_hash == saved.content_hash),
                "{name}: {events:?}"
            );
            // 履歴の判定に使う最後に書いた版は残し、次の自己保存からまた抑制する。
            assert_eq!(
                state.self_writes.last_written(&path).as_ref(),
                Some(&saved.content_hash)
            );
            save();
            assert!(notified().is_empty(), "{name}");
            std::fs::remove_file(&path).unwrap();
        }
    }

    #[test]
    fn saving_a_known_revision_does_not_recreate_a_removed_file() {
        let path = std::env::temp_dir().join(format!("quiet-removed-{}.md", std::process::id()));
        let state = WindowState::default();
        let path = paths::canonicalize(&path).unwrap();
        state.allow_file(&path);
        let input = SaveInput {
            keep_external: false,
            path: path.display().to_string(),
            content: "local".into(),
            has_bom: false,
            line_ending: LineEnding::Lf,
            expected_revision: Some(DiskRevision {
                modified_at: 1,
                size: 0,
                content_hash: filesystem::hash_bytes(b""),
            }),
        };
        assert!(!path.exists());
        let result = save_checked(&state, input);
        if result.is_ok() {
            std::fs::remove_file(&path).unwrap();
        }
        assert!(matches!(result, Err(NativeError::NotFound { .. })));
    }

    #[test]
    fn duplicate_avoids_collision_keeps_original_and_preserves_bom_and_line_endings() {
        let base = std::env::temp_dir().join(format!(
            "quiet-duplicate-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let workspace = base.join("workspace");
        let outside = base.join("outside");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let state = WindowState::default();
        state.set_workspace(paths::canonicalize(&workspace).unwrap(), None).unwrap();

        // CRLF + UTF-8 BOM
        let crlf_bytes: &[u8] = b"\xef\xbb\xbf# Title\r\n\r\nline 1\r\nline 2\r\n";
        let crlf_src = workspace.join("note.md");
        std::fs::write(&crlf_src, crlf_bytes).unwrap();

        let first_copy = PathBuf::from(duplicate_checked(&state, crlf_src.to_str().unwrap()).unwrap());
        assert_eq!(first_copy.file_name().unwrap().to_str().unwrap(), "note copy.md");
        assert_eq!(std::fs::read(&first_copy).unwrap(), crlf_bytes);
        assert_eq!(std::fs::read(&crlf_src).unwrap(), crlf_bytes);

        // 既に同名ファイルがある場合は上書きせず連番で作成する
        let sentinel = b"existing copy content\n";
        std::fs::write(&first_copy, sentinel).unwrap();

        let second_copy = PathBuf::from(duplicate_checked(&state, crlf_src.to_str().unwrap()).unwrap());
        assert_eq!(second_copy.file_name().unwrap().to_str().unwrap(), "note copy 2.md");
        assert_eq!(std::fs::read(&first_copy).unwrap(), sentinel);
        assert_eq!(std::fs::read(&second_copy).unwrap(), crlf_bytes);
        assert_eq!(std::fs::read(&crlf_src).unwrap(), crlf_bytes);

        // LF（BOM なし）
        let lf_bytes: &[u8] = b"# LF Note\nline 1\nline 2\n";
        let lf_src = workspace.join("plain.md");
        std::fs::write(&lf_src, lf_bytes).unwrap();

        let lf_copy = PathBuf::from(duplicate_checked(&state, lf_src.to_str().unwrap()).unwrap());
        assert_eq!(lf_copy.file_name().unwrap().to_str().unwrap(), "plain copy.md");
        assert_eq!(std::fs::read(&lf_copy).unwrap(), lf_bytes);
        assert_eq!(std::fs::read(&lf_src).unwrap(), lf_bytes);

        // Workspace 外は拒否する
        let outside_file = outside.join("other.md");
        std::fs::write(&outside_file, b"# outside\n").unwrap();
        let rejected = duplicate_checked(&state, outside_file.to_str().unwrap());
        assert!(matches!(rejected, Err(NativeError::OutOfScope { .. })));

        let _ = std::fs::remove_dir_all(&base);
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateInput {
    /// 省略時は Workspace root 直下。
    pub directory: Option<String>,
    /// 省略時は `Untitled.md`（U-015）。
    pub filename: Option<String>,
}

/// 新規ノートを作る。名前が衝突していれば連番を付ける（U-015）。
///
/// Archive してもファイル名は解放されないため、ここでの衝突回避は必須（U-005）。
#[tauri::command]
pub fn create_document(state: WindowState, input: CreateInput) -> Result<scan::DocumentSummary> {
    let root = state.root().ok_or_else(|| NativeError::NotFound {
        path: "<no workspace>".to_string(),
    })?;

    let dir = match input.directory {
        Some(d) if !d.is_empty() => {
            let dir = paths::canonicalize(&root.join(d))?;
            paths::ensure_in_scope(Some(&root), &dir)?;
            dir
        }
        _ => root.clone(),
    };

    let requested = input.filename.unwrap_or_else(|| "Untitled.md".to_string());
    paths::validate_filename(&requested)?;

    let (stem, ext) = match requested.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), e.to_string()),
        _ => (requested.clone(), "md".to_string()),
    };

    let mut candidate = dir.join(format!("{stem}.{ext}"));
    let mut n = 2;
    while candidate.exists() {
        candidate = dir.join(format!("{stem} {n}.{ext}"));
        n += 1;
        if n > 9999 {
            return Err(NativeError::AlreadyExists {
                path: candidate.display().to_string(),
            });
        }
    }

    // 空ファイルを作る。開いた時点で本文を書き込まない（principles §5）。
    let revision = atomic::write_atomic(&candidate, b"")?;
    state.self_writes.record(&candidate, &revision.content_hash);

    let filename = candidate
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();

    Ok(scan::DocumentSummary {
        relative_path: candidate
            .strip_prefix(&root)
            .unwrap_or(&candidate)
            .to_string_lossy()
            .replace('\\', "/"),
        path: candidate.display().to_string(),
        title: scan::title_of(&filename),
        filename,
        modified_at: revision.modified_at,
        created_at: std::fs::metadata(&candidate)
            .map(|m| filesystem::created_at(&m))
            .unwrap_or(0),
        size: revision.size,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameResult {
    pub path: String,
    pub relative_path: String,
    pub filename: String,
    pub title: String,
}

/// Rename。Title UI の編集もここを通る（U-006 / U-020）。
#[tauri::command]
pub fn rename_document(
    app: AppHandle,
    state: WindowState,
    from: String,
    to_filename: String,
) -> Result<RenameResult> {
    let app_data = match app_data_dir(&app) {
        Ok(dir) => Some(dir),
        Err(e) => {
            log::warn!("App Data の場所が分からないので退避本文を付け替えられません: {e}");
            None
        }
    };
    rename_document_in(&state, app_data.as_deref(), &from, to_filename)
}

pub(crate) fn rename_document_in(
    state: &WindowState,
    app_data: Option<&Path>,
    from: &str,
    to_filename: String,
) -> Result<RenameResult> {
    let from = paths::canonicalize(Path::new(from))?;
    state.ensure_allowed(&from)?;
    paths::validate_filename(&to_filename)?;

    let dir = from.parent().ok_or_else(|| NativeError::NotFound {
        path: from.display().to_string(),
    })?;
    let to = dir.join(&to_filename);

    if paths::same_path(&from, &to) {
        // 大文字小文字だけの変更は Windows では同一パス扱いになる。
        // rename 自体は通るのでそのまま進める。
    } else if to.exists() {
        return Err(NativeError::AlreadyExists {
            path: to.display().to_string(),
        });
    }

    // 離れる前に最後に保存した内容を残し、Rename のあとで新しいパスの鍵へ付け替える（ADR-037 §1 / §2）。
    state.history.on_leave(&from, &state.self_writes);
    std::fs::rename(&from, &to).map_err(|e| NativeError::from_io(&e, &to))?;
    state.self_writes.forget(&from);
    // 移動先に以前あったファイルの記録を残すと、その内容へ戻す外部変更を自己保存と誤認する（#78）。
    state.self_writes.forget(&to);
    state.history.relocate(&from, &to);
    if let Some(app_data) = app_data {
        if let Err(e) = settings::relocate_discarded(app_data, &from, &to) {
            log::warn!(
                "退避した本文を新しいパスへ付け替えられませんでした（旧い退避は残します）: {} -> {}: {e}",
                from.display(),
                to.display()
            );
        }
    }

    let root = state.root();
    let relative_path = match &root {
        Some(root) => scan::to_relative(root, &to),
        None => to.display().to_string(),
    };

    // archived / pinned / lastOpened は相対パスで持つため、Rename 後もそのまま
    // 参照が保つよう追従させる（ADR-020 §6、2026-09-18 改訂）。失敗してもファイルは
    // 既に rename 済みなので、ここでコマンド自体を失敗させない（タイトルが戻ると
    // ファイル名と表示が食い違う）。
    if let Some(root) = &root {
        if paths::is_inside(root, &from) {
            let from_relative = scan::to_relative(root, &from);
            let mut metadata = settings::load_workspace_metadata(root);
            metadata.relocate(&from_relative, &relative_path);
            if let Err(e) = settings::save_workspace_metadata(root, &metadata) {
                log::warn!("rename 後の workspace metadata 更新に失敗: {e}");
            }
        }
    }

    Ok(RenameResult {
        relative_path,
        path: to.display().to_string(),
        title: scan::title_of(&to_filename),
        filename: to_filename,
    })
}

#[tauri::command]
pub fn duplicate_document(state: WindowState, path: String) -> Result<String> {
    duplicate_checked(&state, &path)
}

fn duplicate_checked(state: &WindowState, path: &str) -> Result<String> {
    let path = paths::canonicalize(Path::new(path))?;
    state.ensure_allowed(&path)?;

    let dir = path.parent().ok_or_else(|| NativeError::NotFound {
        path: path.display().to_string(),
    })?;
    let filename = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let (stem, ext) = match filename.rsplit_once('.') {
        Some((s, e)) => (s.to_string(), e.to_string()),
        None => (filename.clone(), "md".to_string()),
    };

    let mut candidate = dir.join(format!("{stem} copy.{ext}"));
    let mut n = 2;
    while candidate.exists() {
        candidate = dir.join(format!("{stem} copy {n}.{ext}"));
        n += 1;
    }

    std::fs::copy(&path, &candidate).map_err(|e| NativeError::from_io(&e, &candidate))?;
    Ok(candidate.display().to_string())
}

#[tauri::command]
pub fn document_revision(state: WindowState, path: String) -> Result<DiskRevision> {
    let path = paths::canonicalize(Path::new(&path))?;
    state.ensure_allowed(&path)?;
    state.self_writes.read_observed(
        &path,
        || filesystem::current_revision(&path),
        |revision| &revision.content_hash,
    )
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedImage {
    pub path: String,
    /// ノートのフォルダから見た `/` 区切りの相対パス。`![](...)` にそのまま入る。
    pub relative_path: String,
}

/// クリップボードの画像をノートの `assets/` へ保存する（AUTO-050）。
///
/// 保存先はノートの許可（Workspace 内か明示的に開いたファイル）から導く。
/// 名前の衝突はここで連番を付ける。
#[tauri::command]
pub fn save_pasted_image(
    app: AppHandle,
    state: WindowState,
    note_path: String,
    filename: String,
    data_base64: String,
) -> Result<SavedImage> {
    let note = paths::canonicalize(Path::new(&note_path))?;
    state.ensure_allowed(&note)?;
    paths::validate_filename(&filename)?;

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&data_base64)
        .map_err(|e| NativeError::IoError {
            message: format!("invalid image data: {e}"),
        })?;

    let root = state.root();
    let target = assets::pasted_image_target(root.as_deref(), &note, &filename)?;
    atomic::write_atomic(&target.path, &bytes)?;

    // Workspace 外の単体ファイルは親フォルダだけ（非再帰）が asset protocol に許可されている。
    // 新しく作った assets/ も Preview で読めるようにする。
    let inside_workspace = root
        .as_deref()
        .is_some_and(|root| paths::is_inside(root, &target.path));
    if !inside_workspace {
        if let Some(dir) = target.path.parent() {
            app.asset_protocol_scope().allow_directory(dir, false).ok();
        }
    }

    Ok(SavedImage {
        path: target.path.display().to_string(),
        relative_path: target.relative_path,
    })
}

pub(crate) fn app_data_dir(app: &AppHandle) -> Result<PathBuf> {
    app.path().app_data_dir().map_err(|e| NativeError::IoError {
        message: e.to_string(),
    })
}

/// Crash recovery 用の snapshot を書く（U-014）。
///
/// `base` は本文が元にしたディスクの版（#76）。再起動後の保存の照合に使う。
#[tauri::command]
pub fn write_recovery_snapshot(
    app: AppHandle,
    path: String,
    content: String,
    base: Option<DiskRevision>,
) -> Result<()> {
    let dir = app_data_dir(&app)?;
    settings::write_recovery(
        &dir,
        &settings::RecoverySnapshot {
            path,
            content,
            saved_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
            base,
        },
    )
}

/// 正常 save のあとに snapshot を消す。消せなかったら返す（#76。元から無ければ成功）。
#[tauri::command]
pub fn clear_recovery_snapshot(app: AppHandle, path: String) -> Result<()> {
    settings::clear_recovery(&app_data_dir(&app)?, Path::new(&path))
}

/// 開いた文書に残っている snapshot（前回クラッシュしたときの未保存の本文）。
#[tauri::command]
pub fn read_recovery_snapshot(
    app: AppHandle,
    path: String,
) -> Result<Option<settings::RecoverySnapshot>> {
    Ok(settings::read_recovery(&app_data_dir(&app)?, Path::new(&path)))
}

/// ユーザーが破棄を選んだ snapshot を、消さずに退避する（ADR-035）。
#[tauri::command]
pub fn discard_recovery_snapshot(app: AppHandle, path: String) -> Result<()> {
    settings::discard_recovery(&app_data_dir(&app)?, Path::new(&path))
}

/// 原稿の控えを動かさずに、渡された本文を退避する（ADR-040）。
#[tauri::command]
pub fn set_aside_body(
    app: AppHandle,
    path: String,
    content: String,
    base: Option<DiskRevision>,
) -> Result<()> {
    settings::set_aside_body(&app_data_dir(&app)?, Path::new(&path), content, base)
}

/// 未保存原稿とは別に、上書き対象の版を退避する（ADR-035）。
#[tauri::command]
pub fn backup_external_revision(
    app: AppHandle,
    state: WindowState,
    path: String,
    expected: DiskRevision,
) -> Result<()> {
    let path = paths::canonicalize(Path::new(&path))?;
    state.ensure_allowed(&path)?;
    settings::backup_external_revision(&app_data_dir(&app)?, &path, expected)
}

#[tauri::command]
pub fn list_recovery_snapshots(app: AppHandle) -> Result<Vec<settings::RecoverySnapshot>> {
    Ok(settings::list_recovery(&app_data_dir(&app)?))
}
