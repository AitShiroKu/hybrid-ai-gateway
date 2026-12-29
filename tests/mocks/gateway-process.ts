import { existsSync } from "node:fs";
import net from "node:net";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const DEFAULT_BINARY = resolve(REPO_ROOT, "target/debug/gateway-rust");

/**
 * Resolves the `gateway-rust` binary path in priority order:
 * `GATEWAY_RUST_BINARY`, `<CARGO_TARGET_DIR>/debug/gateway-rust`, then
 * `<repo>/target/debug/gateway-rust`.
 */
export function resolveGatewayBinaryPath(
  env: Record<string, string | undefined> = process.env,
  fileExists: (path: string) => boolean = existsSync,
): string {
  const candidates = new Set<string>();

  const explicitBinary = env.GATEWAY_RUST_BINARY?.trim();
  if (explicitBinary) {
    candidates.add(resolve(REPO_ROOT, explicitBinary));
  }

  const cargoTargetDir = env.CARGO_TARGET_DIR?.trim();
  if (cargoTargetDir) {
    candidates.add(resolve(REPO_ROOT, cargoTargetDir, "debug/gateway-rust"));
  }

  candidates.add(DEFAULT_BINARY);

  const orderedCandidates = [...candidates];
  for (const candidate of orderedCandidates) {
    if (fileExists(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `gateway-rust binary missing (checked: ${orderedCandidates.join(", ")}). Run 'cargo build -p gateway-rust' first.`,
  );
}

async function allocateFreePort(): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not allocate free port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
  });
}

export interface GatewayProcessHandle {
  baseUrl: string;
  port: number;
  proc: ReturnType<typeof Bun.spawn>;
  stderrLines: string[];
  stop(): Promise<void>;
}

export interface StartGatewayOptions {
  redisUrl: string;
  controlPlaneUrl: string;
  internalServiceSecret: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

/**
 * Spawns the real compiled `gateway-rust` binary on an ephemeral port
 * and waits until `GET /health` reports `redis: "ok"`.
 */
export async function startGatewayProcess(
  options: StartGatewayOptions,
): Promise<GatewayProcessHandle> {
  const binaryPath = resolveGatewayBinaryPath({ ...process.env, ...options.env });

  const port = await allocateFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const stderrLines: string[] = [];

  const proc = Bun.spawn([binaryPath], {
    env: {
      ...process.env,
      GATEWAY_HOST: "127.0.0.1",
      GATEWAY_PORT: String(port),
      REDIS_URL: options.redisUrl,
      CONTROL_PLANE_URL: options.controlPlaneUrl,
      INTERNAL_SERVICE_SECRET: options.internalServiceSecret,
      ALLOW_INSECURE_UPSTREAM_HTTP: "true",
      RUST_LOG: "gateway_rust=info",
      ...options.env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  // Drain stdout/stderr asynchronously so buffers never block
  const drain = async (stream: ReadableStream<Uint8Array> | null, capture: boolean) => {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (capture) {
          const text = decoder.decode(value, { stream: true });
          for (const line of text.split("\n")) {
            if (line.trim()) stderrLines.push(line);
          }
        }
      }
    } catch {
      // Ignore teardown errors
    }
  };
  void drain(proc.stdout, false);
  void drain(proc.stderr, true);

  const deadline = Date.now() + (options.timeoutMs ?? 10_000);
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `gateway-rust exited early with code ${proc.exitCode}: ${stderrLines.join("\n")}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) {
        const json = (await res.json()) as { status?: string; redis?: string };
        if (json.status === "ok" && json.redis === "ok") {
          ready = true;
          break;
        }
      }
    } catch {
      // Retry until ready
    }
    await Bun.sleep(50);
  }

  if (!ready) {
    proc.kill("SIGKILL");
    throw new Error(
      `gateway-rust did not become healthy at ${baseUrl}/health in time. stderr:\n${stderrLines.join("\n")}`,
    );
  }

  // Give pubsub listener a brief moment to complete SUBSCRIBE
  await Bun.sleep(80);

  return {
    baseUrl,
    port,
    proc,
    stderrLines,
    async stop() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        const exited = await Promise.race([
          proc.exited.then(() => true),
          Bun.sleep(2000).then(() => false),
        ]);
        if (!exited) {
          proc.kill("SIGKILL");
          await proc.exited;
        }
      }
    },
  };
}
