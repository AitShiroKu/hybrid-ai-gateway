import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { Button } from "./ui/button";

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error.message || "Unexpected rendering error.",
    };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Keep console clean of sensitive state; surface message in fallback UI.
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-background p-6">
          <div className="max-w-md rounded-xl border border-danger/35 bg-surface p-6 text-center shadow-console-md space-y-4">
            <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-danger-soft text-danger">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <h1 className="text-base font-semibold text-foreground">
                Something went wrong
              </h1>
              <p className="text-xs text-muted break-words">{this.state.message}</p>
            </div>
            <Button
              variant="secondary"
              onClick={() => {
                this.setState({ hasError: false, message: "" });
                window.location.reload();
              }}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reload console
            </Button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
