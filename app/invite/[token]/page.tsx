// File: app/invite/[token]/page.tsx
import type { Metadata } from 'next';
import { createAdminClient } from '@/lib/supabase/admin';
import {
  hashInviteToken,
  inviteStatus,
  isPlausibleInviteToken,
} from '@/lib/onboarding/invitations';
import { acceptEmployeeInvitation } from './actions';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'ReviewFox | دعوة موظف',
  robots: { index: false, follow: false },
};

const ERROR_MESSAGES: Record<string, [string, string]> = {
  invalid: ['رابط الدعوة غير صالح.', 'This invitation link is invalid.'],
  expired: ['انتهت صلاحية الدعوة. اطلب رابطًا جديدًا من مديرك.', 'This invitation has expired. Ask your manager for a new link.'],
  used: ['هذه الدعوة لم تعد متاحة.', 'This invitation is no longer available.'],
  password: ['كلمة المرور يجب أن تكون بين 10 و128 حرفًا.', 'Password must be between 10 and 128 characters.'],
  mismatch: ['كلمتا المرور غير متطابقتين.', 'Passwords do not match.'],
  quota: ['اكتمل عدد الموظفين المسموح به حاليًا. تواصل مع مديرك.', 'The employee limit is currently full. Contact your manager.'],
  rate_limited: ['محاولات كثيرة. انتظر قليلًا ثم حاول مرة أخرى.', 'Too many attempts. Wait a few minutes and try again.'],
  failed: ['تعذر إنشاء الحساب. حاول مرة أخرى.', 'Could not create the account. Please try again.'],
};

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md items-center px-4 py-10">
      <section className="w-full space-y-5 rounded-3xl border border-orange-500/25 bg-white p-6 shadow-sm dark:bg-zinc-900">
        <div>
          <p className="text-xs font-bold text-orange-600">ReviewFox</p>
          <h1 className="mt-1 text-xl font-extrabold">دعوة للانضمام كموظف</h1>
          <p className="text-sm text-zinc-500">Employee invitation</p>
        </div>
        {children}
      </section>
    </main>
  );
}

function Notice({ code }: { code: string }) {
  const [ar, en] = ERROR_MESSAGES[code] ?? ERROR_MESSAGES.invalid;
  return (
    <div className="space-y-1 rounded-2xl bg-red-500/10 px-4 py-3 text-sm font-semibold text-red-700 dark:text-red-400">
      <p>{ar}</p>
      <p className="text-xs font-medium">{en}</p>
    </div>
  );
}

export default async function InvitePage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { token } = await params;
  const errorParam = (await searchParams).error;
  const errorCode = typeof errorParam === 'string' ? errorParam : null;

  // Only the hash is queried; the raw token is never stored or logged.
  let invitation: {
    company_id: string;
    email: string;
    full_name: string;
    expires_at: string;
    accepted_at: string | null;
    revoked_at: string | null;
  } | null = null;
  let companyName: string | null = null;
  if (isPlausibleInviteToken(token)) {
    try {
      const admin = createAdminClient();
      const { data } = await admin
        .from('employee_invitations')
        .select('company_id, email, full_name, expires_at, accepted_at, revoked_at')
        .eq('token_hash', hashInviteToken(token))
        .maybeSingle();
      invitation = data ?? null;
      if (invitation) {
        const { data: company } = await admin
          .from('companies')
          .select('name, status')
          .eq('id', invitation.company_id)
          .maybeSingle();
        if (company?.status === 'active') companyName = company.name;
        else invitation = null;
      }
    } catch {
      invitation = null;
    }
  }

  if (!invitation || !companyName) {
    return (
      <Shell>
        <Notice code="invalid" />
      </Shell>
    );
  }

  const status = inviteStatus({
    expiresAt: invitation.expires_at,
    acceptedAt: invitation.accepted_at,
    revokedAt: invitation.revoked_at,
  });
  if (status !== 'pending') {
    return (
      <Shell>
        <Notice code={status === 'expired' ? 'expired' : 'used'} />
      </Shell>
    );
  }

  const expires = new Date(invitation.expires_at);
  return (
    <Shell>
      {errorCode && <Notice code={errorCode} />}
      <div className="space-y-1 rounded-2xl bg-orange-500/10 px-4 py-3 text-sm">
        <p>أهلًا <strong>{invitation.full_name}</strong>، تمت دعوتك للانضمام إلى <strong>{companyName}</strong>.</p>
        <p className="text-zinc-600 dark:text-zinc-300" dir="ltr">{invitation.email}</p>
        <p className="text-xs text-zinc-500">
          تنتهي الدعوة في {expires.toLocaleString('ar-EG')} · Expires {expires.toLocaleString('en-GB')}
        </p>
      </div>
      <form action={acceptEmployeeInvitation} className="space-y-4">
        <input type="hidden" name="token" value={token} />
        <label className="block text-sm font-semibold">
          كلمة المرور <span className="font-normal text-zinc-500">/ Password</span>
          <input
            type="password"
            name="password"
            required
            minLength={10}
            maxLength={128}
            autoComplete="new-password"
            className="mt-1 w-full rounded-xl border px-3 py-2 dark:bg-zinc-950"
          />
          <span className="mt-1 block text-xs font-normal text-zinc-500">10 أحرف على الأقل · At least 10 characters</span>
        </label>
        <label className="block text-sm font-semibold">
          تأكيد كلمة المرور <span className="font-normal text-zinc-500">/ Confirm password</span>
          <input
            type="password"
            name="confirmPassword"
            required
            minLength={10}
            maxLength={128}
            autoComplete="new-password"
            className="mt-1 w-full rounded-xl border px-3 py-2 dark:bg-zinc-950"
          />
        </label>
        <button
          type="submit"
          className="w-full rounded-xl bg-orange-500 px-4 py-2.5 text-sm font-bold text-white"
        >
          إنشاء الحساب · Create account
        </button>
      </form>
    </Shell>
  );
}
