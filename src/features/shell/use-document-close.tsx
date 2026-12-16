import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { DocumentSession } from "@/domain/document/types";
import { documentService } from "@/services/document-service";
import * as native from "@/services/native-bridge";
import { settingsService } from "@/services/settings-service";
import { workspaceService } from "@/services/workspace-service";
import "./close-dialog.css";

interface Prompt {
  session: DocumentSession;
  resolve: (leave: boolean) => void;
}

export async function saveCopy(session: DocumentSession) {
  return native.saveMarkdownCopy({
    path: session.path,
    content: session.text,
    lineEnding: session.lineEnding,
    hasBom: session.hasBom,
  });
}

/** 保存失敗時だけ表示。キャンセルと Escape は本文をそのまま残す。 */
function CloseDialog({ session, resolve }: Prompt) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      if (await saveCopy(session)) resolve(true);
    } catch (e) {
      setError(e instanceof native.NativeError ? e.message : "コピーを保存できませんでした。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      className="close-dialog"
      aria-labelledby="close-title"
      aria-describedby="close-message"
      onKeyDown={(e) => e.stopPropagation()}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) resolve(false);
      }}
    >
      <h2 id="close-title">「{session.filename}」を保存できません</h2>
      <p id="close-message">
        {session.problem?.message} このまま閉じると、手元の変更は失われます。
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="close-actions">
        <button disabled={busy} onClick={() => resolve(false)}>
          キャンセル
        </button>
        <button disabled={busy} className="discard" onClick={() => resolve(true)}>
          破棄して閉じる
        </button>
        <button disabled={busy} onClick={() => void save()}>
          名前を付けて保存…
        </button>
      </div>
    </dialog>
  );
}

export function useDocumentClose(
  cursor: RefObject<{ line: number; column: number }>,
  showToast: (message: string) => void,
) {
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const closing = useRef(false);

  const closeDocument = useCallback(async (): Promise<boolean> => {
    if (closing.current) return false;
    closing.current = true;
    try {
      const path = documentService.session?.path;
      if (path) settingsService.rememberPosition(path, cursor.current);
      await settingsService.flush();
      if (!(await documentService.close())) {
        const session = documentService.session;
        if (!session?.problem || session.saveState === "recovered") return false;
        const leave = await new Promise<boolean>((resolve) => setPrompt({ session, resolve }));
        setPrompt(null);
        if (!leave) return false;
        if (!(await documentService.close(session))) {
          showToast("変更を退避できなかったため、ノートを開いたままにしました");
          return false;
        }
      }
      workspaceService.setActive(null);
      return !documentService.session;
    } finally {
      closing.current = false;
    }
  }, [cursor, showToast]);

  useEffect(() => {
    const listener = native.onWindowClose(closeDocument);
    void listener.catch(() => showToast("終了時の保存確認を開始できませんでした"));
    return () => {
      void listener.then((off) => off()).catch(() => {});
    };
  }, [closeDocument, showToast]);

  return { closeDocument, closeDialog: prompt && <CloseDialog {...prompt} /> };
}
