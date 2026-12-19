import { createHash } from "node:crypto";
import net from "node:net";
import { resolve } from "node:path";

const LUA_RUNNER_PATH = resolve(import.meta.dir, "redis_lua_runner.lua");

export interface MockStreamEntry {
  id: string;
  fields: Record<string, string>;
}

export interface PublishedMessage {
  channel: string;
  message: string;
  timestampMs: number;
}

interface ConsumerGroupState {
  lastId: string;
  deliveredIds: Set<string>;
  ackedIds: Set<string>;
}

interface LuaRunOutput {
  ok: boolean;
  result?: unknown;
  error?: string;
  kv?: Record<string, string>;
  hashes?: Record<string, Record<string, string>>;
  zsets?: Record<string, Record<string, number>>;
  ttls?: Record<string, number>;
}

function parseZSetBound(raw: string): { value: number; exclusive: boolean } {
  const lower = raw.toLowerCase();
  if (lower === "-inf") return { value: -Infinity, exclusive: false };
  if (lower === "+inf" || lower === "inf") return { value: Infinity, exclusive: false };
  const exclusive = raw.startsWith("(");
  const numStr = exclusive ? raw.slice(1) : raw;
  const value = Number(numStr);
  if (Number.isNaN(value)) {
    throw new Error("ERR min or max is not a float");
  }
  return { value, exclusive };
}

function encodeSimpleString(s: string): Buffer {
  return Buffer.from(`+${s}\r\n`, "utf8");
}

function encodeError(msg: string): Buffer {
  return Buffer.from(`-${msg}\r\n`, "utf8");
}

function encodeInt(n: number | bigint): Buffer {
  return Buffer.from(`:${n.toString()}\r\n`, "utf8");
}

function encodeBulkString(s: string | null): Buffer {
  if (s === null) {
    return Buffer.from("$-1\r\n", "utf8");
  }
  const body = Buffer.from(s, "utf8");
  return Buffer.concat([
    Buffer.from(`$${body.length}\r\n`, "utf8"),
    body,
    Buffer.from("\r\n", "utf8"),
  ]);
}

function encodeArray(items: Buffer[]): Buffer {
  return Buffer.concat([
    Buffer.from(`*${items.length}\r\n`, "utf8"),
    ...items,
  ]);
}

function encodeLuaValue(val: unknown): Buffer {
  if (val === null || val === undefined || val === false) {
    return encodeBulkString(null);
  }
  if (val === true) {
    return encodeInt(1);
  }
  if (typeof val === "number") {
    return encodeInt(Math.trunc(val));
  }
  if (typeof val === "string") {
    return encodeBulkString(val);
  }
  if (Array.isArray(val)) {
    return encodeArray(val.map((item) => encodeLuaValue(item)));
  }
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if (typeof obj.ok === "string") return encodeSimpleString(obj.ok);
    if (typeof obj.err === "string") return encodeError(obj.err);
  }
  return encodeBulkString(String(val));
}

function tryParseRespCommands(
  buffer: Buffer,
): { commands: string[][]; remaining: Buffer } {
  const commands: string[][] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const first = buffer[offset];
    if (first === 42 /* '*' */) {
      const lineEnd = buffer.indexOf("\r\n", offset);
      if (lineEnd === -1) break;
      const count = Number.parseInt(
        buffer.subarray(offset + 1, lineEnd).toString("utf8"),
        10,
      );
      if (!Number.isFinite(count) || count < 0) {
        offset = lineEnd + 2;
        continue;
      }
      let cursor = lineEnd + 2;
      const args: string[] = [];
      let complete = true;
      for (let i = 0; i < count; i++) {
        if (cursor >= buffer.length || buffer[cursor] !== 36 /* '$' */) {
          complete = false;
          break;
        }
        const bulkLineEnd = buffer.indexOf("\r\n", cursor);
        if (bulkLineEnd === -1) {
          complete = false;
          break;
        }
        const byteLen = Number.parseInt(
          buffer.subarray(cursor + 1, bulkLineEnd).toString("utf8"),
          10,
        );
        const bodyStart = bulkLineEnd + 2;
        const bodyEnd = bodyStart + byteLen;
        if (bodyEnd + 2 > buffer.length) {
          complete = false;
          break;
        }
        args.push(buffer.subarray(bodyStart, bodyEnd).toString("utf8"));
        cursor = bodyEnd + 2;
      }
      if (!complete) break;
      commands.push(args);
      offset = cursor;
    } else {
      // Inline command support (e.g. "PING\r\n")
      const lineEnd = buffer.indexOf("\r\n", offset);
      if (lineEnd === -1) break;
      const line = buffer.subarray(offset, lineEnd).toString("utf8").trim();
      offset = lineEnd + 2;
      if (line.length > 0) {
        commands.push(line.split(/\s+/));
      }
    }
  }

  return { commands, remaining: buffer.subarray(offset) };
}

/**
 * Local RESP2 TCP test server used when Docker Redis 7 is unavailable.
 * Executes REAL Redis Lua scripts (`budget_hold.lua`, `budget_settle.lua`, etc.)
 * atomically through stock `luajit` + `tests/mocks/redis_lua_runner.lua`.
 *
 * Clearly NOT a substitute for full Redis 7 persistence/cluster testing;
 * reported honestly in test output whenever Docker daemon is offline.
 */
export class MockRedisServer {
  readonly server: net.Server;
  readonly kv = new Map<string, string>();
  readonly hashes = new Map<string, Map<string, string>>();
  readonly zsets = new Map<string, Map<string, number>>();
  readonly expiryMs = new Map<string, number>();
  readonly streams = new Map<string, MockStreamEntry[]>();
  readonly published: PublishedMessage[] = [];
  evalCount = 0;
  port = 0;
  url = "";

  private readonly scripts = new Map<string, string>();
  private readonly streamSeq = new Map<string, number>();
  private readonly consumerGroups = new Map<string, ConsumerGroupState>();
  private readonly subscribers = new Map<string, Set<net.Socket>>();
  private readonly openSockets = new Set<net.Socket>();

  constructor() {
    this.server = net.createServer((socket) => this.handleConnection(socket));
  }

  async start(): Promise<string> {
    await new Promise<void>((resolveStart, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to bind mock Redis server"));
          return;
        }
        this.port = addr.port;
        this.url = `redis://127.0.0.1:${this.port}`;
        resolveStart();
      });
    });
    return this.url;
  }

  async close(): Promise<void> {
    for (const sock of this.openSockets) {
      sock.destroy();
    }
    this.openSockets.clear();
    this.subscribers.clear();
    await new Promise<void>((resolveClose) => {
      this.server.close(() => resolveClose());
    });
  }

  reset(): void {
    this.kv.clear();
    this.hashes.clear();
    this.zsets.clear();
    this.expiryMs.clear();
    this.streams.clear();
    this.streamSeq.clear();
    this.consumerGroups.clear();
    this.published.length = 0;
    this.evalCount = 0;
  }

  getHashSnapshot(key: string): Record<string, string> {
    this.evictIfExpired(key);
    const map = this.hashes.get(key);
    if (!map) return {};
    return Object.fromEntries(map.entries());
  }

  getZSetSnapshot(key: string): Record<string, number> {
    this.evictIfExpired(key);
    const map = this.zsets.get(key);
    if (!map) return {};
    return Object.fromEntries(map.entries());
  }

  getStringSnapshot(key: string): string | null {
    this.evictIfExpired(key);
    return this.kv.get(key) ?? null;
  }

  getStreamEntries(stream: string): MockStreamEntry[] {
    return [...(this.streams.get(stream) ?? [])];
  }

  setString(key: string, value: string, ttlSeconds?: number): void {
    this.hashes.delete(key);
    this.zsets.delete(key);
    this.kv.set(key, value);
    if (ttlSeconds && ttlSeconds > 0) {
      this.expiryMs.set(key, Date.now() + ttlSeconds * 1000);
    } else {
      this.expiryMs.delete(key);
    }
  }

  setHash(key: string, fields: Record<string, string>): void {
    this.kv.delete(key);
    this.zsets.delete(key);
    const map = this.hashes.get(key) ?? new Map<string, string>();
    for (const [k, v] of Object.entries(fields)) {
      map.set(k, v);
    }
    this.hashes.set(key, map);
  }

  publishEvent(channel: string, message: string): number {
    this.published.push({ channel, message, timestampMs: Date.now() });
    const subs = this.subscribers.get(channel);
    if (!subs || subs.size === 0) return 0;
    const frame = encodeArray([
      encodeBulkString("message"),
      encodeBulkString(channel),
      encodeBulkString(message),
    ]);
    let delivered = 0;
    for (const sock of subs) {
      if (!sock.destroyed) {
        sock.write(frame);
        delivered += 1;
      }
    }
    return delivered;
  }

  private keyExists(key: string): boolean {
    return this.kv.has(key) || this.hashes.has(key) || this.zsets.has(key);
  }

  private evictIfExpired(key: string): void {
    const exp = this.expiryMs.get(key);
    if (exp !== undefined && Date.now() >= exp) {
      this.kv.delete(key);
      this.hashes.delete(key);
      this.zsets.delete(key);
      this.expiryMs.delete(key);
    }
  }

  private ttlSecondsOf(key: string): number {
    this.evictIfExpired(key);
    if (!this.keyExists(key)) return -2;
    const exp = this.expiryMs.get(key);
    if (exp === undefined) return -1;
    return Math.max(0, Math.ceil((exp - Date.now()) / 1000));
  }

  private handleConnection(socket: net.Socket): void {
    this.openSockets.add(socket);
    let buffer: Buffer = Buffer.alloc(0);
    const subscribedChannels = new Set<string>();

    const cleanup = () => {
      this.openSockets.delete(socket);
      for (const ch of subscribedChannels) {
        this.subscribers.get(ch)?.delete(socket);
      }
      subscribedChannels.clear();
    };

    socket.on("close", cleanup);
    socket.on("error", cleanup);

    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const { commands, remaining } = tryParseRespCommands(buffer);
      buffer = remaining;

      for (const args of commands) {
        if (args.length === 0) continue;
        const reply = this.executeCommand(socket, subscribedChannels, args);
        if (reply && !socket.destroyed) {
          socket.write(reply);
        }
      }
    });
  }

  private executeLuaScript(
    script: string,
    keys: string[],
    argv: string[],
  ): Buffer {
    this.evalCount += 1;
    const now = Date.now();
    // Snapshot only keys referenced + purge expired ones first
    const kvObj: Record<string, string> = {};
    const hashesObj: Record<string, Record<string, string>> = {};
    const zsetsObj: Record<string, Record<string, number>> = {};
    const ttlsObj: Record<string, number> = {};

    for (const k of keys) {
      this.evictIfExpired(k);
      if (this.kv.has(k)) kvObj[k] = this.kv.get(k)!;
      if (this.hashes.has(k)) {
        hashesObj[k] = Object.fromEntries(this.hashes.get(k)!.entries());
      }
      if (this.zsets.has(k)) {
        zsetsObj[k] = Object.fromEntries(this.zsets.get(k)!.entries());
      }
      const exp = this.expiryMs.get(k);
      if (exp !== undefined) {
        ttlsObj[k] = Math.max(0, Math.ceil((exp - now) / 1000));
      }
    }

    const inputJson = JSON.stringify({
      script,
      keys,
      argv,
      kv: kvObj,
      hashes: hashesObj,
      zsets: zsetsObj,
      ttls: ttlsObj,
    });

    const proc = Bun.spawnSync(["luajit", LUA_RUNNER_PATH], {
      stdin: Buffer.from(inputJson, "utf8"),
      stdout: "pipe",
      stderr: "pipe",
    });

    if (proc.exitCode !== 0) {
      const stderr = proc.stderr.toString("utf8").trim();
      return encodeError(`ERR luajit runner failed: ${stderr}`);
    }

    const rawOut = proc.stdout.toString("utf8");
    let parsed: LuaRunOutput;
    try {
      parsed = JSON.parse(rawOut) as LuaRunOutput;
    } catch {
      return encodeError(`ERR malformed luajit output: ${rawOut.slice(0, 120)}`);
    }

    if (!parsed.ok) {
      return encodeError(`ERR ${parsed.error ?? "lua script error"}`);
    }

    // Apply mutated state atomically back into MockRedisServer
    const nextKvMap = parsed.kv && !Array.isArray(parsed.kv) ? parsed.kv : {};
    const nextHashesMap =
      parsed.hashes && !Array.isArray(parsed.hashes) ? parsed.hashes : {};
    const nextZsetsMap =
      parsed.zsets && !Array.isArray(parsed.zsets) ? parsed.zsets : {};
    const nextTtlsMap =
      parsed.ttls && !Array.isArray(parsed.ttls) ? parsed.ttls : {};

    const touched = new Set<string>([
      ...keys,
      ...Object.keys(nextKvMap),
      ...Object.keys(nextHashesMap),
      ...Object.keys(nextZsetsMap),
    ]);
    for (const k of touched) {
      const nextStr = nextKvMap[k];
      const nextHash = nextHashesMap[k];
      const nextZSetRaw = nextZsetsMap[k];
      const nextZSet =
        nextZSetRaw && !Array.isArray(nextZSetRaw) && Object.keys(nextZSetRaw).length > 0
          ? nextZSetRaw
          : undefined;
      if (nextStr !== undefined) {
        this.kv.set(k, String(nextStr));
        this.hashes.delete(k);
        this.zsets.delete(k);
      } else if (nextHash !== undefined) {
        this.hashes.set(
          k,
          new Map(
            Object.entries(nextHash).map(([fk, fv]) => [fk, String(fv)]),
          ),
        );
        this.kv.delete(k);
        this.zsets.delete(k);
      } else if (nextZSet !== undefined) {
        this.zsets.set(
          k,
          new Map(
            Object.entries(nextZSet).map(([member, score]) => [member, Number(score)]),
          ),
        );
        this.kv.delete(k);
        this.hashes.delete(k);
      } else if (keys.includes(k)) {
        this.kv.delete(k);
        this.hashes.delete(k);
        this.zsets.delete(k);
        this.expiryMs.delete(k);
      }
      const ttl = nextTtlsMap[k];
      if (
        typeof ttl === "number" &&
        ttl > 0 &&
        (nextStr !== undefined || nextHash !== undefined || nextZSet !== undefined)
      ) {
        this.expiryMs.set(k, now + ttl * 1000);
      }
    }

    return encodeLuaValue(parsed.result);
  }

  private executeCommand(
    socket: net.Socket,
    subscribedChannels: Set<string>,
    args: string[],
  ): Buffer | null {
    const cmd = (args[0] ?? "").toUpperCase();

    switch (cmd) {
      case "PING":
        if (subscribedChannels.size > 0) {
          return encodeArray([
            encodeBulkString("pong"),
            encodeBulkString(args[1] ?? ""),
          ]);
        }
        return args[1] ? encodeBulkString(args[1]) : encodeSimpleString("PONG");
      case "ECHO":
        return encodeBulkString(args[1] ?? "");
      case "QUIT":
        socket.end(encodeSimpleString("OK"));
        return null;
      case "SELECT":
      case "CLIENT":
      case "AUTH":
        return encodeSimpleString("OK");
      case "HELLO":
        return encodeError("ERR unknown command 'HELLO'");
      case "INFO":
        return encodeBulkString("redis_version:7.0.0-mock\r\n");

      case "GET": {
        const key = args[1] ?? "";
        this.evictIfExpired(key);
        return encodeBulkString(this.kv.get(key) ?? null);
      }
      case "SET": {
        const key = args[1] ?? "";
        const val = args[2] ?? "";
        let ttlSeconds: number | undefined;
        let nx = false;
        for (let i = 3; i < args.length; i++) {
          const opt = (args[i] ?? "").toUpperCase();
          if (opt === "EX" && args[i + 1]) {
            ttlSeconds = Number.parseInt(args[i + 1]!, 10);
            i += 1;
          } else if (opt === "PX" && args[i + 1]) {
            ttlSeconds = Math.ceil(Number.parseInt(args[i + 1]!, 10) / 1000);
            i += 1;
          } else if (opt === "NX") {
            nx = true;
          }
        }
        this.evictIfExpired(key);
        if (nx && this.keyExists(key)) {
          return encodeBulkString(null);
        }
        this.setString(key, val, ttlSeconds);
        return encodeSimpleString("OK");
      }
      case "SETEX": {
        const key = args[1] ?? "";
        const ttl = Number.parseInt(args[2] ?? "0", 10);
        const val = args[3] ?? "";
        this.setString(key, val, ttl > 0 ? ttl : undefined);
        return encodeSimpleString("OK");
      }
      case "PSETEX": {
        const key = args[1] ?? "";
        const pttl = Number.parseInt(args[2] ?? "0", 10);
        const val = args[3] ?? "";
        this.setString(key, val, pttl > 0 ? Math.ceil(pttl / 1000) : undefined);
        return encodeSimpleString("OK");
      }
      case "DEL": {
        let count = 0;
        for (let i = 1; i < args.length; i++) {
          const key = args[i]!;
          this.evictIfExpired(key);
          const deleted =
            this.kv.delete(key) || this.hashes.delete(key) || this.zsets.delete(key);
          if (deleted) {
            this.expiryMs.delete(key);
            count += 1;
          }
        }
        return encodeInt(count);
      }
      case "EXISTS": {
        let count = 0;
        for (let i = 1; i < args.length; i++) {
          const key = args[i]!;
          this.evictIfExpired(key);
          if (this.keyExists(key)) count += 1;
        }
        return encodeInt(count);
      }
      case "EXPIRE": {
        const key = args[1] ?? "";
        const ttl = Number.parseInt(args[2] ?? "0", 10);
        this.evictIfExpired(key);
        if (!this.keyExists(key)) return encodeInt(0);
        this.expiryMs.set(key, Date.now() + ttl * 1000);
        return encodeInt(1);
      }
      case "TTL":
        return encodeInt(this.ttlSecondsOf(args[1] ?? ""));

      case "INCR":
      case "INCRBY": {
        const key = args[1] ?? "";
        const delta = cmd === "INCR" ? 1n : BigInt(args[2] ?? "0");
        this.evictIfExpired(key);
        const cur = BigInt(this.kv.get(key) ?? "0");
        const next = cur + delta;
        this.kv.set(key, next.toString());
        return encodeInt(next);
      }

      case "HGET": {
        const key = args[1] ?? "";
        const field = args[2] ?? "";
        this.evictIfExpired(key);
        return encodeBulkString(this.hashes.get(key)?.get(field) ?? null);
      }
      case "HMGET": {
        const key = args[1] ?? "";
        this.evictIfExpired(key);
        const h = this.hashes.get(key);
        const out: Buffer[] = [];
        for (let i = 2; i < args.length; i++) {
          out.push(encodeBulkString(h?.get(args[i]!) ?? null));
        }
        return encodeArray(out);
      }
      case "HGETALL": {
        const key = args[1] ?? "";
        this.evictIfExpired(key);
        const h = this.hashes.get(key);
        if (!h) return encodeArray([]);
        const out: Buffer[] = [];
        for (const [k, v] of h.entries()) {
          out.push(encodeBulkString(k), encodeBulkString(v));
        }
        return encodeArray(out);
      }
      case "HSET": {
        const key = args[1] ?? "";
        this.evictIfExpired(key);
        this.kv.delete(key);
        this.zsets.delete(key);
        const h = this.hashes.get(key) ?? new Map<string, string>();
        let added = 0;
        for (let i = 2; i + 1 < args.length; i += 2) {
          const fk = args[i]!;
          const fv = args[i + 1]!;
          if (!h.has(fk)) added += 1;
          h.set(fk, fv);
        }
        this.hashes.set(key, h);
        return encodeInt(added);
      }
      case "HSETNX": {
        const key = args[1] ?? "";
        const fk = args[2] ?? "";
        const fv = args[3] ?? "";
        this.evictIfExpired(key);
        this.kv.delete(key);
        this.zsets.delete(key);
        const h = this.hashes.get(key) ?? new Map<string, string>();
        if (h.has(fk)) return encodeInt(0);
        h.set(fk, fv);
        this.hashes.set(key, h);
        return encodeInt(1);
      }
      case "HINCRBY": {
        const key = args[1] ?? "";
        const fk = args[2] ?? "";
        const delta = BigInt(args[3] ?? "0");
        this.evictIfExpired(key);
        this.kv.delete(key);
        this.zsets.delete(key);
        const h = this.hashes.get(key) ?? new Map<string, string>();
        const next = BigInt(h.get(fk) ?? "0") + delta;
        h.set(fk, next.toString());
        this.hashes.set(key, h);
        return encodeInt(next);
      }

      case "ZADD": {
        const key = args[1] ?? "";
        this.evictIfExpired(key);
        this.kv.delete(key);
        this.hashes.delete(key);
        const z = this.zsets.get(key) ?? new Map<string, number>();
        let added = 0;
        for (let i = 2; i + 1 < args.length; i += 2) {
          const score = Number(args[i]);
          if (Number.isNaN(score)) {
            return encodeError("ERR value is not a valid float");
          }
          const member = args[i + 1]!;
          if (!z.has(member)) added += 1;
          z.set(member, score);
        }
        if (z.size > 0) this.zsets.set(key, z);
        return encodeInt(added);
      }
      case "ZREM": {
        const key = args[1] ?? "";
        this.evictIfExpired(key);
        const z = this.zsets.get(key);
        if (!z) return encodeInt(0);
        let removed = 0;
        for (let i = 2; i < args.length; i++) {
          if (z.delete(args[i]!)) removed += 1;
        }
        if (z.size === 0) {
          this.zsets.delete(key);
          this.expiryMs.delete(key);
        }
        return encodeInt(removed);
      }
      case "ZSCORE": {
        const key = args[1] ?? "";
        const member = args[2] ?? "";
        this.evictIfExpired(key);
        const score = this.zsets.get(key)?.get(member);
        return encodeBulkString(score === undefined ? null : String(score));
      }
      case "ZCARD": {
        const key = args[1] ?? "";
        this.evictIfExpired(key);
        return encodeInt(this.zsets.get(key)?.size ?? 0);
      }
      case "ZRANGEBYSCORE": {
        const key = args[1] ?? "";
        const minRaw = args[2] ?? "-inf";
        const maxRaw = args[3] ?? "+inf";
        this.evictIfExpired(key);
        let minBound: { value: number; exclusive: boolean };
        let maxBound: { value: number; exclusive: boolean };
        try {
          minBound = parseZSetBound(minRaw);
          maxBound = parseZSetBound(maxRaw);
        } catch (err) {
          return encodeError(err instanceof Error ? err.message : "ERR min or max is not a float");
        }
        let offset = 0;
        let limitCount = -1;
        for (let i = 4; i < args.length; i++) {
          const tok = (args[i] ?? "").toUpperCase();
          if (tok === "LIMIT") {
            offset = Number.parseInt(args[i + 1] ?? "0", 10);
            limitCount = Number.parseInt(args[i + 2] ?? "0", 10);
            i += 2;
          } else {
            return encodeError(`ERR unsupported ZRANGEBYSCORE option '${tok}'`);
          }
        }
        const z = this.zsets.get(key);
        if (!z || limitCount === 0 || offset < 0) {
          return encodeArray([]);
        }
        const entries = [...z.entries()]
          .filter(([, score]) => {
            const geMin = minBound.exclusive ? score > minBound.value : score >= minBound.value;
            const leMax = maxBound.exclusive ? score < maxBound.value : score <= maxBound.value;
            return geMin && leMax;
          })
          .sort((a, b) => (a[1] !== b[1] ? a[1] - b[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        const sliced =
          limitCount > 0 ? entries.slice(offset, offset + limitCount) : entries.slice(offset);
        return encodeArray(sliced.map(([member]) => encodeBulkString(member)));
      }

      case "SUBSCRIBE": {
        const frames: Buffer[] = [];
        for (let i = 1; i < args.length; i++) {
          const ch = args[i]!;
          subscribedChannels.add(ch);
          let set = this.subscribers.get(ch);
          if (!set) {
            set = new Set();
            this.subscribers.set(ch, set);
          }
          set.add(socket);
          frames.push(
            encodeArray([
              encodeBulkString("subscribe"),
              encodeBulkString(ch),
              encodeInt(subscribedChannels.size),
            ]),
          );
        }
        return Buffer.concat(frames);
      }
      case "UNSUBSCRIBE": {
        const channels =
          args.length > 1 ? args.slice(1) : [...subscribedChannels];
        const frames: Buffer[] = [];
        for (const ch of channels) {
          subscribedChannels.delete(ch);
          this.subscribers.get(ch)?.delete(socket);
          frames.push(
            encodeArray([
              encodeBulkString("unsubscribe"),
              encodeBulkString(ch),
              encodeInt(subscribedChannels.size),
            ]),
          );
        }
        return frames.length > 0 ? Buffer.concat(frames) : encodeSimpleString("OK");
      }
      case "PUBLISH": {
        const count = this.publishEvent(args[1] ?? "", args[2] ?? "");
        return encodeInt(count);
      }

      case "SCRIPT": {
        const sub = (args[1] ?? "").toUpperCase();
        if (sub === "LOAD") {
          const script = args[2] ?? "";
          const sha = createHash("sha1").update(script).digest("hex");
          this.scripts.set(sha, script);
          return encodeBulkString(sha);
        }
        if (sub === "EXISTS") {
          return encodeArray(
            args.slice(2).map((sha) => encodeInt(this.scripts.has(sha) ? 1 : 0)),
          );
        }
        return encodeSimpleString("OK");
      }
      case "EVAL": {
        const script = args[1] ?? "";
        const numKeys = Number.parseInt(args[2] ?? "0", 10);
        const keys = args.slice(3, 3 + numKeys);
        const argv = args.slice(3 + numKeys);
        return this.executeLuaScript(script, keys, argv);
      }
      case "EVALSHA": {
        const sha = args[1] ?? "";
        const script = this.scripts.get(sha);
        if (!script) {
          return encodeError("NOSCRIPT No matching script. Please use EVAL.");
        }
        const numKeys = Number.parseInt(args[2] ?? "0", 10);
        const keys = args.slice(3, 3 + numKeys);
        const argv = args.slice(3 + numKeys);
        return this.executeLuaScript(script, keys, argv);
      }

      case "XADD": {
        const stream = args[1] ?? "";
        let idx = 2;
        let maxLen: number | null = null;
        while (idx < args.length) {
          const tok = (args[idx] ?? "").toUpperCase();
          if (tok === "MAXLEN") {
            idx += 1;
            if (args[idx] === "~" || args[idx] === "=") idx += 1;
            maxLen = Number.parseInt(args[idx] ?? "0", 10);
            idx += 1;
          } else {
            break;
          }
        }
        const idToken = args[idx] ?? "*";
        idx += 1;
        const seq = (this.streamSeq.get(stream) ?? 0) + 1;
        this.streamSeq.set(stream, seq);
        const id = idToken === "*" ? `${Date.now()}-${seq}` : idToken;
        const fields: Record<string, string> = {};
        for (; idx + 1 < args.length; idx += 2) {
          fields[args[idx]!] = args[idx + 1]!;
        }
        const list = this.streams.get(stream) ?? [];
        list.push({ id, fields });
        if (maxLen && maxLen > 0 && list.length > maxLen) {
          list.splice(0, list.length - maxLen);
        }
        this.streams.set(stream, list);
        return encodeBulkString(id);
      }
      case "XLEN":
        return encodeInt(this.streams.get(args[1] ?? "")?.length ?? 0);
      case "XRANGE": {
        const list = this.streams.get(args[1] ?? "") ?? [];
        return encodeArray(
          list.map((entry) => {
            const flat: Buffer[] = [];
            for (const [k, v] of Object.entries(entry.fields)) {
              flat.push(encodeBulkString(k), encodeBulkString(v));
            }
            return encodeArray([encodeBulkString(entry.id), encodeArray(flat)]);
          }),
        );
      }
      case "XGROUP": {
        const sub = (args[1] ?? "").toUpperCase();
        if (sub === "CREATE") {
          const stream = args[2] ?? "";
          const group = args[3] ?? "";
          const gk = `${stream}::${group}`;
          if (this.consumerGroups.has(gk)) {
            return encodeError("BUSYGROUP Consumer Group name already exists");
          }
          this.consumerGroups.set(gk, {
            lastId: args[4] ?? "0-0",
            deliveredIds: new Set(),
            ackedIds: new Set(),
          });
          if (!this.streams.has(stream)) this.streams.set(stream, []);
          return encodeSimpleString("OK");
        }
        return encodeSimpleString("OK");
      }
      case "XREADGROUP": {
        // Minimal support for XREADGROUP GROUP g c [COUNT n] [BLOCK ms] STREAMS s >
        const group = args[2] ?? "";
        const streamsIdx = args.findIndex((a) => a.toUpperCase() === "STREAMS");
        if (streamsIdx === -1 || !args[streamsIdx + 1]) {
          return encodeBulkString(null);
        }
        const stream = args[streamsIdx + 1]!;
        const gk = `${stream}::${group}`;
        const state = this.consumerGroups.get(gk);
        const list = this.streams.get(stream) ?? [];
        const unread = list.filter((e) => !state?.deliveredIds.has(e.id));
        if (unread.length === 0) return encodeBulkString(null);
        for (const e of unread) state?.deliveredIds.add(e.id);
        return encodeArray([
          encodeArray([
            encodeBulkString(stream),
            encodeArray(
              unread.map((entry) => {
                const flat: Buffer[] = [];
                for (const [k, v] of Object.entries(entry.fields)) {
                  flat.push(encodeBulkString(k), encodeBulkString(v));
                }
                return encodeArray([encodeBulkString(entry.id), encodeArray(flat)]);
              }),
            ),
          ]),
        ]);
      }
      case "XACK": {
        const stream = args[1] ?? "";
        const group = args[2] ?? "";
        const state = this.consumerGroups.get(`${stream}::${group}`);
        let acked = 0;
        for (let i = 3; i < args.length; i++) {
          const id = args[i]!;
          if (state && !state.ackedIds.has(id)) {
            state.ackedIds.add(id);
            acked += 1;
          }
        }
        return encodeInt(acked);
      }

      default:
        return encodeError(`ERR unsupported command '${cmd}' in MockRedisServer`);
    }
  }
}
