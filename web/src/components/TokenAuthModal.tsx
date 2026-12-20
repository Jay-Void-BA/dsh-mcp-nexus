import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { useI18n } from "../i18n";
import type { TokenAuthModalProps } from "./types";

/**
 * Accessible Bearer-token dialog (P0-7).
 *
 * The token lives in component state only for the duration of the submit and is
 * handed to `onSubmit`, which persists it in `sessionStorage`. The field is a
 * masked password input, is never echoed, logged, or placed in the URL.
 */
export function TokenAuthModal({
  open,
  auth,
  onSubmit,
  onClear,
  onClose,
  errorMessage,
  className,
}: TokenAuthModalProps) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const titleId = useId();
  const bodyId = useId();
  const noteId = useId();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [submitFailed, setSubmitFailed] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
      const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
      return () => window.cancelAnimationFrame(frame);
    }
    if (dialog.open) dialog.close();
    return undefined;
  }, [open]);

  useEffect(() => {
    if (open) return;
    setToken("");
    setBusy(false);
    setClearing(false);
    setSubmitFailed(false);
  }, [open]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = token.trim();
    if (busy || value.length === 0) return;
    setBusy(true);
    setSubmitFailed(false);
    try {
      await onSubmit(value);
    } catch {
      setSubmitFailed(true);
    } finally {
      // Drop the plaintext immediately after the attempt, success or not.
      setToken("");
      setBusy(false);
    }
  };

  const clearStored = async () => {
    if (clearing || !onClear) return;
    setClearing(true);
    try {
      await onClear();
      setToken("");
    } finally {
      setClearing(false);
    }
  };

  const showError =
    submitFailed ||
    (auth.unauthorized && typeof errorMessage === "string" && errorMessage.length > 0);
  const errorText = submitFailed ? t("auth.invalid") : errorMessage;

  return (
    <dialog
      ref={dialogRef}
      className={className ? `dsn-auth ${className}` : "dsn-auth"}
      aria-labelledby={titleId}
      aria-describedby={`${bodyId} ${noteId}`}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose?.();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose?.();
      }}
    >
      <h2 className="dsn-auth__title" id={titleId}>
        {t("auth.title")}
      </h2>
      <p className="dsn-auth__body" id={bodyId}>
        {auth.unauthorized ? t("auth.unauthorizedTitle") : t("auth.requiredDetail")}
      </p>
      <p className="dsn-auth__detail">
        {auth.unauthorized ? t("auth.unauthorizedBody") : t("auth.tokenStored")}
      </p>

      <form className="dsn-auth__form" onSubmit={submit}>
        <label className="dsn-auth__field">
          <span className="dsn-auth__label">{t("auth.tokenLabel")}</span>
          <input
            ref={inputRef}
            className="dsn-auth__input"
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            placeholder={t("auth.tokenPlaceholder")}
            aria-label={t("auth.tokenInputAria")}
            aria-invalid={showError ? true : undefined}
            aria-describedby={showError ? noteId : undefined}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            disabled={busy}
          />
        </label>

        {showError ? (
          <p className="dsn-auth__error" role="alert">
            {errorText}
          </p>
        ) : null}

        <div className="dsn-auth__actions">
          <button type="submit" className="dsn-auth__button dsn-auth__button--primary" disabled={busy || token.trim().length === 0}>
            {busy ? t("auth.submitting") : t("auth.submit")}
          </button>
          {auth.tokenPresent && onClear ? (
            <button
              type="button"
              className="dsn-auth__button"
              onClick={() => void clearStored()}
              disabled={busy || clearing}
            >
              {t("auth.clear")}
            </button>
          ) : null}
          {onClose ? (
            <button
              type="button"
              className="dsn-auth__button"
              onClick={onClose}
              aria-label={t("auth.closeAria")}
              disabled={busy}
            >
              {t("action.close")}
            </button>
          ) : null}
        </div>
      </form>

      <p className="dsn-auth__note" id={noteId}>
        {t("auth.sessionOnlyNote")}
      </p>

      <style>{AUTH_CSS}</style>
    </dialog>
  );
}

const AUTH_CSS = `
  .dsn-auth {
    width: min(440px, calc(100vw - 32px));
    padding: var(--space-4, 16px);
    border: 1px solid var(--border-default, #2D3B4E);
    border-radius: var(--radius-md, 6px);
    background: var(--bg-surface-elevated, #17202C);
    color: var(--text-primary, #E6EDF5);
    box-shadow: var(--shadow-popover, 0 8px 24px rgba(0, 0, 0, 0.48));
    font-family: var(--font-sans);
  }
  .dsn-auth::backdrop { background: var(--bg-backdrop, rgba(8, 12, 16, 0.72)); }
  .dsn-auth__title { margin: 0; font-size: var(--text-md, 1rem); font-weight: 600; }
  .dsn-auth__body { margin: var(--space-2, 8px) 0 0; font-size: var(--text-sm, 0.8125rem); line-height: 1.5; }
  .dsn-auth__detail { margin: 4px 0 0; color: var(--text-secondary, #9FB0C4); font-size: var(--text-xs, 0.75rem); line-height: 1.5; }
  .dsn-auth__form { display: flex; flex-direction: column; gap: var(--space-2, 8px); margin-top: var(--space-3, 12px); }
  .dsn-auth__field { display: flex; flex-direction: column; gap: 4px; }
  .dsn-auth__label { color: var(--text-muted, #8A9DB2); font-size: 11px; letter-spacing: 0.04em; text-transform: uppercase; }
  .dsn-auth__input {
    width: 100%;
    height: 32px;
    padding: 0 8px;
    border: 1px solid var(--border-control, #5A718F);
    border-radius: var(--radius-xs, 2px);
    background: var(--bg-surface-inset, #080C10);
    color: var(--text-primary, #E6EDF5);
    font: inherit;
    font-size: var(--text-sm, 0.8125rem);
  }
  .dsn-auth__input:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8);
    outline-offset: 1px;
  }
  .dsn-auth__error { margin: 0; color: var(--signal-red-text, #FCA5A5); font-size: var(--text-xs, 0.75rem); line-height: 1.5; }
  .dsn-auth__actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2, 8px); }
  .dsn-auth__button {
    min-height: 28px;
    padding: 0 10px;
    border: 1px solid var(--border-control, #5A718F);
    border-radius: var(--radius-xs, 2px);
    background: transparent;
    color: var(--text-secondary, #9FB0C4);
    font: inherit;
    font-size: var(--text-xs, 0.75rem);
    cursor: pointer;
  }
  .dsn-auth__button:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
  .dsn-auth__button:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: 2px; }
  .dsn-auth__button:disabled { opacity: 0.55; cursor: not-allowed; }
  .dsn-auth__button--primary {
    border-color: var(--action-approve-bg, #047857);
    background: var(--action-approve-bg, #047857);
    color: var(--text-primary, #E6EDF5);
  }
  .dsn-auth__button--primary:hover { background: var(--action-approve-hover, #059669); }
  .dsn-auth__note { margin: var(--space-3, 12px) 0 0; color: var(--text-muted, #8A9DB2); font-size: var(--text-xs, 0.75rem); line-height: 1.5; }
  @media (prefers-reduced-motion: reduce) {
    .dsn-auth__button { transition: none !important; }
  }
`;