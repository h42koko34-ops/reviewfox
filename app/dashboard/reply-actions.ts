'use server';

import { createHash } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { permissionsOf, requireProfile, safeError } from '@/lib/server/auth';
import { cleanStr, isUuid } from '@/lib/security/validation';
import { draftReviewReply } from '@/lib/ai/reply-drafter';
import {
  checkReplyLimits,
  detectEscalation,
  editRatio,
  validateReplyText,
} from '@/lib/replies/reply-policy';

// AI review replies (items 1-10, 12). Draft -> manager approval -> manual
// copy is the ONLY exit. Nothing here publishes to Google (item 11 gate).

const SETTINGS_COLUMNS =
  'id, name, admin_permissions, ai_replies_enabled, reply_kill_switch, reply_language, reply_tone, reply_signature, reply_contact_channel, reply_daily_limit, reply_monthly_limit, reply_monthly_budget_usd';
const REVIEW_REPLY_COLUMNS =
  'id, company_id, reviewer_name, review_text, rating, review_date, location_id, owner_reply_comment, owner_reply_state, owner_reply_update_time, owner_reply_policy_violation, review_update_time, created_at';
const DRAFT_COLUMNS =
  'id, company_id, review_id, location_id, status, ai_text, final_text, review_fingerprint, language, escalation, validation_issues, model, est_cost_usd, generation_ms, edit_ratio, approved_at, copied_at, dismissed_reason, created_at, updated_at';

type Admin = Awaited<ReturnType<typeof requireProfile>>['adminClient'];

interface ReplySettings {
  id: string; name: string; admin_permissions: unknown;
  ai_replies_enabled: boolean; reply_kill_switch: boolean;
  reply_language: string; reply_tone: string;
  reply_signature: string | null; reply_contact_channel: string | null;
  reply_daily_limit: number; reply_monthly_limit: number;
  reply_monthly_budget_usd: number;
}

const fingerprint = (r: {
  review_text: string | null; rating: number | null;
  review_date: string | null; review_update_time?: string | null;
}) => createHash('sha256')
  .update([r.review_text ?? '', r.rating ?? '', r.review_date ?? '', r.review_update_time ?? ''].join('|'))
  .digest('hex');
const textHash = (t: string) => createHash('sha256').update(t.trim()).digest('hex');

async function loadSettings(admin: Admin, companyId: string): Promise<ReplySettings | null> {
  const { data } = await admin.from('companies').select(SETTINGS_COLUMNS).eq('id', companyId).single();
  return (data as ReplySettings | null) ?? null;
}

async function audit(admin: Admin, row: {
  company_id: string; draft_id?: string | null; review_id?: string | null;
  actor_id: string; event: string; detail?: Record<string, unknown>;
}) {
  await admin.from('review_reply_events').insert({ ...row, detail: row.detail ?? {} });
}

async function requireReplyManager() {
  const ctx = await requireProfile(['company_admin']);
  const companyId = ctx.profile.company_id as string;
  const settings = await loadSettings(ctx.adminClient, companyId);
  if (!settings) throw new Error('FORBIDDEN');
  if (!permissionsOf(settings).can_manage_replies) throw new Error('FORBIDDEN');
  return { ...ctx, companyId, settings };
}

export interface ReplyQueueItem {
  review: Record<string, unknown>;
  branchName: string | null;
  draft: Record<string, unknown> | null;
}

export async function getReplyQueue(filters: {
  stars?: number | null; locationId?: string | null; limit?: number; offset?: number;
} = {}): Promise<{
  success: boolean; items?: ReplyQueueItem[]; total?: number;
  counts?: { needsReply: number; negativeNeedsReply: number; approvedNotCopied: number };
  settings?: ReplySettings; metrics?: Record<string, unknown> | null; error?: string;
}> {
  try {
    const { adminClient, companyId, settings } = await requireReplyManager();
    const limit = Math.min(Math.max(filters.limit ?? 20, 1), 50);
    const offset = Math.max(filters.offset ?? 0, 0);
    let query = adminClient.from('actual_reviews').select(REVIEW_REPLY_COLUMNS, { count: 'exact' })
      .eq('company_id', companyId)
      .or('owner_reply_comment.is.null,owner_reply_state.eq.REJECTED');
    if (filters.stars) query = query.eq('rating', filters.stars);
    if (filters.locationId && isUuid(filters.locationId)) query = query.eq('location_id', filters.locationId);
    const { data: reviews, count, error } = await query
      .order('rating', { ascending: true, nullsFirst: false })
      .order('review_date', { ascending: false })
      .range(offset, offset + limit - 1);
    if (error) return { success: false, error: safeError(error, 'Failed to load reply queue.') };

    const rows = (reviews ?? []) as Record<string, unknown>[];
    const ids = rows.map((r) => r.id as string);
    const [{ data: drafts }, { data: locations }, needs, negative, approved, metrics] = await Promise.all([
      ids.length
        ? adminClient.from('review_reply_drafts').select(DRAFT_COLUMNS)
          .eq('company_id', companyId).in('review_id', ids)
          .in('status', ['draft', 'approved', 'copied'])
          .order('created_at', { ascending: false })
        : Promise.resolve({ data: [] }),
      adminClient.from('company_locations').select('id, name').eq('company_id', companyId),
      adminClient.from('actual_reviews').select('id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        .or('owner_reply_comment.is.null,owner_reply_state.eq.REJECTED'),
      adminClient.from('actual_reviews').select('id', { count: 'exact', head: true })
        .eq('company_id', companyId).lte('rating', 2)
        .or('owner_reply_comment.is.null,owner_reply_state.eq.REJECTED'),
      adminClient.from('review_reply_drafts').select('id', { count: 'exact', head: true })
        .eq('company_id', companyId).eq('status', 'approved'),
      adminClient.rpc('reply_quality_metrics', { p_company_id: companyId }),
    ]);
    const draftByReview = new Map<string, Record<string, unknown>>();
    for (const d of (drafts ?? []) as Record<string, unknown>[]) {
      if (!draftByReview.has(d.review_id as string)) draftByReview.set(d.review_id as string, d);
    }
    const branchById = new Map(((locations ?? []) as { id: string; name: string }[])
      .map((l) => [l.id, l.name]));
    return {
      success: true,
      items: rows.map((review) => ({
        review,
        branchName: review.location_id ? branchById.get(review.location_id as string) ?? null : null,
        draft: draftByReview.get(review.id as string) ?? null,
      })),
      total: count ?? rows.length,
      counts: {
        needsReply: needs.count ?? 0,
        negativeNeedsReply: negative.count ?? 0,
        approvedNotCopied: approved.count ?? 0,
      },
      settings,
      metrics: (metrics.data as Record<string, unknown> | null) ?? null,
    };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load reply queue.') };
  }
}

export async function generateReplyDraft(input: {
  reviewId: string; replaceExistingReply?: boolean;
}): Promise<{ success: boolean; draft?: Record<string, unknown>; error?: string }> {
  try {
    const { adminClient, profile, companyId, settings } = await requireReplyManager();
    if (!isUuid(input.reviewId)) return { success: false, error: 'Invalid review.' };
    if (!settings.ai_replies_enabled) return { success: false, error: 'REPLIES_DISABLED' };
    if (settings.reply_kill_switch) return { success: false, error: 'REPLIES_KILLED' };

    const { data: review } = await adminClient.from('actual_reviews')
      .select(REVIEW_REPLY_COLUMNS).eq('id', input.reviewId).eq('company_id', companyId).single();
    if (!review) return { success: false, error: 'Review not found.' };
    if (review.owner_reply_comment && review.owner_reply_state !== 'REJECTED'
      && !input.replaceExistingReply) {
      return { success: false, error: 'REPLY_EXISTS' };
    }

    const now = new Date();
    const dayStart = new Date(now); dayStart.setUTCHours(0, 0, 0, 0);
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [{ count: today }, { data: monthRows }] = await Promise.all([
      adminClient.from('review_reply_drafts').select('id', { count: 'exact', head: true })
        .eq('company_id', companyId).gte('created_at', dayStart.toISOString()),
      adminClient.from('review_reply_drafts').select('est_cost_usd')
        .eq('company_id', companyId).gte('created_at', monthStart.toISOString()),
    ]);
    const monthCost = (monthRows ?? []).reduce(
      (sum, r) => sum + Number((r as { est_cost_usd: number }).est_cost_usd ?? 0), 0);
    const limitCheck = checkReplyLimits(
      { today: today ?? 0, month: (monthRows ?? []).length, monthCostUsd: monthCost },
      {
        dailyLimit: settings.reply_daily_limit,
        monthlyLimit: settings.reply_monthly_limit,
        monthlyBudgetUsd: Number(settings.reply_monthly_budget_usd),
      },
    );
    if (!limitCheck.ok) {
      await audit(adminClient, {
        company_id: companyId, review_id: review.id, actor_id: profile.id,
        event: 'limit_blocked', detail: { code: limitCheck.code },
      });
      return { success: false, error: `LIMIT_${(limitCheck.code ?? '').toUpperCase()}` };
    }

    let branchName: string | null = null;
    if (review.location_id) {
      const { data: loc } = await adminClient.from('company_locations')
        .select('name').eq('id', review.location_id).eq('company_id', companyId).maybeSingle();
      branchName = loc?.name ?? null;
    }
    const drafted = await draftReviewReply({
      reviewText: review.review_text, rating: review.rating, branchName,
      companyName: settings.name, languageSetting: settings.reply_language,
      tone: settings.reply_tone, signature: settings.reply_signature,
      approvedContact: settings.reply_contact_channel,
    });

    // A fresh draft supersedes any still-unapproved draft for this review.
    await adminClient.from('review_reply_drafts')
      .update({ status: 'superseded', updated_at: new Date().toISOString() })
      .eq('company_id', companyId).eq('review_id', review.id).eq('status', 'draft');

    const { data: draft, error } = await adminClient.from('review_reply_drafts').insert({
      company_id: companyId, review_id: review.id, location_id: review.location_id,
      status: 'draft', ai_text: drafted.text, final_text: drafted.text,
      review_fingerprint: fingerprint(review), language: drafted.language,
      escalation: detectEscalation(review.review_text),
      validation_issues: drafted.validationIssues, model: drafted.model,
      input_tokens: drafted.inputTokens, output_tokens: drafted.outputTokens,
      est_cost_usd: drafted.estCostUsd, generation_ms: drafted.generationMs,
      created_by: profile.id,
    }).select(DRAFT_COLUMNS).single();
    if (error || !draft) return { success: false, error: safeError(error, 'Failed to save draft.') };
    await audit(adminClient, {
      company_id: companyId, draft_id: draft.id, review_id: review.id,
      actor_id: profile.id, event: 'generated',
      detail: { model: drafted.model, est_cost_usd: drafted.estCostUsd },
    });
    revalidatePath('/dashboard');
    return { success: true, draft: draft as Record<string, unknown> };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to generate draft.') };
  }
}

async function loadDraft(admin: Admin, companyId: string, draftId: string) {
  if (!isUuid(draftId)) return null;
  const { data } = await admin.from('review_reply_drafts')
    .select(`${DRAFT_COLUMNS}, ai_text`).eq('id', draftId).eq('company_id', companyId).single();
  return data as (Record<string, unknown> & { ai_text: string }) | null;
}

export async function saveReplyDraft(input: {
  draftId: string; finalText: string;
}): Promise<{ success: boolean; issues?: string[]; error?: string }> {
  try {
    const { adminClient, profile, companyId, settings } = await requireReplyManager();
    const draft = await loadDraft(adminClient, companyId, input.draftId);
    if (!draft || !['draft', 'approved'].includes(draft.status as string)) {
      return { success: false, error: 'Draft not editable.' };
    }
    const finalText = cleanStr(input.finalText, 2000) ?? '';
    const validation = validateReplyText(finalText, { approvedContact: settings.reply_contact_channel });
    // Any edit after approval returns the draft to unapproved state.
    const { error } = await adminClient.from('review_reply_drafts').update({
      final_text: finalText, status: 'draft', approved_by: null, approved_at: null,
      final_text_hash: null, validation_issues: validation.issues,
      edited_by: profile.id, updated_at: new Date().toISOString(),
    }).eq('id', draft.id).eq('company_id', companyId);
    if (error) return { success: false, error: safeError(error, 'Failed to save draft.') };
    await audit(adminClient, {
      company_id: companyId, draft_id: draft.id as string,
      review_id: draft.review_id as string, actor_id: profile.id, event: 'edited',
      detail: { issues: validation.issues },
    });
    revalidatePath('/dashboard');
    return { success: true, issues: validation.issues };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to save draft.') };
  }
}

export async function approveReplyDraft(input: {
  draftId: string; escalationAck?: boolean;
}): Promise<{ success: boolean; issues?: string[]; error?: string }> {
  try {
    const { adminClient, profile, companyId, settings } = await requireReplyManager();
    const draft = await loadDraft(adminClient, companyId, input.draftId);
    if (!draft || draft.status !== 'draft') return { success: false, error: 'Draft not approvable.' };
    if (draft.escalation && !input.escalationAck) {
      return { success: false, error: 'ESCALATION_ACK_REQUIRED' };
    }
    const { data: review } = await adminClient.from('actual_reviews')
      .select(REVIEW_REPLY_COLUMNS).eq('id', draft.review_id as string)
      .eq('company_id', companyId).single();
    if (!review) return { success: false, error: 'Review not found.' };
    if (fingerprint(review) !== draft.review_fingerprint) {
      return { success: false, error: 'REVIEW_CHANGED' };
    }
    const validation = validateReplyText(draft.final_text as string, {
      approvedContact: settings.reply_contact_channel,
    });
    if (!validation.ok) return { success: false, issues: validation.issues, error: 'VALIDATION_FAILED' };
    const { error } = await adminClient.from('review_reply_drafts').update({
      status: 'approved', approved_by: profile.id, approved_at: new Date().toISOString(),
      final_text_hash: textHash(draft.final_text as string),
      edit_ratio: editRatio(draft.ai_text, draft.final_text as string),
      validation_issues: [], updated_at: new Date().toISOString(),
    }).eq('id', draft.id).eq('company_id', companyId).eq('status', 'draft');
    if (error) return { success: false, error: safeError(error, 'Failed to approve draft.') };
    await audit(adminClient, {
      company_id: companyId, draft_id: draft.id as string, review_id: review.id,
      actor_id: profile.id, event: 'approved',
      detail: { escalation: draft.escalation ?? null },
    });
    revalidatePath('/dashboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to approve draft.') };
  }
}

export async function markReplyCopied(input: { draftId: string }): Promise<{
  success: boolean; text?: string; error?: string;
}> {
  try {
    const { adminClient, profile, companyId } = await requireReplyManager();
    const draft = await loadDraft(adminClient, companyId, input.draftId);
    if (!draft || !['approved', 'copied'].includes(draft.status as string)) {
      return { success: false, error: 'Only an approved reply can be copied.' };
    }
    // Copied is recorded separately from published: nothing was sent anywhere.
    await adminClient.from('review_reply_drafts').update({
      status: 'copied', copied_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).eq('id', draft.id).eq('company_id', companyId);
    await audit(adminClient, {
      company_id: companyId, draft_id: draft.id as string,
      review_id: draft.review_id as string, actor_id: profile.id, event: 'copied',
    });
    revalidatePath('/dashboard');
    return { success: true, text: draft.final_text as string };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to copy reply.') };
  }
}

export async function dismissReplyDraft(input: {
  draftId: string; reason: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile, companyId } = await requireReplyManager();
    const reason = cleanStr(input.reason, 200);
    if (!reason) return { success: false, error: 'A dismissal reason is required.' };
    const draft = await loadDraft(adminClient, companyId, input.draftId);
    if (!draft || !['draft', 'approved'].includes(draft.status as string)) {
      return { success: false, error: 'Draft not dismissible.' };
    }
    await adminClient.from('review_reply_drafts').update({
      status: 'dismissed', dismissed_reason: reason, updated_at: new Date().toISOString(),
    }).eq('id', draft.id).eq('company_id', companyId);
    await audit(adminClient, {
      company_id: companyId, draft_id: draft.id as string,
      review_id: draft.review_id as string, actor_id: profile.id,
      event: 'dismissed', detail: { reason },
    });
    revalidatePath('/dashboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to dismiss draft.') };
  }
}

export async function updateReplySettings(input: {
  enabled: boolean; killSwitch: boolean; language: string; tone: string;
  signature: string; contactChannel: string;
  dailyLimit: number; monthlyLimit: number; monthlyBudgetUsd: number;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile, companyId } = await requireReplyManager();
    if (!['auto', 'ar', 'en'].includes(input.language)
      || !['warm', 'formal', 'concise'].includes(input.tone)) {
      return { success: false, error: 'Invalid reply settings.' };
    }
    const clamp = (v: number, lo: number, hi: number) =>
      Math.min(hi, Math.max(lo, Math.trunc(Number(v) || lo)));
    const { error } = await adminClient.from('companies').update({
      ai_replies_enabled: input.enabled === true,
      reply_kill_switch: input.killSwitch === true,
      reply_language: input.language,
      reply_tone: input.tone,
      reply_signature: cleanStr(input.signature, 80),
      reply_contact_channel: cleanStr(input.contactChannel, 120),
      reply_daily_limit: clamp(input.dailyLimit, 1, 1000),
      reply_monthly_limit: clamp(input.monthlyLimit, 1, 10000),
      reply_monthly_budget_usd: Math.min(1000, Math.max(0, Number(input.monthlyBudgetUsd) || 0)),
    }).eq('id', companyId);
    if (error) return { success: false, error: safeError(error, 'Failed to save settings.') };
    await audit(adminClient, {
      company_id: companyId, actor_id: profile.id, event: 'settings_updated',
      detail: { enabled: input.enabled === true, killSwitch: input.killSwitch === true },
    });
    revalidatePath('/dashboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to save settings.') };
  }
}
