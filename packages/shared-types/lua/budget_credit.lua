-- budget_credit.lua
-- Atomically initializes or credits a team's Redis balance hash.
-- Prevents lost updates when balance hydration races with live budget holds/settlements.
--
-- KEYS:
--   1: gw:bal:{team_id}
--
-- ARGV:
--   1: delta_micro (non-negative safe 53-bit integer string)
--   2: ledger_balance_micro (signed safe 53-bit integer string, used only when initializing)
--
-- Returns:
--   Success: { 1, "CREDITED" | "INITIALIZED" | "EXISTS", available_micro_str, version_str }
--   Failure: { 0, ERROR_CODE, detail_str }

local MAX_SAFE_INT = 9007199254740991

local function fmt_int(n)
  if n == 0 then
    return "0"
  end
  return string.format("%.0f", n)
end

local function parse_nonneg_safe_int(raw)
  if type(raw) ~= "string" or raw:match("^%d+$") == nil then
    return nil
  end
  local n = tonumber(raw)
  if n == nil or n ~= n or n == math.huge or n == -math.huge then
    return nil
  end
  if n < 0 or n > MAX_SAFE_INT or math.floor(n) ~= n then
    return nil
  end
  if n == 0 then
    return 0
  end
  return n
end

local function parse_signed_safe_int(raw)
  if type(raw) ~= "string" or raw:match("^-?%d+$") == nil then
    return nil
  end
  local n = tonumber(raw)
  if n == nil or n ~= n or n == math.huge or n == -math.huge then
    return nil
  end
  if n < -MAX_SAFE_INT or n > MAX_SAFE_INT or math.floor(n) ~= n then
    return nil
  end
  if n == 0 then
    return 0
  end
  return n
end

local bal_key = KEYS[1] or ""
if bal_key == "" then
  return { 0, "INVALID_ARGUMENT", "balance key required" }
end

local delta = parse_nonneg_safe_int(ARGV[1])
if delta == nil then
  return { 0, "INVALID_ARGUMENT", "delta_micro must be non-negative safe integer" }
end

local ledger_bal = parse_signed_safe_int(ARGV[2])
if ledger_bal == nil then
  return { 0, "INVALID_ARGUMENT", "ledger_balance_micro must be signed safe integer" }
end

local cur_avail_raw = redis.call("HGET", bal_key, "available_micro")
if redis.call("EXISTS", bal_key) == 1 and cur_avail_raw ~= false then
  local cur_avail = parse_signed_safe_int(cur_avail_raw)
  if cur_avail == nil then
    return { 0, "INVALID_ARGUMENT", "stored available_micro must be signed safe integer" }
  end
  local cur_ver_raw = redis.call("HGET", bal_key, "version") or "0"
  if delta == 0 then
    return { 1, "EXISTS", fmt_int(cur_avail), cur_ver_raw }
  end
  if cur_avail > MAX_SAFE_INT - delta then
    return { 0, "OVERFLOW", "available_micro would exceed safe 53-bit int" }
  end
  local new_avail = redis.call("HINCRBY", bal_key, "available_micro", fmt_int(delta))
  local new_ver = redis.call("HINCRBY", bal_key, "version", 1)
  return { 1, "CREDITED", fmt_int(new_avail), fmt_int(new_ver) }
end

redis.call(
  "HSET",
  bal_key,
  "available_micro", fmt_int(ledger_bal),
  "reserved_micro", "0",
  "version", "1"
)
return { 1, "INITIALIZED", fmt_int(ledger_bal), "1" }
