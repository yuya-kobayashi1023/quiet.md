//! 変更履歴の一覧・読み込み・「戻す」前の記録（ADR-037 §4）。
//!
//! 履歴と退避（`recovery/discarded/`）は読むだけで、増やすのは `restore` の版だけ。原本には書かない。
//! 版が多いと読み込みに時間がかかるので、どれも UI thread の外で動かす（`command(async)`）。

use crate::commands::document::app_data_dir;
use crate::commands::WindowState;
use crate::errors::{NativeError, Result};
use crate::filesystem::{self, paths, DiskRevision, LineEnding};
use crate::history::{self, Trigger};
use crate::settings;
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

/// 一覧の 1 行。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    /// ファイル名。読むときは、この文書の一覧にある名前だけを受け付ける。
    pub id: String,
    /// 残した時刻（epoch ms）。
    pub at: u64,
    pub trigger: EntryTrigger,
    /// 本文のバイト数。
    pub size: u64,
}

/// 版のきっかけ。`discarded` は履歴の版ではなく、破棄を選んだ本文の退避（ADR-035）。
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum EntryTrigger {
    Version(Trigger),
    Discarded(DiscardedTag),
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DiscardedTag {
    Discarded,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryList {
    /// 新しい順。
    pub entries: Vec<HistoryEntry>,
    /// 残せなかった版があるか（この起動の間。ADR-037 §6）。
    pub incomplete: bool,
}

/// 1 版の本文。メモリ上の本文と同じ形（LF・BOM なし）。
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryContent {
    pub content: String,
    /// 版の BOM の有無。退避した本文のように、元の値が分からないときは None（今の文書の値のままにする）。
    pub has_bom: Option<bool>,
    pub line_ending: Option<LineEnding>,
    /// CRLF と LF が混ざった版か。1 つの改行コードでは元のバイト列に戻せないので、全体は戻さない（AUTO-140）。
    pub mixed_line_endings: bool,
}

#[tauri::command(async)]
pub fn list_history(app: AppHandle, state: WindowState, path: String) -> Result<HistoryList> {
    let path = allowed(&state, &path)?;
    Ok(list(&state, &app_data_dir(&app)?, &path))
}

#[tauri::command(async)]
pub fn read_history_version(
    app: AppHandle,
    state: WindowState,
    path: String,
    id: String,
) -> Result<HistoryContent> {
    let path = allowed(&state, &path)?;
    read(&state, &app_data_dir(&app)?, &path, &id)
}

/// 「戻す」の前に、ディスクの今の内容を `restore` の版として残す。残せなければエラーを返し、呼び出し元は戻さない。
#[tauri::command(async)]
pub fn keep_restore_version(
    state: WindowState,
    path: String,
    expected: DiskRevision,
) -> Result<()> {
    keep_restore(&state, &allowed(&state, &path)?, &expected)
}

fn allowed(state: &WindowState, path: &str) -> Result<PathBuf> {
    let path = paths::canonicalize(Path::new(path))?;
    state.ensure_allowed(&path)?;
    Ok(path)
}

fn file_id(file: &Path) -> Option<String> {
    Some(file.file_name()?.to_str()?.to_string())
}

fn versions(state: &WindowState, doc: &Path) -> Vec<history::Version> {
    state
        .history
        .root()
        .map(|root| history::list_versions(&history::document_dir(&root, doc)))
        .unwrap_or_default()
}

fn list(state: &WindowState, app_data: &Path, doc: &Path) -> HistoryList {
    let mut entries: Vec<HistoryEntry> = versions(state, doc)
        .iter()
        // 読めない版は一覧から外すだけで、ほかの版にも原本にも触れない（AC-S-12）。
        .filter(|v| history::read_version(v).is_some_and(|b| std::str::from_utf8(&b).is_ok()))
        .filter_map(|v| {
            Some(HistoryEntry {
                id: file_id(&v.file)?,
                at: v.at,
                trigger: EntryTrigger::Version(v.trigger),
                size: v.size,
            })
        })
        .collect();
    entries.extend(
        settings::list_discarded(app_data, doc)
            .into_iter()
            .filter_map(|(file, at, snapshot)| {
                Some(HistoryEntry {
                    id: file_id(&file)?,
                    at,
                    trigger: EntryTrigger::Discarded(DiscardedTag::Discarded),
                    size: snapshot.content.len() as u64,
                })
            }),
    );
    entries.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| b.id.cmp(&a.id)));
    HistoryList {
        entries,
        incomplete: state.history.last_failure(doc).is_some(),
    }
}

fn read(state: &WindowState, app_data: &Path, doc: &Path, id: &str) -> Result<HistoryContent> {
    let not_found = || NativeError::NotFound {
        path: doc.display().to_string(),
    };
    // id をパスに組み立てず、この文書の一覧から同じ名前のものを探す（App Data の外を読ませない）。
    if let Some(version) = versions(state, doc)
        .iter()
        .find(|v| file_id(&v.file).as_deref() == Some(id))
    {
        let bytes = history::read_version(version).ok_or_else(not_found)?;
        let text = filesystem::decode(&bytes).ok_or_else(not_found)?;
        return Ok(HistoryContent {
            content: text.content,
            has_bom: Some(text.has_bom),
            line_ending: Some(text.line_ending),
            mixed_line_endings: filesystem::has_mixed_line_endings(&bytes),
        });
    }
    let (_, _, snapshot) = settings::list_discarded(app_data, doc)
        .into_iter()
        .find(|(file, _, _)| file_id(file).as_deref() == Some(id))
        .ok_or_else(not_found)?;
    let text = filesystem::decode(snapshot.content.as_bytes()).ok_or_else(not_found)?;
    // 退避した本文の多くはメモリ上の形（LF・BOM なし）で、元の値は残っていない。
    // 印が本文に残っているとき（外部の版をそのまま退避したもの）だけ、その値を使う（AUTO-140）。
    Ok(HistoryContent {
        content: text.content,
        has_bom: text.has_bom.then_some(true),
        line_ending: (text.line_ending == LineEnding::Crlf).then_some(LineEnding::Crlf),
        mixed_line_endings: filesystem::has_mixed_line_endings(snapshot.content.as_bytes()),
    })
}

fn keep_restore(state: &WindowState, doc: &Path, expected: &DiskRevision) -> Result<()> {
    let current = std::fs::read(doc).map_err(|e| NativeError::from_io(&e, doc))?;
    if filesystem::hash_bytes(&current) != expected.content_hash {
        return Err(NativeError::Conflict {
            path: doc.display().to_string(),
        });
    }
    if state.history.keep_restore(doc, &current) {
        Ok(())
    } else {
        Err(NativeError::IoError {
            message: format!("history version not kept: {}", doc.display()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::{History, Limits, HISTORY_DIR};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    const T0: u64 = 1_800_000_000_000;

    struct Fixture {
        base: PathBuf,
        app_data: PathBuf,
        doc: PathBuf,
        now: Arc<AtomicU64>,
        state: WindowState,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let base = std::env::temp_dir().join(format!(
                "quiet-history-command-{name}-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&base);
            let app_data = base.join("appdata");
            std::fs::create_dir_all(&app_data).unwrap();
            let note = base.join("a.md");
            std::fs::write(&note, "今の内容\n").unwrap();
            let doc = paths::canonicalize(&note).unwrap();
            let now = Arc::new(AtomicU64::new(T0));
            let read = Arc::clone(&now);
            let state = WindowState {
                history: Arc::new(History::new(
                    app_data.join(HISTORY_DIR),
                    Arc::new(move || read.load(Ordering::SeqCst)),
                    Limits::DEFAULT,
                )),
                ..WindowState::default()
            };
            state.allow_file(&doc);
            Self {
                base,
                app_data,
                doc,
                now,
                state,
            }
        }

        fn keep(&self, at: u64, bytes: &[u8]) {
            self.now.store(at, Ordering::SeqCst);
            self.state.history.keep_external(&self.doc, bytes).unwrap();
        }

        fn list(&self) -> HistoryList {
            list(&self.state, &self.app_data, &self.doc)
        }

        fn read(&self, id: &str) -> Result<HistoryContent> {
            read(&self.state, &self.app_data, &self.doc, id)
        }

        fn revision(&self) -> DiskRevision {
            filesystem::current_revision(&self.doc).unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            self.state.history.wait_for_maintenance();
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    /// AC-S-7 / AC-T-7: 版と破棄した本文の退避を、新しい順に 1 つの一覧で返し、どちらも読める。
    #[test]
    fn ac_s_7_versions_and_discarded_bodies_are_listed_newest_first() {
        let f = Fixture::new("list");
        f.keep(T0, "\u{feff}一\r\n二".as_bytes());
        f.keep(T0 + 1000, b"later");
        settings::set_aside_body(&f.app_data, &f.doc, "破棄した本文".into(), None).unwrap();
        // 別の文書の退避は並ばない。
        let other = f.doc.with_file_name("b.md");
        settings::set_aside_body(&f.app_data, &other, "別の文書".into(), None).unwrap();

        let listed = f.list();
        // 退避の時刻は実時計で、T0（2027 年）より前か後かに依存しない形で順序を確かめる。
        assert!(listed.entries.windows(2).all(|w| w[0].at >= w[1].at));
        assert_eq!(listed.entries.len(), 3);
        assert!(!listed.incomplete);
        let find = |text: &str| {
            listed
                .entries
                .iter()
                .find(|e| f.read(&e.id).unwrap().content == text)
                .unwrap()
        };
        assert_eq!(
            find("later").trigger,
            EntryTrigger::Version(Trigger::External)
        );
        let discarded = find("破棄した本文");
        assert_eq!(
            serde_json::to_value(discarded).unwrap()["trigger"],
            "discarded"
        );
        // 元の BOM・改行が分からない退避は、値を作らない。
        assert_eq!(f.read(&discarded.id).unwrap().has_bom, None);
        assert_eq!(f.read(&discarded.id).unwrap().line_ending, None);
    }

    /// AC-S-5: 版の BOM と改行コードを本文と分けて返す。
    #[test]
    fn ac_s_5_reading_a_version_returns_its_bom_and_line_ending() {
        let f = Fixture::new("read");
        f.keep(T0, "\u{feff}一\r\n二".as_bytes());
        let id = f.list().entries[0].id.clone();
        assert_eq!(
            f.read(&id).unwrap(),
            HistoryContent {
                content: "一\n二".into(),
                has_bom: Some(true),
                line_ending: Some(LineEnding::Crlf),
                mixed_line_endings: false,
            }
        );
        // BOM・CRLF のまま退避した外部の版も、その値で読む。
        settings::set_aside_body(&f.app_data, &f.doc, "\u{feff}外\r\n".into(), None).unwrap();
        let discarded = settings::list_discarded(&f.app_data, &f.doc);
        let read = f.read(&file_id(&discarded[0].0).unwrap()).unwrap();
        assert_eq!(read.content, "外\n");
        assert_eq!(read.has_bom, Some(true));
        assert_eq!(read.line_ending, Some(LineEnding::Crlf));
    }

    /// AC-S-5: CRLF と LF が混ざった版は、その印を付けて返す（全体を戻すと元のバイト列にならないため）。
    #[test]
    fn ac_s_5_a_version_with_mixed_line_endings_is_marked() {
        let f = Fixture::new("mixed");
        f.keep(T0, "\u{feff}a\r\nb\n".as_bytes());
        f.keep(T0 + 1000, b"a\r\nb\r\n");
        let entries = f.list().entries;
        let mixed = f.read(&entries[1].id).unwrap();
        assert_eq!(mixed.content, "a\nb\n");
        assert!(mixed.mixed_line_endings);
        assert!(!f.read(&entries[0].id).unwrap().mixed_line_endings);
        assert!(!filesystem::has_mixed_line_endings(b"a\nb\n"));
    }

    /// AC-S-12: 壊れた版・UTF-8 でない版は一覧から外れ、ほかの版は読める。一覧に無い名前は読ませない。
    #[test]
    fn ac_s_12_unreadable_versions_are_left_out_and_ids_cannot_leave_the_document() {
        let f = Fixture::new("broken");
        f.keep(T0, b"good");
        f.keep(T0 + 1000, b"broken");
        f.keep(T0 + 2000, &[0xff, 0xfe]);
        let broken = versions(&f.state, &f.doc)[1].file.clone();
        std::fs::write(&broken, b"changed").unwrap();

        let listed = f.list();
        assert_eq!(listed.entries.len(), 1);
        assert_eq!(f.read(&listed.entries[0].id).unwrap().content, "good");
        assert!(f.read(&file_id(&broken).unwrap()).is_err());
        assert!(f.read("../../../a.md").is_err());
        assert!(f.read(f.doc.to_str().unwrap()).is_err());
        assert_eq!(std::fs::read(&broken).unwrap(), b"changed");
    }

    /// AC-S-9: 戻す前に、ディスクの今の内容を最新の版と同じでも restore として残す。
    #[test]
    fn ac_s_9_restore_keeps_the_current_content_even_when_duplicate() {
        let f = Fixture::new("restore");
        f.keep(T0, "今の内容\n".as_bytes());
        f.now.store(T0 + 1000, Ordering::SeqCst);
        keep_restore(&f.state, &f.doc, &f.revision()).unwrap();

        let listed = f.list();
        assert_eq!(listed.entries.len(), 2);
        assert_eq!(
            listed.entries[0].trigger,
            EntryTrigger::Version(Trigger::Restore)
        );
        assert_eq!(std::fs::read(&f.doc).unwrap(), "今の内容\n".as_bytes());
    }

    /// AC-S-9 / AC-S-12: 残せない・ディスクが変わっていたらエラーを返し、失敗は一覧に出る。
    #[test]
    fn ac_s_9_restore_fails_when_the_current_content_cannot_be_kept() {
        let f = Fixture::new("restore-failure");
        let revision = f.revision();
        std::fs::write(f.app_data.join(HISTORY_DIR), "blocker").unwrap();
        assert!(keep_restore(&f.state, &f.doc, &revision).is_err());
        assert!(f.list().incomplete);

        std::fs::write(&f.doc, "外で変わった").unwrap();
        assert!(matches!(
            keep_restore(&f.state, &f.doc, &revision),
            Err(NativeError::Conflict { .. })
        ));
        assert_eq!(std::fs::read_to_string(&f.doc).unwrap(), "外で変わった");
    }

    /// AC-S-13 / AC-T-7: Rename 後も set_aside_body / discard_recovery / backup_external_revision で
    /// 退避した本文が新パスの変更履歴一覧から取得でき、旧パスの一覧からは外れる（#138）。
    #[test]
    fn ac_s_13_ac_t_7_rename_keeps_discarded_stashes_readable_via_history() {
        let f = Fixture::new("rename-discarded");
        settings::set_aside_body(&f.app_data, &f.doc, "退避原稿 M".into(), None).unwrap();
        settings::write_recovery(
            &f.app_data,
            &settings::RecoverySnapshot {
                path: f.doc.display().to_string(),
                content: "破棄した控え".into(),
                saved_at: T0,
                base: None,
            },
        )
        .unwrap();
        settings::discard_recovery(&f.app_data, &f.doc).unwrap();
        std::fs::write(&f.doc, "\u{feff}外部版\r\n").unwrap();
        let ext_rev = filesystem::current_revision(&f.doc).unwrap();
        settings::backup_external_revision(&f.app_data, &f.doc, ext_rev).unwrap();

        assert_eq!(f.list().entries.len(), 3);

        let renamed = crate::commands::document::rename_document_in(
            &f.state,
            Some(&f.app_data),
            &f.doc.display().to_string(),
            "renamed-history.md".into(),
        )
        .unwrap();
        let to = PathBuf::from(&renamed.path);
        f.state.allow_file(&to);

        assert!(list(&f.state, &f.app_data, &f.doc).entries.is_empty());

        let after = list(&f.state, &f.app_data, &to);
        assert_eq!(after.entries.len(), 3);
        let mut contents: Vec<String> = after
            .entries
            .iter()
            .map(|e| {
                assert_eq!(e.trigger, EntryTrigger::Discarded(DiscardedTag::Discarded));
                read(&f.state, &f.app_data, &to, &e.id).unwrap().content
            })
            .collect();
        contents.sort();
        assert_eq!(contents, vec!["外部版\n", "破棄した控え", "退避原稿 M"]);

        // 外部版退避の BOM・CRLF 属性も保たれる。
        let ext_entry = after
            .entries
            .iter()
            .find(|e| read(&f.state, &f.app_data, &to, &e.id).unwrap().content == "外部版\n")
            .unwrap();
        let ext_read = read(&f.state, &f.app_data, &to, &ext_entry.id).unwrap();
        assert_eq!(ext_read.has_bom, Some(true));
        assert_eq!(ext_read.line_ending, Some(LineEnding::Crlf));
    }
}
