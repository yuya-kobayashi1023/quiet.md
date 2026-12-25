//! Atomic save.
//!
//! `domain/file-lifecycle.md` §5:
//! serialize → temp file write → flush → 版照合 → atomic replace → revision 更新。
//! 既存ファイルへ直接途中まで書かない。

use crate::errors::{NativeError, Result};
use crate::filesystem::{epoch_millis, hash_bytes, DiskRevision};
use std::io::Write;
use std::path::{Path, PathBuf};

static TEMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn temp_path_for(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "document".to_string());
    // 同じディレクトリへ置く。別ボリュームだと rename が atomic にならないため。
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    path.with_file_name(format!(".{name}.{nanos}.tmp"))
}

fn unique_temp_path_for(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "document".to_string());
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TEMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    path.with_file_name(format!(".{name}.{}.{nanos}.{seq}.tmp", std::process::id()))
}

/// 一時ファイルへ書いて同期し、既存ファイルを置換せずに新しいパスへ原子的に確定する。
///
/// 採番の直後に別の書き手が同名ファイルを置いた場合でも上書きせず `AlreadyExists` を返す。
/// 確定後に `metadata` を読み直さないため、確定済みなのにエラー扱いになる窓を作らない。
pub fn write_atomic_new(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.exists() {
            std::fs::create_dir_all(parent).map_err(|e| NativeError::from_io(&e, parent))?;
        }
    }

    let tmp = unique_temp_path_for(path);
    let temp = std::fs::File::create_new(&tmp);
    let created_temp = temp.is_ok();
    let written = temp.and_then(|mut file| {
        file.write_all(bytes)?;
        file.sync_all()
    });
    if let Err(e) = written {
        if created_temp {
            let _ = std::fs::remove_file(&tmp);
        }
        return Err(NativeError::from_io(&e, &tmp));
    }

    match std::fs::hard_link(&tmp, path) {
        Ok(()) => {
            let _ = std::fs::remove_file(&tmp);
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::Unsupported => {
            let _ = std::fs::remove_file(&tmp);
            let mut file =
                std::fs::File::create_new(path).map_err(|err| NativeError::from_io(&err, path))?;
            if let Err(err) = file.write_all(bytes).and_then(|()| file.sync_all()) {
                drop(file);
                let _ = std::fs::remove_file(path);
                return Err(NativeError::from_io(&err, path));
            }
            Ok(())
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(NativeError::from_io(&e, path))
        }
    }
}

/// 一時ファイルへ書いてから差し替える。
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<DiskRevision> {
    write_atomic_checked(path, bytes, None)
}

/// 既存文書では一時ファイルの同期後に期待版を照合する。
pub fn write_atomic_checked(
    path: &Path,
    bytes: &[u8],
    expected: Option<&DiskRevision>,
) -> Result<DiskRevision> {
    write_with_sync(
        path,
        bytes,
        expected,
        temp_path_for(path),
        std::fs::File::sync_all,
    )
}

fn write_with_sync(
    path: &Path,
    bytes: &[u8],
    expected: Option<&DiskRevision>,
    tmp: PathBuf,
    sync: impl FnOnce(&std::fs::File) -> std::io::Result<()>,
) -> Result<DiskRevision> {
    if let Some(parent) = path.parent().filter(|_| expected.is_none()) {
        if !parent.exists() {
            std::fs::create_dir_all(parent).map_err(|e| NativeError::from_io(&e, parent))?;
        }
    }

    // rename 後のファイルは一時ファイルの作成時刻を持つ（NTFS で確認済み）。
    // 上書き前に控えておき、差し替え後に書き戻す（ADR-019 §3）。
    let created = match std::fs::metadata(path) {
        Ok(meta) => meta.created().ok(),
        Err(e) if expected.is_some() => return Err(NativeError::from_io(&e, path)),
        Err(_) => None,
    };

    // 同名の一時ファイルがあれば触らない。後始末は自分で作成できた場合だけ。
    let temp = std::fs::File::create_new(&tmp);
    let created_temp = temp.is_ok();
    let written = temp.and_then(|mut file| {
        file.write_all(bytes)?;
        sync(&file)
    });

    let result = (|| {
        // 一時ファイルの作成・書込み・同期が失敗しても、原本の競合・削除を優先する。
        // U-028。最後の読取りと rename は不可分ではなく、その間の外部変更は防げない。
        if let Some(expected) = expected {
            if !super::matches_revision(path, expected)? {
                return Err(NativeError::Conflict {
                    path: path.display().to_string(),
                });
            }
        }
        written.map_err(|e| NativeError::from_io(&e, &tmp))?;
        std::fs::rename(&tmp, path).map_err(|e| NativeError::from_io(&e, path))
    })();
    if let Err(e) = result {
        if created_temp {
            let _ = std::fs::remove_file(&tmp);
        }
        return Err(e);
    }

    if let Some(created) = created {
        restore_created(path, created);
    }

    let meta = std::fs::metadata(path).map_err(|e| NativeError::from_io(&e, path))?;
    Ok(DiskRevision {
        modified_at: epoch_millis(meta.modified()),
        size: meta.len(),
        content_hash: hash_bytes(bytes),
    })
}

/// 作成時刻は並び順のための情報でしかないので、失敗しても保存は成功させる。
#[cfg(any(windows, target_os = "macos"))]
fn restore_created(path: &Path, created: std::time::SystemTime) {
    #[cfg(target_os = "macos")]
    use std::os::macos::fs::FileTimesExt;
    #[cfg(windows)]
    use std::os::windows::fs::FileTimesExt;

    let times = std::fs::FileTimes::new().set_created(created);
    let _ = std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .and_then(|file| file.set_times(times));
}

/// birthtime を書き戻せない OS では何もしない。
#[cfg(not(any(windows, target_os = "macos")))]
fn restore_created(_path: &Path, _created: std::time::SystemTime) {}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("quiet-md-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn writes_new_file() {
        let dir = temp_dir("atomic-new");
        let path = dir.join("a.md");
        let rev = write_atomic(&path, b"hello").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"hello");
        assert_eq!(rev.size, 5);
    }

    #[test]
    fn overwrites_existing_file() {
        let dir = temp_dir("atomic-overwrite");
        let path = dir.join("a.md");
        std::fs::write(&path, b"old content here").unwrap();
        write_atomic(&path, b"new").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn keeps_creation_time_across_overwrite() {
        let dir = temp_dir("atomic-created");
        let path = dir.join("a.md");
        write_atomic(&path, b"first").unwrap();
        let created = std::fs::metadata(&path).unwrap().created().unwrap();

        std::thread::sleep(std::time::Duration::from_millis(50));
        write_atomic(&path, b"second").unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), b"second");
        assert_eq!(std::fs::metadata(&path).unwrap().created().unwrap(), created);
    }

    #[test]
    fn leaves_no_temp_file_behind() {
        let dir = temp_dir("atomic-clean");
        let path = dir.join("a.md");
        write_atomic(&path, b"x").unwrap();
        assert_no_temp(&dir);
    }

    #[test]
    fn write_atomic_new_refuses_to_overwrite_existing_file() {
        let dir = temp_dir("atomic-new-no-overwrite");
        let path = dir.join("a.json");
        write_atomic_new(&path, b"first").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        assert_no_temp(&dir);

        let err = write_atomic_new(&path, b"second");
        assert!(matches!(err, Err(NativeError::AlreadyExists { .. })), "{err:?}");
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        assert_no_temp(&dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn assert_no_temp(dir: &Path) {
        let leftovers: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp file left behind");
    }

    #[test]
    fn ac_k_3_preserves_external_edit_during_sync() {
        let dir = temp_dir("atomic-edit");
        let path = dir.join("a.md");
        std::fs::write(&path, b"old").unwrap();
        let expected = crate::filesystem::current_revision(&path).unwrap();
        let result = write_with_sync(
            &path,
            b"local",
            Some(&expected),
            temp_path_for(&path),
            |file| {
                file.sync_all()?;
                std::fs::write(&path, b"ext")
            },
        );
        assert!(matches!(result, Err(NativeError::Conflict { .. })));
        assert_eq!(std::fs::read(&path).unwrap(), b"ext");
        assert_no_temp(&dir);
    }

    #[test]
    fn ac_k_5_preserves_external_deletion_during_sync() {
        let dir = temp_dir("atomic-delete");
        let path = dir.join("a.md");
        std::fs::write(&path, b"old").unwrap();
        let expected = crate::filesystem::current_revision(&path).unwrap();
        let result = write_with_sync(
            &path,
            b"local",
            Some(&expected),
            temp_path_for(&path),
            |file| {
                file.sync_all()?;
                std::fs::remove_file(&path)
            },
        );
        assert!(matches!(result, Err(NativeError::NotFound { .. })));
        assert!(!path.try_exists().unwrap());
        assert_no_temp(&dir);
    }

    #[test]
    fn ac_j_5_sync_failure_preserves_original_and_cleans_temp() {
        let dir = temp_dir("atomic-sync-error");
        let path = dir.join("a.md");
        std::fs::write(&path, b"original").unwrap();
        let expected = crate::filesystem::current_revision(&path).unwrap();
        let save = || {
            write_with_sync(
                &path,
                b"local",
                Some(&expected),
                temp_path_for(&path),
                |_| Err(std::io::Error::other("sync failed")),
            )
        };
        let result = save();
        assert!(matches!(result, Err(NativeError::IoError { .. })));
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_no_temp(&dir);

        std::fs::write(&path, b"external").unwrap();
        assert!(matches!(save(), Err(NativeError::Conflict { .. })));
        assert_eq!(std::fs::read(&path).unwrap(), b"external");
        assert_no_temp(&dir);

        let result = write_with_sync(
            &path,
            b"local",
            Some(&expected),
            temp_path_for(&path),
            |_| {
                std::fs::remove_file(&path)?;
                Err(std::io::Error::other("sync failed"))
            },
        );
        assert!(matches!(result, Err(NativeError::NotFound { .. })));
        assert!(!path.try_exists().unwrap());
        assert_no_temp(&dir);
    }

    #[test]
    fn ac_j_5_temp_collision_preserves_both_files() {
        let dir = temp_dir("atomic-collision");
        let path = dir.join("a.md");
        let tmp = temp_path_for(&path);
        std::fs::write(&path, b"original").unwrap();
        std::fs::write(&tmp, b"other save").unwrap();
        let expected = crate::filesystem::current_revision(&path).unwrap();
        let save = |revision| {
            write_with_sync(
                &path,
                b"local",
                revision,
                tmp.clone(),
                std::fs::File::sync_all,
            )
        };
        assert!(matches!(save(None), Err(NativeError::AlreadyExists { .. })));
        assert!(matches!(
            save(Some(&expected)),
            Err(NativeError::AlreadyExists { .. })
        ));
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_eq!(std::fs::read(&tmp).unwrap(), b"other save");

        std::fs::write(&path, b"external").unwrap();
        assert!(matches!(
            save(Some(&expected)),
            Err(NativeError::Conflict { .. })
        ));
        assert_eq!(std::fs::read(&path).unwrap(), b"external");
        assert_eq!(std::fs::read(&tmp).unwrap(), b"other save");
    }

    #[test]
    fn ac_j_5_failed_rename_preserves_target_and_cleans_temp() {
        let dir = temp_dir("atomic-rename-error");
        let path = dir.join("a.md");
        std::fs::create_dir(&path).unwrap();
        let marker = path.join("original.md");
        std::fs::write(&marker, b"original").unwrap();
        assert!(write_atomic(&path, b"local").is_err());
        assert_eq!(std::fs::read(marker).unwrap(), b"original");
        assert_no_temp(&dir);
    }

    /// 照合は通るが、他のアプリが削除・置換を許さずに開いているので rename だけが失敗する（#77）。
    #[cfg(windows)]
    #[test]
    fn ac_j_5_checked_rename_failure_preserves_original_and_cleans_temp() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;

        let dir = temp_dir("atomic-locked");
        let path = dir.join("a.md");
        std::fs::write(&path, b"original").unwrap();
        let expected = crate::filesystem::current_revision(&path).unwrap();
        let mut holder = None;
        let result = write_with_sync(
            &path,
            b"local",
            Some(&expected),
            temp_path_for(&path),
            |file| {
                file.sync_all()?;
                holder = Some(
                    std::fs::OpenOptions::new()
                        .read(true)
                        .share_mode(FILE_SHARE_READ)
                        .open(&path)?,
                );
                Ok(())
            },
        );
        assert!(holder.is_some());
        assert!(
            matches!(result, Err(NativeError::PermissionDenied { .. })),
            "{result:?}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_no_temp(&dir);

        // 相手が閉じたら、同じ版に対する再試行で保存できる。
        drop(holder);
        write_atomic_checked(&path, b"local", Some(&expected)).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"local");
        assert_no_temp(&dir);
    }
}
