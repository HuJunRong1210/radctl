import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ReactNode,
} from "react";
import { Check, CheckCircle2, Copy, Info, X, XCircle } from "lucide-react";

export type ToastKind = "ok" | "error" | "info";

interface ToastItem {
  id: number;
  kind: ToastKind;
  text: string;
}

interface ToastCtxValue {
  push: (kind: ToastKind, text: string) => void;
  ok: (text: string) => void;
  error: (text: string) => void;
  info: (text: string) => void;
}

const ToastCtx = createContext<ToastCtxValue>({
  push: () => {},
  ok: () => {},
  error: () => {},
  info: () => {},
});

let nextId = 1;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((x) => x.id !== id));
  }, []);

  const push = useCallback(
    (kind: ToastKind, text: string) => {
      const id = nextId++;
      setItems((prev) => [...prev.slice(-3), { id, kind, text }]);
      if (kind !== "error") {
        window.setTimeout(() => dismiss(id), 3200);
      }
    },
    [dismiss],
  );

  const value: ToastCtxValue = {
    push,
    ok: useCallback((text: string) => push("ok", text), [push]),
    error: useCallback((text: string) => push("error", text), [push]),
    info: useCallback((text: string) => push("info", text), [push]),
  };

  return (
    <ToastCtx.Provider value={value}>
      {children}
      {items.length > 0 && (
        <div
          aria-live="polite"
          className="pointer-events-none fixed bottom-4 right-4 z-[10000] flex max-w-sm flex-col gap-2"
        >
          {items.map((item) => {
            const isErr = item.kind === "error";
            const isOk = item.kind === "ok";
            return (
              <div
                key={item.id}
                className={`anim-toast-in pointer-events-auto flex items-start gap-2 rounded-lg border px-3 py-2 text-xs shadow-2xl shadow-black/60 backdrop-blur ${
                  isErr
                    ? "border-err/40 bg-surface-popover/95 text-err"
                    : isOk
                      ? "border-ok/35 bg-surface-popover/95 text-ok"
                      : "border-ink-700 bg-surface-popover/95 text-slate-200"
                }`}
              >
                {isErr ? (
                  <XCircle size={14} className="mt-0.5 shrink-0" />
                ) : isOk ? (
                  <CheckCircle2 size={14} className="mt-0.5 shrink-0" />
                ) : (
                  <Info size={14} className="mt-0.5 shrink-0 text-accent" />
                )}
                <span className="min-w-0 flex-1 break-words leading-relaxed">
                  {item.text}
                </span>
                {isErr && (
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(item.text).catch(() => {});
                      setCopiedId(item.id);
                      window.setTimeout(() => setCopiedId(null), 1500);
                    }}
                    title="复制错误信息"
                    className="shrink-0 rounded p-0.5 text-err/80 hover:bg-err/15 hover:text-err"
                  >
                    {copiedId === item.id ? (
                      <Check size={12} />
                    ) : (
                      <Copy size={12} />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => dismiss(item.id)}
                  title="关闭"
                  className="shrink-0 rounded p-0.5 opacity-70 hover:bg-white/10 hover:opacity-100"
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </ToastCtx.Provider>
  );
}

export function useToast(): ToastCtxValue {
  return useContext(ToastCtx);
}
