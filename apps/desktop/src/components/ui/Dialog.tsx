import { useEffect, useId, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

interface DialogProps {
  readonly open: boolean;
  readonly onClose?: () => void;
  readonly closable?: boolean;
  readonly title: string;
  readonly subtitle?: string;
  readonly icon?: ReactNode;
  readonly maxWidthClass?: string;
  readonly children: ReactNode;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/**
 * Lightweight, zero-dependency accessible Dialog primitive:
 * - Moves focus inside on open
 * - Traps Tab / Shift+Tab inside dialog
 * - Closes on Escape (respecting IME isComposing) and backdrop click when closable
 * - Restores focus to the opener control on close
 */
export function Dialog({
  open,
  onClose,
  closable = true,
  title,
  subtitle,
  icon,
  maxWidthClass = 'max-w-xl',
  children,
}: DialogProps) {
  const titleId = useId();
  const descId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;

    openerRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    // Focus autoFocus target or first focusable control inside the dialog
    const rafId = window.requestAnimationFrame(() => {
      const container = panelRef.current;
      if (!container) return;
      const autoTarget = container.querySelector<HTMLElement>('[data-autofocus]');
      if (autoTarget) {
        autoTarget.focus();
        return;
      }
      const focusables = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      if (focusables.length > 0) {
        focusables[0]!.focus();
      } else {
        container.focus();
      }
    });

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (closable && onClose) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
        return;
      }

      if (e.key === 'Tab' && panelRef.current) {
        const focusables = Array.from(
          panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);

        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;

        if (e.shiftKey) {
          if (active === first || !panelRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !panelRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);

    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', handleKeyDown, true);
      document.body.style.overflow = prevOverflow;
      const opener = openerRef.current;
      if (opener && opener.isConnected) {
        opener.focus();
      }
    };
  }, [open, closable, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-[4px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && closable && onClose) {
          onClose();
        }
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={subtitle ? descId : undefined}
        tabIndex={-1}
        className={`am-modal-surface max-h-[90vh] w-full ${maxWidthClass} flex flex-col overflow-hidden rounded-xl`}
      >
        <div className="flex items-start justify-between gap-4 border-b border-[var(--color-border-subtle)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            {icon ? <div className="shrink-0">{icon}</div> : null}
            <div className="min-w-0">
              <h2
                id={titleId}
                className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--color-foreground)]"
              >
                {title}
              </h2>
              {subtitle ? (
                <p
                  id={descId}
                  className="mt-0.5 text-xs text-[var(--color-muted-foreground)]"
                >
                  {subtitle}
                </p>
              ) : null}
            </div>
          </div>

          {closable && onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label={`关闭${title}`}
              className="am-btn am-btn-ghost h-7 w-7 shrink-0 p-0"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <div className="overflow-y-auto px-5 py-4">{children}</div>
      </div>
    </div>
  );
}
