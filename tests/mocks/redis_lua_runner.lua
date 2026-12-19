-- Executes a real Redis Lua script file (e.g. budget_hold.lua / budget_settle.lua)
-- against a JSON-encoded Redis state snapshot passed via stdin, and prints a JSON
-- envelope `{ ok, result, error, kv, hashes, ttls }` to stdout.
--
-- Pure Lua (zero external C modules) so it runs cleanly under stock `luajit`.

local function json_skip_ws(s, i)
  local len = #s
  while i <= len do
    local b = s:byte(i)
    if b == 32 or b == 9 or b == 10 or b == 13 then
      i = i + 1
    else
      break
    end
  end
  return i
end

local JSON_NULL = {}

local function json_parse_string(s, i)
  -- s:byte(i) == '"'
  i = i + 1
  local buf = {}
  local len = #s
  while i <= len do
    local ch = s:sub(i, i)
    if ch == '"' then
      return table.concat(buf), i + 1
    elseif ch == "\\" then
      i = i + 1
      local esc = s:sub(i, i)
      if esc == '"' or esc == "\\" or esc == "/" then
        buf[#buf + 1] = esc
        i = i + 1
      elseif esc == "b" then
        buf[#buf + 1] = "\b"
        i = i + 1
      elseif esc == "f" then
        buf[#buf + 1] = "\f"
        i = i + 1
      elseif esc == "n" then
        buf[#buf + 1] = "\n"
        i = i + 1
      elseif esc == "r" then
        buf[#buf + 1] = "\r"
        i = i + 1
      elseif esc == "t" then
        buf[#buf + 1] = "\t"
        i = i + 1
      elseif esc == "u" then
        local hex = s:sub(i + 1, i + 4)
        local cp = tonumber(hex, 16)
        if cp and cp < 128 then
          buf[#buf + 1] = string.char(cp)
        elseif cp and cp < 2048 then
          buf[#buf + 1] = string.char(
            192 + math.floor(cp / 64),
            128 + (cp % 64)
          )
        elseif cp then
          buf[#buf + 1] = string.char(
            224 + math.floor(cp / 4096),
            128 + (math.floor(cp / 64) % 64),
            128 + (cp % 64)
          )
        end
        i = i + 5
      else
        error("invalid escape: \\" .. esc)
      end
    else
      buf[#buf + 1] = ch
      i = i + 1
    end
  end
  error("unterminated JSON string")
end

local json_parse_value

local function json_parse_array(s, i)
  i = json_skip_ws(s, i + 1)
  local arr = {}
  if s:sub(i, i) == "]" then
    return arr, i + 1
  end
  while true do
    local val
    val, i = json_parse_value(s, i)
    arr[#arr + 1] = val
    i = json_skip_ws(s, i)
    local ch = s:sub(i, i)
    if ch == "]" then
      return arr, i + 1
    elseif ch == "," then
      i = json_skip_ws(s, i + 1)
    else
      error("expected ',' or ']' in JSON array at " .. i)
    end
  end
end

local function json_parse_object(s, i)
  i = json_skip_ws(s, i + 1)
  local obj = {}
  if s:sub(i, i) == "}" then
    return obj, i + 1
  end
  while true do
    if s:sub(i, i) ~= '"' then
      error("expected string key in JSON object at " .. i)
    end
    local key
    key, i = json_parse_string(s, i)
    i = json_skip_ws(s, i)
    if s:sub(i, i) ~= ":" then
      error("expected ':' in JSON object at " .. i)
    end
    i = json_skip_ws(s, i + 1)
    local val
    val, i = json_parse_value(s, i)
    obj[key] = val
    i = json_skip_ws(s, i)
    local ch = s:sub(i, i)
    if ch == "}" then
      return obj, i + 1
    elseif ch == "," then
      i = json_skip_ws(s, i + 1)
    else
      error("expected ',' or '}' in JSON object at " .. i)
    end
  end
end

json_parse_value = function(s, i)
  i = json_skip_ws(s, i)
  local ch = s:sub(i, i)
  if ch == '"' then
    return json_parse_string(s, i)
  elseif ch == "{" then
    return json_parse_object(s, i)
  elseif ch == "[" then
    return json_parse_array(s, i)
  elseif ch == "t" and s:sub(i, i + 3) == "true" then
    return true, i + 4
  elseif ch == "f" and s:sub(i, i + 4) == "false" then
    return false, i + 5
  elseif ch == "n" and s:sub(i, i + 3) == "null" then
    return JSON_NULL, i + 4
  else
    local num_str = s:match("^-?%d+%.?%d*[eE]?[+-]?%d*", i)
    if not num_str or num_str == "" then
      error("unexpected JSON token at " .. i .. ": " .. s:sub(i, i + 16))
    end
    local n = tonumber(num_str)
    if n == nil then
      error("invalid JSON number: " .. num_str)
    end
    return n, i + #num_str
  end
end

local function json_escape_str(str)
  local out = str:gsub("\\", "\\\\")
    :gsub('"', '\\"')
    :gsub("\b", "\\b")
    :gsub("\f", "\\f")
    :gsub("\n", "\\n")
    :gsub("\r", "\\r")
    :gsub("\t", "\\t")
  return '"' .. out .. '"'
end

local function is_array(tbl)
  local max_idx = 0
  local count = 0
  for k, _ in pairs(tbl) do
    if type(k) ~= "number" or k <= 0 or math.floor(k) ~= k then
      return false
    end
    if k > max_idx then
      max_idx = k
    end
    count = count + 1
  end
  return count == max_idx
end

local function json_encode(v)
  if v == nil or v == JSON_NULL then
    return "null"
  end
  local t = type(v)
  if t == "boolean" then
    return v and "true" or "false"
  elseif t == "number" then
    if v ~= v or v == math.huge or v == -math.huge then
      return "null"
    end
    if math.floor(v) == v and math.abs(v) < 9007199254740992 then
      return string.format("%.0f", v)
    end
    return tostring(v)
  elseif t == "string" then
    return json_escape_str(v)
  elseif t == "table" then
    if is_array(v) then
      local items = {}
      for i = 1, #v do
        items[i] = json_encode(v[i])
      end
      return "[" .. table.concat(items, ",") .. "]"
    else
      local items = {}
      for k, val in pairs(v) do
        items[#items + 1] = json_escape_str(tostring(k)) .. ":" .. json_encode(val)
      end
      return "{" .. table.concat(items, ",") .. "}"
    end
  end
  error("cannot JSON-encode type: " .. t)
end

-- Expose cjson-compatible global expected by Redis Lua scripts
cjson = {
  null = JSON_NULL,
  decode = function(s)
    local val, pos = json_parse_value(s, 1)
    pos = json_skip_ws(s, pos)
    if pos <= #s then
      error("trailing characters after JSON value at " .. pos)
    end
    return val
  end,
  encode = json_encode,
}

local raw_input = io.read("*a")
local req = cjson.decode(raw_input)

local kv = req.kv or {}
local hashes = req.hashes or {}
local ttls = req.ttls or {}

local function exists_key(key)
  return kv[key] ~= nil or hashes[key] ~= nil
end

local function fmt_int(n)
  return string.format("%.0f", n)
end

local function redis_call(cmd_raw, ...)
  local cmd = string.upper(cmd_raw)
  local args = { ... }

  if cmd == "EXISTS" then
    local count = 0
    for i = 1, #args do
      if exists_key(args[i]) then
        count = count + 1
      end
    end
    return count
  elseif cmd == "GET" then
    local val = kv[args[1]]
    if val == nil then
      return false
    end
    return val
  elseif cmd == "SET" then
    kv[args[1]] = tostring(args[2])
    return { ok = "OK" }
  elseif cmd == "DEL" then
    local removed = 0
    for i = 1, #args do
      local k = args[i]
      if kv[k] ~= nil or hashes[k] ~= nil then
        kv[k] = nil
        hashes[k] = nil
        ttls[k] = nil
        removed = removed + 1
      end
    end
    return removed
  elseif cmd == "INCR" then
    local k = args[1]
    local cur = tonumber(kv[k] or "0") or 0
    local next_v = cur + 1
    kv[k] = fmt_int(next_v)
    return next_v
  elseif cmd == "INCRBY" then
    local k = args[1]
    local delta = tonumber(args[2])
    local cur = tonumber(kv[k] or "0") or 0
    local next_v = cur + delta
    kv[k] = fmt_int(next_v)
    return next_v
  elseif cmd == "EXPIRE" then
    local k = args[1]
    if not exists_key(k) then
      return 0
    end
    ttls[k] = tonumber(args[2])
    return 1
  elseif cmd == "TTL" then
    local k = args[1]
    if not exists_key(k) then
      return -2
    end
    local t = ttls[k]
    if t == nil then
      return -1
    end
    return t
  elseif cmd == "HGET" then
    local h = hashes[args[1]]
    if h == nil then
      return false
    end
    local v = h[args[2]]
    if v == nil then
      return false
    end
    return v
  elseif cmd == "HMGET" then
    local h = hashes[args[1]] or {}
    local out = {}
    for i = 2, #args do
      local v = h[args[i]]
      if v == nil then
        out[i - 1] = false
      else
        out[i - 1] = v
      end
    end
    return out
  elseif cmd == "HSET" then
    local k = args[1]
    if hashes[k] == nil then
      hashes[k] = {}
    end
    local h = hashes[k]
    local added = 0
    for i = 2, #args, 2 do
      local field = args[i]
      local val = tostring(args[i + 1])
      if h[field] == nil then
        added = added + 1
      end
      h[field] = val
    end
    return added
  elseif cmd == "HINCRBY" then
    local k = args[1]
    local field = args[2]
    local delta = tonumber(args[3])
    if hashes[k] == nil then
      hashes[k] = {}
    end
    local h = hashes[k]
    local cur = tonumber(h[field] or "0") or 0
    local next_v = cur + delta
    h[field] = fmt_int(next_v)
    return next_v
  else
    error("unsupported redis.call command in lua runner: " .. cmd)
  end
end

redis = {
  call = redis_call,
  pcall = function(...)
    local ok, res = pcall(redis_call, ...)
    if ok then
      return res
    end
    return { err = tostring(res) }
  end,
}

KEYS = req.keys or {}
ARGV = req.argv or {}

local chunk, compile_err = loadstring(req.script, "redis_script")
if not chunk then
  io.write(json_encode({ ok = false, error = "compile error: " .. tostring(compile_err) }))
  os.exit(0)
end

local ok, result = pcall(chunk)
if not ok then
  io.write(json_encode({ ok = false, error = tostring(result) }))
  os.exit(0)
end

io.write(json_encode({
  ok = true,
  result = result,
  kv = kv,
  hashes = hashes,
  ttls = ttls,
}))
