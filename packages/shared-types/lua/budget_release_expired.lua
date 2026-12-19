-- budget_release_expired.lua
-- Atomically refunds an expired budget hold and removes its expiring sorted-set entry.
-- Guarantees single-shot release by deleting gw:hold:{hold_id} and removing hold_id from
-- gw:holds:expiring inside the same atomic Lua execution.
--
-- KEYS:
--   1: gw:holds:expiring
--   2: gw:hold:{hold_id}
--   3: gw:bal:{team_id}
--   4: gw:key_spend:{virtual_key_id}
--
-- ARGV:
--   1: hold_id
--   2: now_ms (epoch ms non-negative safe 53-bit integer string)
--   3: team_id (optional if hold hash already absent)
--   4: virtual_key_id (optional if hold hash already absent)
--
-- Returns:
--   Success: { 1, "RELEASED", released_micro_str, new_available_micro_str }
--   Failure: { 0, ERROR_CODE, detail_str }

local MAX_SAFE_INT = 9007199254740991

local function fmt_int(n)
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
  return n
end

local expiring_key = KEYS[1] or ""
local hold_key = KEYS[2] or ""
local bal_key = KEYS[3] or ""
local key_spend_key = KEYS[4] or ""

local hold_id = ARGV[1] or ""
local now_ms = parse_nonneg_safe_int(ARGV[2])
local expected_team_id = ARGV[3] or ""
local expected_key_id = ARGV[4] or ""

if expiring_key == "" or hold_key == "" or hold_id == "" then
  return { 0, "INVALID_ARGUMENT", "expiring key, hold key, and hold_id required" }
end
if not now_ms then
  return { 0, "INVALID_ARGUMENT", "now_ms must be non-negative safe integer" }
end

local score_raw = redis.call("ZSCORE", expiring_key, hold_id)
if score_raw then
  local score_num = tonumber(score_raw)
  if score_num ~= nil and score_num == score_num and score_num > now_ms then
    return { 0, "NOT_EXPIRED", fmt_int(score_num) }
  end
end

local hold_vals = redis.call("HMGET", hold_key, "team_id", "virtual_key_id", "amount_micro", "expires_at_ms")
local hold_team_id = hold_vals[1]
local hold_key_id = hold_vals[2]
local hold_amount_raw = hold_vals[3]
local hold_expires_raw = hold_vals[4]

if not hold_amount_raw then
  redis.call("ZREM", expiring_key, hold_id)
  return { 0, "HOLD_NOT_FOUND", "cleaned stale expiring member" }
end

if hold_expires_raw then
  local hold_expires_num = tonumber(hold_expires_raw)
  if hold_expires_num ~= nil and hold_expires_num == hold_expires_num and hold_expires_num > now_ms then
    return { 0, "NOT_EXPIRED", hold_expires_raw }
  end
end

if (expected_team_id ~= "" and hold_team_id ~= expected_team_id)
  or (expected_key_id ~= "" and hold_key_id ~= expected_key_id) then
  return { 0, "HOLD_MISMATCH", "hold owner mismatch" }
end

local held = parse_nonneg_safe_int(hold_amount_raw)
if not held then
  return { 0, "INVALID_ARGUMENT", "stored hold amount_micro must be non-negative safe integer" }
end

if bal_key == "" or key_spend_key == "" then
  return { 0, "INVALID_ARGUMENT", "team balance and key spend keys required to release hold" }
end

-- Delete hold hash and expiring index member FIRST to prevent duplicate refund or settlement
redis.call("DEL", hold_key)
redis.call("ZREM", expiring_key, hold_id)

local held_str = fmt_int(held)
local new_available = redis.call("HINCRBY", bal_key, "available_micro", held_str)

local cur_reserved = tonumber(redis.call("HGET", bal_key, "reserved_micro") or "0") or 0
if cur_reserved ~= cur_reserved or cur_reserved == math.huge or cur_reserved == -math.huge then
  cur_reserved = 0
end
local new_reserved = cur_reserved - held
if new_reserved < 0 then
  new_reserved = 0
end
redis.call("HSET", bal_key, "reserved_micro", fmt_int(new_reserved))
redis.call("HINCRBY", bal_key, "version", 1)

local cur_key_reserved = tonumber(redis.call("HGET", key_spend_key, "reserved_micro") or "0") or 0
if cur_key_reserved ~= cur_key_reserved or cur_key_reserved == math.huge or cur_key_reserved == -math.huge then
  cur_key_reserved = 0
end
local new_key_reserved = cur_key_reserved - held
if new_key_reserved < 0 then
  new_key_reserved = 0
end
redis.call("HSET", key_spend_key, "reserved_micro", fmt_int(new_key_reserved))

return { 1, "RELEASED", held_str, fmt_int(new_available) }
