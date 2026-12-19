import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ReactNode,
} from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { cn } from "../../lib/utils";

type ToastVariant = "success" | "error" | "info" | "warning";

interface ToastItem {
  id: number;
  title: string;
  description?: string;
  variant: ToastVariant;
}

interface ToastContextValue {
  pushToast: (input: Omit<ToastItem, "id">) => void;
  success: (title: string, description?: string) => void;
  error: (title: string, description?: string) => void;
  info: (title: string, description?: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);
let toastCounter = 0;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);

  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback(
    (input: Omit<ToastItem, "id">) => {
      toastCounter += 1;
      const id = toastCounter;
      setItems((prev) => [...prev.slice(-3), { ...input, id }]);
      window.setTimeout(() => dismiss(id), input.variant === "error" ? 6000 : 3800);
    },
    [dismiss],
  );

  const success = useCallback(
    (title: string, description?: string) =>
      pushToast({ title, description, variant: "success" }),
    [pushToast],
  );
  const error = useCallback(
    (title: string, description?: string) =>
      pushToast({ title, description, variant: "error" }),
    [pushToast],
  );
  const info = useCallback(
    (title: string, description?: string) =>
      pushToast({ title, description, variant: "info" }),
    [pushToast],
  );

  return (
    <ToastContext.Provider value={{ pushToast, success, error, info }}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-full max-w-sm flex-col gap-2"
      >
        {items.map((item) => (
          <div
            key={item.id}
            className={cn(
              "pointer-events-auto flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs shadow-console-md bg-surface-elevated",
              item.variant === "success" && "border-success/40 text-foreground",
              item.variant === "error" && "border-danger/45 text-foreground",
              item.variant === "warning" && "border-warning/45 text-foreground",
              item.variant === "info" && "border-info/40 text-foreground",
            )}
          >
            {item.variant === "success" ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
            ) : item.variant === "error" ? (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
            ) : (
              <Info
                className={cn(
                  "mt-0.5 h-4 w-4 shrink-0",
                  item.variant === "warning" ? "text-warning" : "text-info",
                )}
              />
            )}
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="font-medium leading-tight">{item.title}</p>
              {item.description ? (
                <p className="text-muted leading-snug break-words">{item.description}</p>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => dismiss(item.id)}
              className="rounded p-0.5 text-subtle hover:bg-surface-muted hover:text-foreground cursor-pointer"
              aria-label="Dismiss notification"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used inside ToastProvider");
  return ctx;
}

export function Banner({
  variant = "info",
  title,
  description,
  action,
  className,
}: {
  variant?: ToastVariant;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-2.5 text-xs",
        variant === "error" && "border-danger/35 bg-danger-soft text-danger",
        variant === "warning" && "border-warning/35 bg-warning-soft text-warning",
        variant === "success" && "border-success/35 bg-success-soft text-success",
        variant === "info" && "border-info/35 bg-info-soft text-info",
        className,
      )}
    >
      <div className="flex items-start gap-2.5 min-w-0">
        {variant === "error" || variant === "warning" ? (
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
        ) : variant === "success" ? (
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
        ) : (
          <Info className="mt-0.5 h-4 w-4 shrink-0" />
        )}
        <div className="space-y-0.5">
          <p className="font-semibold">{title}</p>
          {description ? <p className="opacity-90 break-words">{description}</p> : null}
        </div>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
