import { useEffect, useState } from "react";
import { api, ApiError } from "../lib/api";
import type { VirtualKeyDTO } from "../lib/types";
import { ClientSetupPanel } from "../components/ClientSetupModal";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Banner } from "../components/ui/toast";

export function ClientSyncPage() {
  const [keys, setKeys] = useState<VirtualKeyDTO[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.keys
      .list()
      .then((res) => setKeys(res.items))
      .catch((err) => {
        setError(err instanceof ApiError ? err.message : "Failed to load virtual keys.");
      });
  }, []);

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          1-Click Agent Setup
        </h1>
        <p className="text-xs text-muted">
          Drop-in configuration generator for Claude Code, Codex CLI, and VS Code coding extensions.
        </p>
      </div>

      {error ? <Banner variant="error" title="Could not load keys" description={error} /> : null}

      <Card>
        <CardHeader>
          <CardTitle>Generate Client Configuration</CardTitle>
          <CardDescription>
            Config payloads are fetched from <code className="font-mono">/api/client-sync/*</code>. If you paste a freshly minted raw key, substitution runs strictly inside your browser.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ClientSetupPanel keys={keys} />
        </CardContent>
      </Card>
    </div>
  );
}
