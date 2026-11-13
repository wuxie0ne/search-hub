import type { CredentialCandidate, RotationStrategy } from "./types.js";

function active(candidate: CredentialCandidate, now: Date): boolean {
  if (candidate.cooldownUntil && candidate.cooldownUntil > now) return false;
  if (candidate.status === "exhausted") {
    if (!candidate.quotaResetAt || candidate.quotaResetAt > now) return false;
  } else if (candidate.status === "cooldown") {
    if (!candidate.cooldownUntil || candidate.cooldownUntil > now) return false;
  } else if (candidate.status !== "active") {
    return false;
  }
  if (candidate.dailyQuota !== undefined && (candidate.requestsToday ?? 0) >= candidate.dailyQuota)
    return false;
  if (
    candidate.monthlyQuota !== undefined &&
    (candidate.requestsThisMonth ?? 0) >= candidate.monthlyQuota
  )
    return false;
  return true;
}

function quotaRatio(candidate: CredentialCandidate): number {
  if (candidate.quotaRemaining === undefined) return 0;
  const total = candidate.monthlyQuota ?? candidate.dailyQuota;
  return total && total > 0 ? candidate.quotaRemaining / total : candidate.quotaRemaining;
}

export function orderCandidates(
  candidates: readonly CredentialCandidate[],
  strategy: RotationStrategy,
  now: Date,
  cursor = 0,
  random: () => number = Math.random
): readonly CredentialCandidate[] {
  const eligible = candidates.filter((candidate) => active(candidate, now));
  const weighted = eligible.flatMap((candidate) =>
    Array.from(
      { length: Math.max(1, Math.min(100, Math.floor(candidate.weight))) },
      () => candidate
    )
  );
  if (strategy === "round_robin") {
    return eligible
      .map((_candidate, index) => eligible[(index + cursor) % eligible.length])
      .filter((candidate): candidate is CredentialCandidate => Boolean(candidate));
  }
  if (strategy === "weighted_round_robin") {
    return weighted
      .map((_candidate, index) => weighted[(index + cursor) % weighted.length])
      .filter((candidate): candidate is CredentialCandidate => Boolean(candidate));
  }
  if (strategy === "weighted_random") {
    return [...weighted].sort(() => random() - 0.5);
  }
  if (strategy === "least_used") {
    return [...eligible].sort(
      (left, right) =>
        (left.lastUsedAt?.getTime() ?? 0) - (right.lastUsedAt?.getTime() ?? 0) ||
        (left.requestsThisMonth ?? 0) - (right.requestsThisMonth ?? 0) ||
        right.weight - left.weight
    );
  }
  if (strategy === "quota_aware") {
    return [...eligible].sort(
      (left, right) => quotaRatio(right) - quotaRatio(left) || right.weight - left.weight
    );
  }
  return [...eligible].sort(
    (left, right) => (left.priority ?? 100) - (right.priority ?? 100) || right.weight - left.weight
  );
}
