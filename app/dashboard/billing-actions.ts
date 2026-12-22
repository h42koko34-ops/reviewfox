'use server';

// Company billing view: financial permission required, company-scoped
// by the verified profile. No payment data is ever returned.
import { permissionsOf, requireProfile, safeError } from '@/lib/server/auth';
import { loadCompanyBilling, type CompanyBilling } from '@/lib/server/billing';

export async function getCompanyBilling(): Promise<{
  success: boolean; error?: string; billing?: CompanyBilling | null;
}> {
  try {
    const { adminClient, company } = await requireProfile(['company_admin']);
    if (!company) return { success: false, error: 'Unauthorized access.' };
    if (!permissionsOf(company).can_view_financials) {
      return { success: false, error: 'LOCKED_FEATURE' };
    }
    try {
      await adminClient.rpc('generate_billing_notifications', {
        p_company_id: company.id,
      });
    } catch { /* best effort */ }
    return { success: true, billing: await loadCompanyBilling(adminClient, company.id) };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load billing.') };
  }
}
