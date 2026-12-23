// 每个连接只更新自己的字段。用 Redis 时间统一判定失联过期，多个控制面副本可同时发布。
const prune = `
  local time = redis.call('TIME')
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
  local expired = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now)
  for _, field in ipairs(expired) do
    redis.call('HDEL', KEYS[1], field)
  end
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
`;

export const SAVE_MONITOR_SAMPLE =
  prune +
  `
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
  redis.call('ZADD', KEYS[2], now + tonumber(ARGV[3]), ARGV[1])
  local last = redis.call('ZREVRANGE', KEYS[2], 0, 0, 'WITHSCORES')
  redis.call('PEXPIREAT', KEYS[1], last[2])
  redis.call('PEXPIREAT', KEYS[2], last[2])
  return 1
`;

export const READ_MONITOR_SAMPLES =
  prune +
  `
  return redis.call('HVALS', KEYS[1])
`;

export const REMOVE_MONITOR_SAMPLE = `
  redis.call('ZREM', KEYS[2], ARGV[1])
  return redis.call('HDEL', KEYS[1], ARGV[1])
`;
