import type { Redis } from "ioredis";

import type {
  AcquireInput,
  CredentialCandidate,
  CredentialLease,
  CredentialStatus,
  KeyPoolCoordinator,
  ReleaseInput
} from "./types.js";

const ACQUIRE_SCRIPT = `
local candidates = cjson.decode(ARGV[1])
if #candidates == 0 then return nil end
local cursor = redis.call('GET', KEYS[1]) or 0
cursor = tonumber(cursor)
redis.call('SET', KEYS[1], cursor + 1)
local start = cursor % #candidates
local now = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
local leaseId = ARGV[4]
local function try_candidate(candidate)
  local id = candidate.id
  local base = 'searchhub:key:' .. id
  local inflightKey = base .. ':inflight'
  redis.call('ZREMRANGEBYSCORE', inflightKey, '-inf', now)
  local status = redis.call('GET', base .. ':status')
  if status and status ~= 'active' and status ~= 'testing' then
    if redis.call('TTL', base .. ':status') == -1 then return nil end
  end
  if redis.call('EXISTS', base .. ':cooldown') == 1 then return nil end
  local rpmKey = base .. ':rpm:' .. ARGV[5]
  local rpm = tonumber(redis.call('GET', rpmKey) or '0')
  local rpmLimit = tonumber(candidate.rpmLimit or 0)
  if rpmLimit > 0 and rpm >= rpmLimit then return nil end
  local inflight = redis.call('ZCARD', inflightKey)
  if inflight >= tonumber(candidate.maxConcurrency) then return nil end
  local dailyKey = base .. ':quota:daily:' .. ARGV[6]
  local monthlyKey = base .. ':quota:monthly:' .. ARGV[7]
  local dailyLimit = tonumber(candidate.dailyQuota or 0)
  local monthlyLimit = tonumber(candidate.monthlyQuota or 0)
  local daily = tonumber(redis.call('GET', dailyKey) or '0')
  local monthly = tonumber(redis.call('GET', monthlyKey) or '0')
  if dailyLimit > 0 and daily >= dailyLimit then return nil end
  if monthlyLimit > 0 and monthly >= monthlyLimit then return nil end
  redis.call('INCR', rpmKey)
  redis.call('EXPIRE', rpmKey, 120)
  redis.call('INCR', dailyKey)
  redis.call('EXPIRE', dailyKey, 172800)
  redis.call('INCR', monthlyKey)
  redis.call('EXPIRE', monthlyKey, 2678400)
  redis.call('ZADD', inflightKey, now + ttl, leaseId)
  redis.call('EXPIRE', inflightKey, math.ceil(ttl / 1000) + 5)
  local leaseKey = base .. ':lease:' .. leaseId
  redis.call('HSET', leaseKey, 'credentialId', id, 'providerId', candidate.providerId,
    'alias', candidate.alias, 'credentialType', candidate.credentialType,
    'quotaUnit', candidate.quotaUnit, 'expiresAt', now + ttl,
    'dailyKey', dailyKey, 'monthlyKey', monthlyKey)
  redis.call('EXPIRE', leaseKey, math.ceil(ttl / 1000) + 5)
  return { leaseId = leaseId, credentialId = id, providerId = candidate.providerId,
    alias = candidate.alias, credentialType = candidate.credentialType,
    quotaUnit = candidate.quotaUnit, expiresAt = now + ttl }
end
for offset = 0, #candidates - 1 do
  local lease = try_candidate(candidates[(start + offset) % #candidates + 1])
  if lease then return cjson.encode(lease) end
end
return nil
`;

const RELEASE_SCRIPT = `
local leaseKey = KEYS[1]
local inflightKey = KEYS[2]
local leaseId = ARGV[1]
local refund = ARGV[2] == '1'
redis.call('ZREM', inflightKey, leaseId)
if refund == true then
  local dailyKey = redis.call('HGET', leaseKey, 'dailyKey')
  local monthlyKey = redis.call('HGET', leaseKey, 'monthlyKey')
  if dailyKey then
    local value = tonumber(redis.call('GET', dailyKey) or '0')
    if value > 0 then redis.call('DECR', dailyKey) end
  end
  if monthlyKey then
    local value = tonumber(redis.call('GET', monthlyKey) or '0')
    if value > 0 then redis.call('DECR', monthlyKey) end
  end
end
redis.call('DEL', leaseKey)
return 1
`;

function budgetDate(now: Date): { day: string; month: string; minute: string } {
  const iso = now.toISOString();
  return {
    day: iso.slice(0, 10),
    month: iso.slice(0, 7),
    minute: String(Math.floor(now.getTime() / 60_000))
  };
}

export class RedisKeyPoolCoordinator implements KeyPoolCoordinator {
  readonly #redis: Redis;
  constructor(redis: Redis) {
    this.#redis = redis;
  }

  async acquire(
    input: AcquireInput,
    candidates: readonly CredentialCandidate[]
  ): Promise<CredentialLease | null> {
    const dates = budgetDate(input.now);
    const encoded = candidates.map((candidate) => ({
      id: candidate.id,
      providerId: candidate.providerId,
      alias: candidate.alias,
      credentialType: candidate.credentialType,
      weight: candidate.weight,
      rpmLimit: candidate.rpmLimit ?? 0,
      maxConcurrency: Math.max(1, candidate.maxConcurrency),
      dailyQuota: candidate.dailyQuota ?? 0,
      monthlyQuota: candidate.monthlyQuota ?? 0,
      quotaUnit: candidate.quotaUnit
    }));
    const result = (await this.#redis.eval(
      ACQUIRE_SCRIPT,
      1,
      `searchhub:pool:${input.providerId}:cursor`,
      JSON.stringify(encoded),
      String(input.now.getTime()),
      String(input.ttlMs),
      input.leaseId,
      dates.minute,
      dates.day,
      dates.month
    )) as string | null;
    return result ? (JSON.parse(result) as CredentialLease) : null;
  }

  async release(input: ReleaseInput): Promise<void> {
    await this.#redis.eval(
      RELEASE_SCRIPT,
      2,
      `searchhub:key:${input.lease.credentialId}:lease:${input.lease.leaseId}`,
      `searchhub:key:${input.lease.credentialId}:inflight`,
      input.lease.leaseId,
      input.refundQuota ? "1" : "0"
    );
  }

  async markCooldown(credentialId: string, until: Date): Promise<void> {
    const ttl = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1_000));
    await this.#redis.set(`searchhub:key:${credentialId}:cooldown`, "1", "EX", ttl);
  }

  async markStatus(credentialId: string, status: CredentialStatus, until?: Date): Promise<void> {
    const key = `searchhub:key:${credentialId}:status`;
    if (until) await this.#redis.set(key, status, "PX", Math.max(1, until.getTime() - Date.now()));
    else await this.#redis.set(key, status);
  }
}
