-- budget_settle.lua
-- Atomically settles a prior budget hold exactly once.
-- Deletes gw:hold:{hold_id} and removes hold_id from gw:holds:expiring FIRST so
-- double-settlement and duplicate expiry refund are impossible.
--
-- KEYS:
--   1: gw:hold:{hold_id}
--   2: gw:bal:{team_id}
--   3: gw:key_spend:{virtual_key_id}
--   4: gw:holds:expiring
--
-- ARGV:
--   1: actual_cost_micro (non-negative safe 53-bit integer string)
--   2: team_id (must match hold's team_id)
--   3: virtual_key_id (must match hold's virtual_key_id)
--   4: hold_id (optional fallback: strips "gw:hold:" prefix from KEYS[1])
--
-- Overshoot semantics:
--   - delta = held - actual_cost_micro
--   - Team reserved_micro and key reserved_micro are decremented by held and clamped to >= 0.
--   - Team available_micro is adjusted by signed delta (NOT clamped to 0 on overshoot so real
--     provider overdraft debt is preserved and future budget_hold.lua calls reject with
--     INSUFFICIENT_BALANCE until topped up).
--
-- Returns:
--   Success: { 1, "OK", new_available_micro_str, delta_micro_str, overshoot_micro_str }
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

local actual_cost = parse_nonneg_safe_int(ARGV[1])
local team_id = ARGV[2] or ""
local virtual_key_id = ARGV[3] or ""
local hold_key = KEYS[1] or ""
local expiring_key = KEYS[4] or ""
local hold_id = ARGV[4] or ""

if hold_id == "" and hold_key:sub(1, 8) == "gw:hold:" then
  hold_id = hold_key:sub(9)
end

if team_id == "" or virtual_key_id == "" then
  return { 0, "INVALID_ARGUMENT", "team_id and virtual_key_id required" }
end
if not actual_cost then
  return { 0, "INVALID_ARGUMENT", "actual_cost_micro must be non-negative safe integer" }
end

local hold_vals = redis.call("HMGET", KEYS[1], "team_id", "virtual_key_id", "amount_micro")
local hold_team_id = hold_vals[1]
local hold_key_id = hold_vals[2]
local hold_amount_raw = hold_vals[3]

if not hold_amount_raw then
  return { 0, "HOLD_NOT_FOUND", "hold missing, expired, or already settled" }
end

if hold_team_id ~= team_id or hold_key_id ~= virtual_key_id then
  return { 0, "HOLD_MISMATCH", "hold owner mismatch" }
end

local held = parse_nonneg_safe_int(hold_amount_raw)
if not held then
  return { 0, "INVALID_ARGUMENT", "stored hold amount_micro must be non-negative safe integer" }
end

-- Delete hold key and remove expiring index member FIRST to guarantee single-shot settlement
redis.call("DEL", KEYS[1])
if expiring_key ~= "" and hold_id ~= "" then
  redis.call("ZREM", expiring_key, hold_id)
end

local delta = held - actual_cost
local overshoot = 0
if actual_cost > held then
  overshoot = actual_cost - held
end

-- Update team balance (available_micro may go negative on overshoot; reserved_micro clamps >= 0)
local new_available = redis.call("HINCRBY", KEYS[2], "available_micro", fmt_int(delta))

local cur_reserved = tonumber(redis.call("HGET", KEYS[2], "reserved_micro") or "0") or 0
if cur_reserved ~= cur_reserved or cur_reserved == math.huge or cur_reserved == -math.huge then
  cur_reserved = 0
end
local new_reserved = cur_reserved - held
if new_reserved < 0 then
  new_reserved = 0
end
redis.call("HSET", KEYS[2], "reserved_micro", fmt_int(new_reserved))
redis.call("HINCRBY", KEYS[2], "version", 1)

-- Update virtual key spend tracking (reserved clamps >= 0; spent increments by actual_cost)
local cur_key_reserved = tonumber(redis.call("HGET", KEYS[3], "reserved_micro") or "0") or 0
if cur_key_reserved ~= cur_key_reserved or cur_key_reserved == math.huge or cur_key_reserved == -math.huge then
  cur_key_reserved = 0
end
local new_key_reserved = cur_key_reserved - held
if new_key_reserved < 0 then
  new_key_reserved = 0
end
redis.call("HSET", KEYS[3], "reserved_micro", fmt_int(new_key_reserved))
redis.call("HINCRBY", KEYS[3], "spent_micro", fmt_int(actual_cost))

return { 1, "OK", fmt_int(new_available), fmt_int(delta), fmt_int(overshoot) }
