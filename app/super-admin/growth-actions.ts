'use server';

import { revalidatePath } from 'next/cache';
import { requireProfile, safeError } from '@/lib/server/auth';
import { isUuid } from '@/lib/security/validation';
import {
  DEMO_REQUEST_STATUSES,
  type DemoRequestStatus,
} from '@/lib/growth/demo-request';

/**
 * Manual trial path: a super admin moves a demo request through its
 * statuses and may link it to an existing company once a trial company
 * has been created by hand. No self-service account creation anywhere.
 */
export async function updateDemoRequest(input: {
  id: string;
  status: DemoRequestStatus;
  trialCompanyId: string | null;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient } = await requireProfile(['super_admin'], {
      requireActiveCompany: false,
    });
    if (!input || !isUuid(input.id)) return { success: false, error: 'Invalid request.' };
    if (!(DEMO_REQUEST_STATUSES as readonly string[]).includes(input.status)) {
      return { success: false, error: 'Invalid status.' };
    }
    if (input.trialCompanyId !== null && !isUuid(input.trialCompanyId)) {
      return { success: false, error: 'Invalid trial company.' };
    }
    if (input.trialCompanyId) {
      const { data: company, error: companyError } = await adminClient
        .from('companies')
        .select('id')
        .eq('id', input.trialCompanyId)
        .maybeSingle();
      if (companyError || !company) return { success: false, error: 'Company not found.' };
    }

    const { data, error } = await adminClient
      .from('demo_requests')
      .update({
        status: input.status,
        trial_company_id: input.trialCompanyId,
        updated_at: new Date().toISOString(),
      })
      .eq('id', input.id)
      .select('id');
    if (error || !data?.length) {
      return { success: false, error: safeError(error, 'Failed to update demo request.') };
    }
    revalidatePath('/super-admin');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to update demo request.') };
  }
}
