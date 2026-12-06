import { useEffect, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  KeyRound,
  Link2,
  Loader2,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import {
  DEFAULT_LOCAL_DAEMON_URL,
  isLoopbackUrl,
  parseRuntimeInput,
  type DaemonConnectionConfig,
} from '../lib/connection';
import { Dialog } from './ui';

interface ConnectionModalProps {
  readonly open: boolean;
  readonly closable: boolean;
  readonly initialBaseUrl?: string;
  readonly errorMessage?: string | null;
  readonly onConnect: (
    config: DaemonConnectionConfig,
    persist: boolean,
  ) => Promise<boolean>;
  readonly onClose?: () => void;
}

const COPY_RUNTIME_CMD =
  'Get-Content "$HOME\\.agentmesh\\daemon.runtime.json" | Set-Clipboard';

export function ConnectionModal({
  open,
  closable,
  initialBaseUrl,
  errorMessage,
  onConnect,
  onClose,
}: ConnectionModalProps) {
  const defaultBase =
    initialBaseUrl ||
    (typeof window !== 'undefined' && isLoopbackUrl(window.location.origin)
      ? window.location.origin
      : DEFAULT_LOCAL_DAEMON_URL);

  const [baseUrl, setBaseUrl] = useState(defaultBase);
  const [tokenOrJson, setTokenOrJson] = useState('');
  const [persist, setPersist] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  useEffect(() => {
    if (open) {
      setBaseUrl(defaultBase);
      setUrlError(null);
      setTokenError(null);
    }
  }, [open, defaultBase]);

  const validateUrl = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed) return '请输入 Daemon 回环地址（例如 http://127.0.0.1:47821）';
    if (!isLoopbackUrl(trimmed)) {
      return '仅允许本机回环地址（127.0.0.1 / localhost / [::1]）';
    }
    return null;
  };

  const handleCopyCommand = async () => {
    try {
      await navigator.clipboard.writeText(COPY_RUNTIME_CMD);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      // Clipboard API unavailable
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setUrlError(null);
    setTokenError(null);

    const trimmedToken = tokenOrJson.trim();
    if (!trimmedToken.startsWith('{')) {
      const uErr = validateUrl(baseUrl);
      if (uErr) {
        setUrlError(uErr);
        return;
      }
    }

    let parsed: DaemonConnectionConfig;
    try {
      parsed = parseRuntimeInput(tokenOrJson, baseUrl);
    } catch (err) {
      setTokenError(err instanceof Error ? err.message : String(err));
      return;
    }

    setSubmitting(true);
    try {
      const ok = await onConnect(parsed, persist);
      if (ok && onClose) {
        onClose();
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      closable={closable}
      onClose={onClose}
      title="连接到本地 AgentMesh Daemon"
      subtitle="仅允许本机回环连接（127.0.0.1），采用 Bearer Token 鉴权保护"
      maxWidthClass="max-w-xl"
      icon={
        <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--color-success-border)] bg-[var(--color-success-bg)] text-[var(--color-success)]">
          <ShieldCheck className="h-4.5 w-4.5" aria-hidden="true" />
        </div>
      }
    >
      {/* PowerShell quick-copy block */}
      <div className="am-inset rounded-lg p-3">
        <div className="flex items-center justify-between gap-2 text-xs font-medium text-[var(--color-secondary-foreground)]">
          <span className="flex items-center gap-1.5">
            <Terminal
              className="h-3.5 w-3.5 text-[var(--color-info)]"
              aria-hidden="true"
            />
            快速复制本机运行凭据（PowerShell）
          </span>
          <button
            type="button"
            onClick={() => void handleCopyCommand()}
            className="am-btn am-btn-secondary h-6.5 px-2 text-[11px]"
          >
            {copiedCmd ? (
              <>
                <Check
                  className="h-3 w-3 text-[var(--color-success)]"
                  aria-hidden="true"
                />
                已复制
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" aria-hidden="true" />
                复制命令
              </>
            )}
          </button>
        </div>
        <code className="mt-2 block overflow-x-auto rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-background)] px-2.5 py-2 font-mono text-[11.5px] text-[var(--color-info)]">
          {COPY_RUNTIME_CMD}
        </code>
        <p className="mt-2 text-[11.5px] text-[var(--color-muted-foreground)]">
          将完整 <code className="text-[var(--color-secondary-foreground)]">daemon.runtime.json</code>{' '}
          粘贴至下方即可自动解析地址与令牌；在{' '}
          <code className="text-[var(--color-secondary-foreground)]">vite dev</code>{' '}
          或 Tauri 桌面壳中会自动发现。
        </p>
      </div>

      <form onSubmit={handleSubmit} className="mt-4 space-y-3.5" noValidate>
        <div>
          <label
            htmlFor="daemon-base-url"
            className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-[var(--color-secondary-foreground)]"
          >
            <Link2
              className="h-3.5 w-3.5 text-[var(--color-muted-foreground)]"
              aria-hidden="true"
            />
            Daemon 地址（粘贴 JSON 时会自动覆盖）
          </label>
          <input
            id="daemon-base-url"
            type="url"
            value={baseUrl}
            aria-invalid={Boolean(urlError)}
            aria-describedby={urlError ? 'daemon-base-url-err' : undefined}
            onChange={(e) => {
              const v = e.target.value;
              setBaseUrl(v);
              if (urlError) setUrlError(validateUrl(v));
            }}
            onBlur={() => {
              if (baseUrl.trim()) setUrlError(validateUrl(baseUrl));
            }}
            placeholder="http://127.0.0.1:47821"
            className="am-input px-3 py-2 font-mono text-xs"
          />
          {urlError ? (
            <p
              id="daemon-base-url-err"
              role="alert"
              className="mt-1 text-[11.5px] text-[var(--color-danger)]"
            >
              {urlError}
            </p>
          ) : null}
        </div>

        <div>
          <label
            htmlFor="daemon-token-input"
            className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-[var(--color-secondary-foreground)]"
          >
            <KeyRound
              className="h-3.5 w-3.5 text-[var(--color-muted-foreground)]"
              aria-hidden="true"
            />
            Bearer Token 或 daemon.runtime.json 全文 *
          </label>
          <textarea
            id="daemon-token-input"
            rows={4}
            data-autofocus
            value={tokenOrJson}
            aria-invalid={Boolean(tokenError)}
            aria-describedby={tokenError ? 'daemon-token-err' : undefined}
            onChange={(e) => {
              setTokenOrJson(e.target.value);
              if (tokenError) setTokenError(null);
            }}
            placeholder="粘贴 daemon.runtime.json 内容，或直接输入 Bearer Token"
            className="am-input resize-none px-3 py-2 font-mono text-xs"
          />
          {tokenError ? (
            <p
              id="daemon-token-err"
              role="alert"
              className="mt-1 text-[11.5px] text-[var(--color-danger)]"
            >
              {tokenError}
            </p>
          ) : null}
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--color-secondary-foreground)]">
          <input
            type="checkbox"
            checked={persist}
            onChange={(e) => setPersist(e.target.checked)}
            className="h-3.5 w-3.5 rounded accent-emerald-500"
          />
          在本地浏览器会话中记住连接（重启 Daemon 令牌变更后需重新粘贴）
        </label>

        {errorMessage ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] px-3 py-2.5 text-xs text-[var(--color-danger)]"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        <div className="flex items-center justify-end gap-2 border-t border-[var(--color-border-subtle)] pt-3.5">
          {closable && onClose ? (
            <button
              type="button"
              onClick={onClose}
              className="am-btn am-btn-secondary h-8 px-3.5"
            >
              取消
            </button>
          ) : null}
          <button
            type="submit"
            disabled={submitting}
            className="am-btn am-btn-primary h-8 px-4"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : null}
            验证并连接 Daemon
          </button>
        </div>
      </form>
    </Dialog>
  );
}
