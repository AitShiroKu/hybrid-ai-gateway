import { describe, expect, test } from "bun:test";
import { REDIS_STREAMS } from "@gateway/shared-types";

describe("workspace integration test harness", () => {
  test("resolves shared-types workspace package", () => {
    expect(REDIS_STREAMS.USAGE_EVENTS).toBe("gateway:usage:events");
  });
});
