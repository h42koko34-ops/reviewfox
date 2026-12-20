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
 * Atomically transition a claim and adjust points/reward exactly once.
 * Prefers the `transition_claim_status` RPC (migration); falls back to a
 * conditional update keyed on the previous status so concurrent or repeated
 * calls cannot double-award, and rejecting a matched claim removes the point.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function transitionClaim(admin: any, args: {
  claimId: string; companyId: string; to: ClaimStatus;
  actorId?: string | null; rewardPerReview?: number;
}): Promise<{ ok: boolean; error?: string; from?: ClaimStatus }> {
  const { claimId, companyId, to, actorId } = args;
  try {
    const { data, error } = await admin.rpc('transition_claim_status', {
      p_claim_id: claimId, p_company_id: companyId, p_to: to, p_actor: actorId ?? null,
    });
    if (!error && data && typeof data === 'object') {
      return data.ok ? { ok: true, from: data.from } : { ok: false, error: data.error ?? 'INVALID_TRANSITION' };
    }
  } catch { /* RPC not applied yet — use conditional-update fallback */ }

  const { data: claim } = await admin.from('pre_claims')
    .select('id, employee_id, status').eq('id', claimId).eq('company_id', companyId).single();
  if (!claim) return { ok: false, error: 'Claim not found.' };
  const from = claim.status as ClaimStatus;
  if (from === to) return { ok: true, from };
  if (!canTransition(from, to)) return { ok: false, error: 'INVALID_TRANSITION' };

  const patch: Record<string, unknown> = { status: to };
  // Audit columns exist after migration; retry without them if rejected.
  const { data: updated, error } = await admin.from('pre_claims')
    .update({ ...patch, decided_by: actorId ?? null, decided_at: new Date().toISOString(),
      ...(to === 'matched' ? { matched_at: new Date().toISOString(), reward_amount_snapshot: args.rewardPerReview ?? null } : {}) })
    .eq('id', claimId).eq('company_id', companyId).eq('status', from).select('id');
  let rows = updated;
  if (error) {
    const retry = await admin.from('pre_claims').update(patch)
      .eq('id', claimId).eq('company_id', companyId).eq('status', from).select('id');
    if (retry.error) { console.error('[ReviewFox] claim transition failed', retry.error); return { ok: false, error: 'Failed to update claim.' }; }
    rows = retry.data;
  }
  if (!rows?.length) return { ok: false, error: 'INVALID_TRANSITION' };

  const delta = to === 'matched' ? 1 : from === 'matched' && to === 'rejected' ? -1 : 0;
  if (delta !== 0) {
    const { data: emp } = await admin.from('profiles').select('points, fraud_warnings')
      .eq('id', claim.employee_id).eq('company_id', companyId).single();
    if (emp) {
      await admin.from('profiles')
        .update({ points: Math.max(0, (emp.points ?? 0) + delta) })
        .eq('id', claim.employee_id).eq('company_id', companyId);
    }
  }
  if (to === 'fraud_flagged') {
    const { data: emp } = await admin.from('profiles').select('fraud_warnings')
      .eq('id', claim.employee_id).eq('company_id', companyId).single();
    if (emp) {
      await admin.from('profiles')
        .update({ fraud_warnings: (emp.fraud_warnings ?? 0) + 1 })
        .eq('id', claim.employee_id).eq('company_id', companyId);
    }
  }
  return { ok: true, from };
}
