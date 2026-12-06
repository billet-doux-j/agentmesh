import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { Dialog } from './Dialog';

interface InlineConfirmButtonProps {
  readonly onConfirm: () => Promise<void> | void;
  readonly triggerLabel: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly ariaLabel: string;
  readonly icon?: ReactNode;
  readonly disabled?: boolean;
  readonly compactIconOnly?: boolean;
  readonly triggerClassName?: string;
}

/**
 * Ergonomic two-step inline confirmation for destructive actions.
 * Clicking once arms confirmation (`[确认] [取消]`); Escape or timeout cancels safely.
 */
export function InlineConfirmButton({
  onConfirm,
  triggerLabel,
  confirmLabel = '确认',
  cancelLabel = '取消',
  ariaLabel,
  icon,
  disabled = false,
  compactIconOnly = false,
  triggerClassName,
}: InlineConfirmButtonProps) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const confirmRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!armed) return;
    confirmRef.current?.focus();
    const timer = window.setTimeout(() => setArmed(false), 6000);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setArmed(false);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('keydown', onKey);
    };
  }, [armed]);

  const handleConfirm = async () => {
    setBusy(true);
    try {
      await onConfirm();
      setArmed(false);
    } finally {
      setBusy(false);
    }
  };

  if (armed) {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] p-0.5"
        role="group"
        aria-label={`确认${ariaLabel}`}
      >
        <button
          ref={confirmRef}
          type="button"
          disabled={busy}
          onClick={() => void handleConfirm()}
          className="am-btn am-btn-danger-solid h-6 px-2 text-[11px]"
        >
          {busy ? (
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          ) : null}
          {confirmLabel}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => setArmed(false)}
          className="am-btn am-btn-ghost h-6 px-2 text-[11px] text-[var(--color-secondary-foreground)]"
        >
          {cancelLabel}
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      disabled={disabled || busy}
      onClick={() => setArmed(true)}
      aria-label={ariaLabel}
      title={compactIconOnly ? ariaLabel : undefined}
      className={
        triggerClassName ??
        (compactIconOnly
          ? 'am-btn am-btn-secondary h-7 w-7 p-0 text-[var(--color-muted-foreground)] hover:border-[var(--color-danger-border)] hover:text-[var(--color-danger)]'
          : 'am-btn am-btn-danger-soft h-7 px-2.5 text-[11px]')
      }
    >
      {icon}
      {compactIconOnly ? null : <span>{triggerLabel}</span>}
    </button>
  );
}

interface ConfirmDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly busy?: boolean;
  readonly onConfirm: () => Promise<void> | void;
  readonly onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = '保留原状',
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={busy ? undefined : onCancel}
      closable={!busy}
      title={title}
      maxWidthClass="max-w-md"
      icon={
        <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] text-[var(--color-danger)]">
          <AlertTriangle className="h-4 w-4" aria-hidden="true" />
        </div>
      }
    >
      <p className="text-xs leading-relaxed text-[var(--color-secondary-foreground)]">
        {description}
      </p>
      <div className="mt-5 flex items-center justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="am-btn am-btn-secondary h-8 px-3.5"
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          disabled={busy}
          data-autofocus
          onClick={() => void onConfirm()}
          className="am-btn am-btn-danger-solid h-8 px-4"
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : null}
          {confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}
