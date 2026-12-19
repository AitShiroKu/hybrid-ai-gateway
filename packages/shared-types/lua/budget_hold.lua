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
--
-- ARGV:
--   1: model_requested
--   2: hold_amount_micro (non-negative integer string)
--   3: estimated_tokens (non-negative integer string)
--   4: now_ms (epoch ms integer string)
--   5: hold_ttl_seconds (positive integer string, default 300)
--   6: team_id (validated against vkey.team_id)
--   7: virtual_key_id (validated against vkey.id)
--   8: rl_ttl_seconds (positive integer string, default 120)
--
-- Returns:
--   Success: { 1, "OK", remaining_available_micro_str }
--   Failure: { 0, ERROR_CODE, detail_str }

local function fmt_int(n)
  return string.format("%.0f", n)
end

local function is_nonneg_int(n)
  return n ~= nil and n >= 0 and math.floor(n) == n
end

local function is_pos_int(n)
  return n ~= nil and n > 0 and math.floor(n) == n
end

local model_requested = ARGV[1] or ""
local hold_amount = tonumber(ARGV[2])
local est_tokens = tonumber(ARGV[3])
local now_ms = tonumber(ARGV[4])
local hold_ttl = tonumber(ARGV[5])
local team_id = ARGV[6] or ""
local virtual_key_id = ARGV[7] or ""
local rl_ttl = tonumber(ARGV[8])

if model_requested == "" or team_id == "" or virtual_key_id == "" then
  return { 0, "INVALID_ARGUMENT", "missing required string argument" }
end
if not is_nonneg_int(hold_amount) then
  return { 0, "INVALID_ARGUMENT", "hold_amount_micro must be non-negative integer" }
end
if not is_nonneg_int(est_tokens) then
  return { 0, "INVALID_ARGUMENT", "estimated_tokens must be non-negative integer" }
end
if not is_nonneg_int(now_ms) then
  return { 0, "INVALID_ARGUMENT", "now_ms must be non-negative integer" }
end
if not is_pos_int(hold_ttl) then
  return { 0, "INVALID_ARGUMENT", "hold_ttl_seconds must be positive integer" }
end
if not is_pos_int(rl_ttl) then
  return { 0, "INVALID_ARGUMENT", "rl_ttl_seconds must be positive integer" }
end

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
  "created_at_ms", fmt_int(now_ms)
)
redis.call("EXPIRE", KEYS[4], fmt_int(hold_ttl))

return { 1, "OK", fmt_int(new_available) }
