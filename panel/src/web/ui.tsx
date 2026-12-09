import { useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import type { AppStatus } from "./api";

export function cx(...parts: (string | false | null | undefined)[]) {
  return parts.filter(Boolean).join(" ");
}

type Variant = "primary" | "secondary" | "ghost" | "danger";

export function Button({
  variant = "secondary",
  size = "md",
  loading,
  children,
  className,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md"; loading?: boolean }) {
  const styles: Record<Variant, string> = {
    primary: "bg-indigo-500 text-white hover:bg-indigo-400",
    secondary: "border border-zinc-700 bg-zinc-900 text-zinc-100 hover:border-zinc-600 hover:bg-zinc-800",
    ghost: "text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100",
    danger: "border border-red-500/40 bg-red-500/10 text-red-200 hover:bg-red-500/20",
  };
  return (
    <button
      type="button"
      className={cx(
        "inline-flex items-center justify-center gap-2 rounded-lg font-medium transition disabled:cursor-not-allowed disabled:opacity-50",
        size === "sm" ? "px-2.5 py-1.5 text-xs" : "px-3.5 py-2 text-sm",
        styles[variant],
        className,
      )}
      disabled={disabled || loading}
      {...rest}
    >
      {loading && <Spinner />}
      {children}
    </button>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <span className={cx("inline-block size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent", className)} aria-hidden />;
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("rounded-xl border border-zinc-800 bg-zinc-900/60", className)}>{children}</div>;
}

export function Section({ title, description, actions, children }: { title: string; description?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <Card className="p-5">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-zinc-100">{title}</h2>
          {description && <p className="mt-1 text-sm text-zinc-400">{description}</p>}
        </div>
        {actions}
      </div>
      {children}
    </Card>
  );
}

export function Field({ label, hint, children, htmlFor }: { label: string; hint?: ReactNode; children: ReactNode; htmlFor?: string }) {
  return (
    <div>
      <label className="label" htmlFor={htmlFor}>
        {label}
      </label>
      {children}
      {hint && <p className="hint">{hint}</p>}
    </div>
  );
}

export function Alert({ tone = "error", children }: { tone?: "error" | "info" | "ok" | "warn"; children: ReactNode }) {
  const styles = {
    error: "border-red-500/30 bg-red-500/10 text-red-200",
    info: "border-zinc-700 bg-zinc-800/60 text-zinc-300",
    ok: "border-emerald-500/30 bg-emerald-500/10 text-emerald-200",
    warn: "border-amber-500/30 bg-amber-500/10 text-amber-100",
  };
  return (
    <div role={tone === "error" ? "alert" : "status"} className={cx("rounded-lg border px-3.5 py-2.5 text-sm whitespace-pre-wrap", styles[tone])}>
      {children}
    </div>
  );
}

const STATUS: Record<AppStatus | "queued" | "success" | "starting", { label: string; dot: string; text: string }> = {
  new: { label: "Not deployed", dot: "bg-zinc-500", text: "text-zinc-400" },
  starting: { label: "Starting", dot: "bg-sky-400 animate-pulse", text: "text-sky-300" },
  building: { label: "Deploying", dot: "bg-sky-400 animate-pulse", text: "text-sky-300" },
  queued: { label: "Waiting", dot: "bg-zinc-400 animate-pulse", text: "text-zinc-300" },
  running: { label: "Running", dot: "bg-emerald-400", text: "text-emerald-300" },
  success: { label: "Succeeded", dot: "bg-emerald-400", text: "text-emerald-300" },
  stopped: { label: "Stopped", dot: "bg-zinc-500", text: "text-zinc-400" },
  failed: { label: "Failed", dot: "bg-red-400", text: "text-red-300" },
};

export function StatusBadge({ status }: { status: keyof typeof STATUS }) {
  const s = STATUS[status] ?? STATUS.new;
  return (
    <span className={cx("inline-flex items-center gap-1.5 text-xs font-medium", s.text)}>
      <span className={cx("size-2 rounded-full", s.dot)} />
      {s.label}
    </span>
  );
}

/** A log box that stays scrolled to the bottom while new text arrives, unless the reader scrolls up. */
export function LogBox({ text, className, empty }: { text: string; className?: string; empty?: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [text]);
  return (
    <pre
      ref={ref}
      className={cx("log", className)}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
    >
      {text || <span className="text-zinc-500">{empty ?? "Nothing yet."}</span>}
    </pre>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <h1 className="truncate text-2xl font-semibold tracking-tight text-zinc-50">{title}</h1>
        {subtitle && <div className="mt-1 text-sm text-zinc-400">{subtitle}</div>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Logo() {
  return (
    <svg viewBox="0 0 32 32" className="size-7" aria-hidden>
      <rect width="32" height="32" rx="8" fill="#6366f1" />
      <path d="M16 7l7 4v10l-7 4-7-4V11z M9 11l7 4 7-4M16 15v10" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinejoin="round" />
    </svg>
  );
}
