import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";

export interface SelectOption {
  value: string;
  label: string;
  sublabel?: string;
  badge?: string;
  disabled?: boolean;
}

export function Select({
  value,
  options,
  onChange,
  placeholder = "请选择…",
  className = "",
  disabled = false,
  size = "sm",
  title,
  align = "left",
}: {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  size?: "xs" | "sm";
  title?: string;
  align?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [pos, setPos] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    minWidth: number;
    maxHeight: number;
  } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selected = options.find((o) => o.value === value);

  const updatePos = () => {
    const el = btnRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const openUp = spaceBelow < 180 && spaceAbove > spaceBelow;
    const minWidth = Math.max(rect.width, 132);
    const rawLeft = align === "right" ? rect.right - minWidth : rect.left;
    const left = Math.max(8, Math.min(rawLeft, window.innerWidth - minWidth - 8));
    setPos(
      openUp
        ? {
            bottom: window.innerHeight - rect.top + 4,
            left,
            minWidth,
            maxHeight: Math.min(280, Math.max(120, spaceAbove)),
          }
        : {
            top: rect.bottom + 4,
            left,
            minWidth,
            maxHeight: Math.min(280, Math.max(120, spaceBelow)),
          },
    );
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePos();
    const idx = options.findIndex((o) => o.value === value && !o.disabled);
    setActiveIdx(idx >= 0 ? idx : options.findIndex((o) => !o.disabled));
  }, [open, value, options.length]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (
        btnRef.current?.contains(t) ||
        menuRef.current?.contains(t)
      ) {
        return;
      }
      setOpen(false);
    };
    const onScrollOrResize = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      updatePos();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        btnRef.current?.focus();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIdx((prev) => {
          for (let i = prev + 1; i < options.length; i++) {
            if (!options[i].disabled) return i;
          }
          return prev;
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIdx((prev) => {
          for (let i = prev - 1; i >= 0; i--) {
            if (!options[i].disabled) return i;
          }
          return prev;
        });
      } else if (e.key === "Enter" && activeIdx >= 0 && options[activeIdx] && !options[activeIdx].disabled) {
        e.preventDefault();
        onChange(options[activeIdx].value);
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDocDown);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, activeIdx, options, onChange]);

  const pad = size === "xs" ? "h-[26px] px-2 text-[11px]" : "h-[28px] px-2.5 text-xs";

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        title={title ?? selected?.label}
        disabled={disabled}
        onClick={() => !disabled && setOpen((v) => !v)}
        className={`flex items-center justify-between gap-1.5 rounded border bg-surface font-mono text-slate-200 transition-colors outline-none disabled:cursor-not-allowed disabled:opacity-45 ${pad} ${
          open
            ? "border-accent/70 ring-1 ring-accent/30"
            : "border-ink-700 hover:border-ink-600 focus-visible:border-accent/60 focus-visible:ring-1 focus-visible:ring-accent/30"
        } ${className}`}
      >
        <span
          className={`min-w-0 flex-1 truncate text-left ${
            selected ? "text-slate-200" : "text-slate-500"
          }`}
        >
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown
          size={12}
          className={`shrink-0 text-slate-500 transition-transform duration-150 ${
            open ? "rotate-180 text-accent" : ""
          }`}
        />
      </button>

      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            style={{
              position: "fixed",
              top: pos.top,
              bottom: pos.bottom,
              left: pos.left,
              minWidth: pos.minWidth,
              maxWidth: "min(420px, calc(100vw - 16px))",
              maxHeight: pos.maxHeight,
              zIndex: 9999,
            }}
            className="anim-pop-in overflow-y-auto rounded-md border border-ink-700 bg-[#0c1220] p-1 shadow-2xl shadow-black/70"
          >
            {options.length === 0 ? (
              <div className="px-2.5 py-2 text-[11px] text-slate-500">
                无可用选项
              </div>
            ) : (
              options.map((opt, idx) => {
                const isSel = opt.value === value;
                const isActive = idx === activeIdx;
                return (
                  <button
                    key={`${opt.value}-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={isSel}
                    disabled={opt.disabled}
                    onMouseEnter={() => !opt.disabled && setActiveIdx(idx)}
                    onClick={() => {
                      if (opt.disabled) return;
                      onChange(opt.value);
                      setOpen(false);
                      btnRef.current?.focus();
                    }}
                    className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left font-mono text-[11px] transition-colors ${
                      opt.disabled
                        ? "cursor-not-allowed text-slate-600"
                        : isSel
                          ? "bg-accent/15 text-slate-100"
                          : isActive
                            ? "bg-ink-800 text-slate-100"
                            : "text-slate-300 hover:bg-ink-800/80"
                    }`}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate">{opt.label}</span>
                        {opt.badge && (
                          <span
                            className={`shrink-0 rounded px-1 py-0.5 font-sans text-[9px] font-medium ${
                              opt.disabled
                                ? "bg-ink-800 text-slate-500"
                                : "bg-ink-700 text-slate-300"
                            }`}
                          >
                            {opt.badge}
                          </span>
                        )}
                      </span>
                      {opt.sublabel && (
                        <span className="mt-0.5 block truncate font-sans text-[10px] text-slate-500">
                          {opt.sublabel}
                        </span>
                      )}
                    </span>
                    <Check
                      size={12}
                      className={`shrink-0 ${
                        isSel ? "text-accent" : "opacity-0"
                      }`}
                    />
                  </button>
                );
              })
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

export function Checkbox({
  checked,
  onChange,
  disabled = false,
  children,
  className = "",
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <label
      className={`inline-flex select-none items-center gap-1.5 ${
        disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer"
      } ${className}`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="peer sr-only"
      />
      <span
        aria-hidden="true"
        className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-accent/40 ${
          checked
            ? "border-accent bg-accent text-white"
            : "border-ink-600 bg-surface text-transparent hover:border-ink-500"
        }`}
      >
        <Check size={10} strokeWidth={3} />
      </span>
      {children}
    </label>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled = false,
  label,
  className = "",
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: ReactNode;
  className?: string;
}) {
  return (
    <label
      className={`inline-flex select-none items-center gap-2 ${
        disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer"
      } ${className}`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="peer sr-only"
      />
      <span
        aria-hidden="true"
        className={`relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-accent/40 ${
          checked
            ? "border-accent bg-accent"
            : "border-ink-600 bg-ink-800"
        }`}
      >
        <span
          className={`inline-block h-3 w-3 rounded-full bg-white shadow transition-transform duration-150 ${
            checked ? "translate-x-[15px]" : "translate-x-[2px]"
          }`}
        />
      </span>
      {label !== undefined && (
        <span className="text-xs text-slate-300">{label}</span>
      )}
    </label>
  );
}

export function PillToggle({
  active,
  onClick,
  disabled = false,
  children,
  className = "",
}: {
  active: boolean;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={`rounded-full border px-2.5 py-0.5 font-mono text-[11px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-45 ${
        active
          ? "border-accent/60 bg-accent/15 font-medium text-accent"
          : "border-ink-700 bg-surface text-slate-400 hover:border-ink-600 hover:text-slate-200"
      } ${className}`}
    >
      {children}
    </button>
  );
}

export interface QuickValue {
  label: string;
  value: number;
}

export function NumberInput({
  value,
  onChange,
  step = 1,
  min,
  max,
  disabled = false,
  placeholder,
  title,
  quickValues,
  className = "",
}: {
  value: number;
  onChange: (value: number) => void;
  step?: number;
  min?: number;
  max?: number;
  disabled?: boolean;
  placeholder?: string;
  title?: string;
  quickValues?: QuickValue[];
  className?: string;
}) {
  const clamp = (n: number) => {
    let v = Number.isFinite(n) ? n : 0;
    if (min != null) v = Math.max(min, v);
    if (max != null) v = Math.min(max, v);
    return v;
  };
  return (
    <div className={`flex flex-col gap-1 ${className}`}>
      <div className="flex h-[26px] items-stretch overflow-hidden rounded border border-ink-700 bg-surface focus-within:border-accent/60 focus-within:ring-1 focus-within:ring-accent/25">
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled || (min != null && value <= min)}
          onClick={() => onChange(clamp(value - step))}
          className="flex w-5 shrink-0 items-center justify-center border-r border-ink-800 text-xs text-slate-500 transition-colors hover:bg-ink-800 hover:text-slate-200 disabled:cursor-not-allowed disabled:opacity-30"
          aria-label="减少"
        >
          −
        </button>
        <input
          type="number"
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          title={title}
          min={min}
          max={max}
          step={step}
          onChange={(e) => onChange(clamp(Number(e.target.value)))}
          className="min-w-0 flex-1 bg-transparent px-1.5 text-center font-mono text-[11px] text-slate-200 outline-none placeholder:text-slate-700 disabled:opacity-45"
        />
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled || (max != null && value >= max)}
          onClick={() => onChange(clamp(value + step))}
          className="flex w-5 shrink-0 items-center justify-center border-l border-ink-800 text-xs text-slate-500 transition-colors hover:bg-ink-800 hover:text-slate-200 disabled:cursor-not-allowed disabled:opacity-30"
          aria-label="增加"
        >
          +
        </button>
      </div>
      {quickValues && quickValues.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {quickValues.map((q) => (
            <button
              key={q.label}
              type="button"
              onClick={() => onChange(clamp(q.value))}
              className={`rounded px-1 py-0.5 font-mono text-[9px] leading-none transition-colors ${
                value === q.value
                  ? "bg-accent/20 text-accent"
                  : "bg-ink-800 text-slate-500 hover:bg-ink-700 hover:text-slate-300"
              }`}
            >
              {q.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------- 布局 / 排版共享组件（阶段 A） ---------- */

export function Card({
  children,
  className = "",
  pad = "md",
}: {
  children: ReactNode;
  className?: string;
  pad?: "sm" | "md";
}) {
  return (
    <section
      className={`rounded-card border border-ink-800 bg-ink-900 ${
        pad === "sm" ? "p-3" : "p-4"
      } ${className}`}
    >
      {children}
    </section>
  );
}

export function SectionTitle({
  icon,
  children,
  hint,
  className = "",
}: {
  icon?: ReactNode;
  children: ReactNode;
  hint?: string;
  className?: string;
}) {
  return (
    <div className={`mb-2 flex items-baseline gap-2 ${className}`}>
      {icon}
      <span className="text-xs font-semibold text-slate-300">{children}</span>
      {hint && <span className="text-micro text-slate-600">{hint}</span>}
    </div>
  );
}

export type BtnVariant = "primary" | "ok" | "danger" | "ghost" | "subtle";

export function Btn({
  variant = "subtle",
  size = "sm",
  busy = false,
  children,
  className = "",
  ...props
}: {
  variant?: BtnVariant;
  size?: "sm" | "md";
  busy?: boolean;
  children: ReactNode;
  className?: string;
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "className">) {
  const styles: Record<BtnVariant, string> = {
    primary:
      "bg-accent/20 text-accent hover:bg-accent/30 disabled:bg-ink-800 disabled:text-slate-500",
    ok: "bg-ok/20 text-ok hover:bg-ok/30 disabled:bg-ink-800 disabled:text-slate-500",
    danger:
      "bg-err/20 text-err hover:bg-err/30 disabled:bg-ink-800 disabled:text-slate-500",
    ghost:
      "bg-transparent text-slate-300 hover:bg-ink-800 disabled:text-slate-600",
    subtle:
      "bg-ink-800 text-slate-300 hover:bg-ink-700 disabled:bg-ink-800 disabled:text-slate-600",
  };
  const pad = size === "md" ? "px-3 py-1.5 text-sm" : "px-2.5 py-1 text-xs";
  return (
    <button
      type="button"
      disabled={props.disabled || busy}
      className={`flex items-center gap-1.5 rounded font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-45 ${pad} ${styles[variant]} ${className}`}
      {...props}
    >
      {busy ? <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  className = "",
}: {
  value: T;
  options: { value: T; label: ReactNode; disabled?: boolean }[];
  onChange: (value: T) => void;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`flex rounded-md bg-ink-800 p-0.5 ${className}`}
    >
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="tab"
          aria-selected={value === opt.value}
          disabled={opt.disabled}
          onClick={() => onChange(opt.value)}
          className={`rounded px-2.5 py-1 text-label font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-45 ${
            value === opt.value
              ? "bg-ink-600 text-slate-100"
              : "text-slate-500 hover:text-slate-300"
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function Field({
  label,
  hint,
  children,
  className = "",
}: {
  label?: ReactNode;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={`flex flex-col gap-1 ${className}`}>
      {label !== undefined && (
        <span className="text-label text-slate-500">{label}</span>
      )}
      {children}
      {hint && <span className="text-micro text-slate-600">{hint}</span>}
    </label>
  );
}

export function EmptyState({
  icon,
  children,
  action,
  className = "",
}: {
  icon?: ReactNode;
  children: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`flex flex-col items-center gap-2 rounded-card border border-dashed border-ink-800 bg-ink-900/40 p-6 text-center text-xs text-slate-500 ${className}`}
    >
      {icon}
      <div>{children}</div>
      {action}
    </div>
  );
}

export type BadgeTone = "accent" | "ok" | "warn" | "err" | "neutral";

export function StatusBadge({
  tone = "neutral",
  children,
  className = "",
  title,
}: {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  const tones: Record<BadgeTone, string> = {
    accent: "bg-accent/15 text-accent",
    ok: "bg-ok/15 text-ok",
    warn: "bg-warn/15 text-warn",
    err: "bg-err/15 text-err",
    neutral: "bg-ink-800 text-slate-300",
  };
  return (
    <span
      title={title}
      className={`rounded px-1.5 py-0.5 font-mono text-micro font-medium ${tones[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-card border border-ink-800 bg-ink-900 px-3 py-2.5">
      <div className="min-w-0">
        <div className="text-xs font-semibold text-slate-200">{title}</div>
        {subtitle && <div className="truncate text-micro text-slate-500">{subtitle}</div>}
      </div>
      {actions && <div className="ml-auto flex gap-2">{actions}</div>}
    </div>
  );
}
