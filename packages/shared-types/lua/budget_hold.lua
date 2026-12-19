-- budget_hold.lua
-- Atomically validates virtual key, model ACL, RPM/TPM limits, team balance, and key spend cap,
-- then reserves the budget hold and increments rate-limit counters.
--
-- KEYS:
--   1: gw:vkey:{sha256_hash}
--   2: gw:bal:{team_id}
--   3: gw:key_spend:{virtual_key_id}
--   4: gw:hold:{hold_id}
--   5: gw:rl:rpm:{virtual_key_id}:{minute_bucket}
--   6: gw:rl:tpm:{virtual_key_id}:{minute_bucket}
--   7: gw:holds:expiring
--
-- ARGV:
--   1: model_requested
--   2: hold_amount_micro (non-negative safe 53-bit integer string)
--   3: estimated_tokens (non-negative safe 53-bit integer string)
--   4: now_ms (epoch ms non-negative safe 53-bit integer string)
--   5: hold_ttl_seconds (positive safe 53-bit integer string, default 300)
--   6: team_id (validated against vkey.team_id)
--   7: virtual_key_id (validated against vkey.id)
--   8: rl_ttl_seconds (positive safe 53-bit integer string, default 120)
--   9: hold_id (optional fallback: strips "gw:hold:" prefix from KEYS[4])
--
-- Hold leak protection:
--   - Stores expires_at_ms = now_ms + (hold_ttl_seconds * 1000) in KEYS[4].
--   - Sets Redis safety TTL on KEYS[4] to hold_ttl_seconds * 2.
--   - Indexes hold_id in sorted set KEYS[7] scored by expires_at_ms so the
--     reconciler can atomically refund abandoned holds via budget_release_expired.lua.
--
-- Returns:
--   Success: { 1, "OK", remaining_available_micro_str }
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

local function parse_pos_safe_int(raw)
  local n = parse_nonneg_safe_int(raw)
  if n == nil or n <= 0 then
    return nil
  end
  return n
end

local model_requested = ARGV[1] or ""
local hold_amount = parse_nonneg_safe_int(ARGV[2])
local est_tokens = parse_nonneg_safe_int(ARGV[3])
local now_ms = parse_nonneg_safe_int(ARGV[4])
local hold_ttl = parse_pos_safe_int(ARGV[5])
local team_id = ARGV[6] or ""
local virtual_key_id = ARGV[7] or ""
local rl_ttl = parse_pos_safe_int(ARGV[8])
local hold_key = KEYS[4] or ""
local expiring_key = KEYS[7] or ""
local hold_id = ARGV[9] or ""

if hold_id == "" and hold_key:sub(1, 8) == "gw:hold:" then
  hold_id = hold_key:sub(9)
end

if model_requested == "" or team_id == "" or virtual_key_id == "" then
  return { 0, "INVALID_ARGUMENT", "missing required string argument" }
end
if expiring_key == "" or hold_id == "" then
  return { 0, "INVALID_ARGUMENT", "expiring key and hold_id required" }
end
if not hold_amount then
  return { 0, "INVALID_ARGUMENT", "hold_amount_micro must be non-negative safe integer" }
end
if not est_tokens then
  return { 0, "INVALID_ARGUMENT", "estimated_tokens must be non-negative safe integer" }
end
if not now_ms then
  return { 0, "INVALID_ARGUMENT", "now_ms must be non-negative safe integer" }
end
if not hold_ttl then
  return { 0, "INVALID_ARGUMENT", "hold_ttl_seconds must be positive safe integer" }
end
if not rl_ttl then
  return { 0, "INVALID_ARGUMENT", "rl_ttl_seconds must be positive safe integer" }
end
if hold_ttl > math.floor(MAX_SAFE_INT / 2) or (hold_ttl * 2) > MAX_SAFE_INT then
  return { 0, "INVALID_ARGUMENT", "hold_ttl_seconds * 2 exceeds safe integer bounds" }
end
if hold_ttl > math.floor(MAX_SAFE_INT / 1000) or (hold_ttl * 1000) > MAX_SAFE_INT then
  return { 0, "INVALID_ARGUMENT", "hold_ttl_seconds * 1000 exceeds safe integer bounds" }
end
local hold_ttl_ms = hold_ttl * 1000
if now_ms > (MAX_SAFE_INT - hold_ttl_ms) then
  return { 0, "INVALID_ARGUMENT", "expires_at_ms exceeds safe integer bounds" }
end
local hold_expires_at_ms = now_ms + hold_ttl_ms
local hold_safety_ttl = hold_ttl * 2

-- 1. Reject duplicate hold_id before any mutation
if redis.call("EXISTS", KEYS[4]) == 1 then
  return { 0, "HOLD_ALREADY_EXISTS", KEYS[4] }
end

-- 2. Load and validate virtual key
local raw_vkey = redis.call("GET", KEYS[1])
if not raw_vkey then
  return { 0, "KEY_NOT_FOUND", "virtual key missing in cache" }
end

local ok, vkey = pcall(cjson.decode, raw_vkey)
if not ok or type(vkey) ~= "table" then
  return { 0, "KEY_NOT_FOUND", "virtual key payload invalid" }
end

if vkey.team_id ~= team_id or vkey.id ~= virtual_key_id then
  return { 0, "KEY_MISMATCH", "team_id or virtual_key_id mismatch" }
end

if vkey.status ~= "active" then
  return { 0, "KEY_INACTIVE", tostring(vkey.status) }
end

local expires_at_ms = vkey.expires_at_ms
if expires_at_ms ~= nil and expires_at_ms ~= cjson.null then
  local exp_num = tonumber(expires_at_ms)
  if exp_num and exp_num > 0 and now_ms >= exp_num then
    return { 0, "KEY_EXPIRED", fmt_int(exp_num) }
  end
end

-- 3. Model ACL check (empty array or "*" allows all)
local allowed_models = vkey.allowed_models
if type(allowed_models) == "table" and #allowed_models > 0 then
  local allowed = false
  for _, m in ipairs(allowed_models) do
    if m == "*" or m == model_requested then
      allowed = true
      break
    end
  end
  if not allowed then
    return { 0, "MODEL_NOT_ALLOWED", model_requested }
  end
end

-- 4. Check RPM and TPM limits BEFORE mutating counters (zero rollback leaks)
local rpm_limit = tonumber(vkey.rpm_limit) or 0
local cur_rpm = tonumber(redis.call("GET", KEYS[5]) or "0") or 0
if rpm_limit > 0 and (cur_rpm + 1) > rpm_limit then
  return { 0, "RPM_EXCEEDED", fmt_int(cur_rpm) .. "/" .. fmt_int(rpm_limit) }
end

local tpm_limit = tonumber(vkey.tpm_limit) or 0
local cur_tpm = tonumber(redis.call("GET", KEYS[6]) or "0") or 0
if tpm_limit > 0 and (cur_tpm + est_tokens) > tpm_limit then
  return { 0, "TPM_EXCEEDED", fmt_int(cur_tpm) .. "/" .. fmt_int(tpm_limit) }
end

-- 5. Check team available balance
local available = tonumber(redis.call("HGET", KEYS[2], "available_micro") or "0") or 0
if available < hold_amount then
  return { 0, "INSUFFICIENT_BALANCE", fmt_int(available) }
end

-- 6. Check virtual key spend cap (null or 0 means unlimited)
local spend_cap = vkey.spend_cap_micro
if spend_cap ~= nil and spend_cap ~= cjson.null then
  local cap_num = tonumber(spend_cap)
  if cap_num and cap_num > 0 then
    local key_spent = tonumber(redis.call("HGET", KEYS[3], "spent_micro") or "0") or 0
    local key_reserved = tonumber(redis.call("HGET", KEYS[3], "reserved_micro") or "0") or 0
    if (key_spent + key_reserved + hold_amount) > cap_num then
      return { 0, "KEY_SPEND_CAP_EXCEEDED", fmt_int(key_spent + key_reserved) .. "/" .. fmt_int(cap_num) }
    end
  end
end

-- 7. All checks passed: perform atomic mutations
local new_rpm = redis.call("INCR", KEYS[5])
if new_rpm == 1 or redis.call("TTL", KEYS[5]) < 0 then
  redis.call("EXPIRE", KEYS[5], fmt_int(rl_ttl))
end

if est_tokens > 0 then
  local new_tpm = redis.call("INCRBY", KEYS[6], fmt_int(est_tokens))
  if new_tpm == est_tokens or redis.call("TTL", KEYS[6]) < 0 then
    redis.call("EXPIRE", KEYS[6], fmt_int(rl_ttl))
  end
end

local hold_str = fmt_int(hold_amount)
local new_available = redis.call("HINCRBY", KEYS[2], "available_micro", "-" .. hold_str)
redis.call("HINCRBY", KEYS[2], "reserved_micro", hold_str)
redis.call("HINCRBY", KEYS[2], "version", 1)

redis.call("HINCRBY", KEYS[3], "reserved_micro", hold_str)

redis.call(
  "HSET",
  KEYS[4],
  "team_id", team_id,
  "virtual_key_id", virtual_key_id,
  "amount_micro", hold_str,
  "created_at_ms", fmt_int(now_ms),
  "expires_at_ms", fmt_int(hold_expires_at_ms)
)
redis.call("EXPIRE", KEYS[4], fmt_int(hold_safety_ttl))
redis.call("ZADD", expiring_key, fmt_int(hold_expires_at_ms), hold_id)

return { 1, "OK", fmt_int(new_available) }
