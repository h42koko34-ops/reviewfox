import 'server-only';
import type { ClaimStatus } from '@/lib/types/database';

/** Allowed claim status transitions. Anything else is rejected server-side. */
export const CLAIM_TRANSITIONS: Record<ClaimStatus, ClaimStatus[]> = {
  pending: ['matched', 'needs_review', 'rejected', 'fraud_flagged', 'expired'],
  needs_review: ['matched', 'rejected', 'fraud_flagged', 'expired'],
  fraud_flagged: ['matched', 'rejected'],
  matched: ['rejected'],
  rejected: [],
  expired: [],
};
export const canTransition = (from: ClaimStatus, to: ClaimStatus) =>
  CLAIM_TRANSITIONS[from]?.includes(to) ?? false;

/**
 * Atomically transition a claim and adjust points/warnings exactly once.
 *
 * The `transition_claim_status` RPC is the ONLY write path. There is
 * deliberately no direct-update fallback: production historically had a
 * reward trigger on pre_claims, so a fallback that updated status and then
 * points in app code could double-award. The migration drops that trigger,
 * blocks direct status updates with a guard trigger, and makes the RPC the
 * single idempotent source of truth (point_grants/fraud_warning_grants).
 * If the RPC is unavailable the transition fails closed and the migration
 * must be applied before the app is deployed.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function transitionClaim(admin: any, args: {
  claimId: string; companyId: string; to: ClaimStatus;
  actorId?: string | null; rewardPerReview?: number; reason?: string | null; decisionMs?: number | null;
}): Promise<{ ok: boolean; error?: string; from?: ClaimStatus }> {
  const { claimId, companyId, to, actorId } = args;
  try {
    const { data, error } = await admin.rpc('transition_claim_status', {
      p_claim_id: claimId, p_company_id: companyId, p_to: to, p_actor: actorId ?? null,
      p_reason: args.reason ?? null, p_decision_ms: args.decisionMs ?? null,
    });
    if (error || !data || typeof data !== 'object') {
      console.error('[ReviewFox] transition_claim_status RPC unavailable', error);
      return { ok: false, error: 'CLAIM_TRANSITION_UNAVAILABLE' };
    }
    return data.ok
      ? { ok: true, from: data.from }
      : { ok: false, error: data.error ?? 'INVALID_TRANSITION', from: data.from };
  } catch (err) {
    console.error('[ReviewFox] transition_claim_status RPC failed', err);
    return { ok: false, error: 'CLAIM_TRANSITION_UNAVAILABLE' };
  }
}
