import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { REDIS_STREAMS } from "@gateway/shared-types";
import { resolveGatewayBinaryPath } from "../mocks/gateway-process";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const DEFAULT_BINARY = resolve(REPO_ROOT, "target/debug/gateway-rust");

describe("workspace integration test harness", () => {
  test("resolves shared-types workspace package", () => {
    expect(REDIS_STREAMS.USAGE_EVENTS).toBe("gateway:usage:events");
  });
});

describe("resolveGatewayBinaryPath", () => {
  test("prefers GATEWAY_RUST_BINARY over CARGO_TARGET_DIR and default path", () => {
    const explicit = "/custom/bin/gateway-rust";
    const cargoTarget = "/shared/cargo-target";
    const checked: string[] = [];

    const resolved = resolveGatewayBinaryPath(
      {
        GATEWAY_RUST_BINARY: `  ${explicit}  `,
        CARGO_TARGET_DIR: cargoTarget,
      },
      (path) => {
        checked.push(path);
        return true;
      },
    );

    expect(resolved).toBe(explicit);
    expect(checked).toEqual([explicit]);
  });

  test("resolves relative GATEWAY_RUST_BINARY against repo root", () => {
    const expected = resolve(REPO_ROOT, "bin/gateway-rust");

    const resolved = resolveGatewayBinaryPath(
      { GATEWAY_RUST_BINARY: "bin/gateway-rust" },
      (path) => path === expected,
    );

    expect(resolved).toBe(expected);
  });

  test("resolves absolute and repo-relative CARGO_TARGET_DIR", () => {
    const absTarget = "/shared/cargo-target";
    const absExpected = resolve(absTarget, "debug/gateway-rust");
    expect(
      resolveGatewayBinaryPath({ CARGO_TARGET_DIR: absTarget }, (path) => path === absExpected),
    ).toBe(absExpected);

    const relExpected = resolve(REPO_ROOT, "custom-target/debug/gateway-rust");
    expect(
      resolveGatewayBinaryPath(
        { CARGO_TARGET_DIR: "custom-target" },
        (path) => path === relExpected,
      ),
    ).toBe(relExpected);
  });

  test("falls back from missing CARGO_TARGET_DIR binary to default path", () => {
    const cargoTarget = "/shared/cargo-target";
    const cargoExpected = resolve(cargoTarget, "debug/gateway-rust");
    const checked: string[] = [];

    const resolved = resolveGatewayBinaryPath({ CARGO_TARGET_DIR: cargoTarget }, (path) => {
      checked.push(path);
      return path === DEFAULT_BINARY;
    });

    expect(resolved).toBe(DEFAULT_BINARY);
    expect(checked).toEqual([cargoExpected, DEFAULT_BINARY]);
  });

  test("uses default path when env vars are unset or whitespace-only", () => {
    const checked: string[] = [];
    expect(resolveGatewayBinaryPath({}, (path) => path === DEFAULT_BINARY)).toBe(DEFAULT_BINARY);

    const resolved = resolveGatewayBinaryPath(
      { GATEWAY_RUST_BINARY: "   ", CARGO_TARGET_DIR: "\t\n " },
      (path) => {
        checked.push(path);
        return path === DEFAULT_BINARY;
      },
    );

    expect(resolved).toBe(DEFAULT_BINARY);
    expect(checked).toEqual([DEFAULT_BINARY]);
  });

  test("throws an error listing all checked deduplicated candidates when missing", () => {
    const explicit = "/missing/gateway-rust";
    expect(() =>
      resolveGatewayBinaryPath(
        {
          GATEWAY_RUST_BINARY: explicit,
          CARGO_TARGET_DIR: "target",
        },
        () => false,
      ),
    ).toThrow(
      `gateway-rust binary missing (checked: ${explicit}, ${DEFAULT_BINARY}). Run 'cargo build -p gateway-rust' first.`,
    );
  });
});
