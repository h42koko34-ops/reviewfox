// File: lib/supabase/admin.ts
// SERVICE-ROLE CLIENT — bypasses RLS. Server-only; every caller must first
// verify identity with getUser() and scope queries to the caller's company.
import 'server-only';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';

export function createAdminClient() {
  return createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );
}