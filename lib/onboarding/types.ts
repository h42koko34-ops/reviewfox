export type GoogleErrorCode =
  | 'access_denied'
  | 'invalid_state'
  | 'unauthorized'
  | 'missing_refresh_token'
  | 'token_failed'
  | 'token_expired'
  | 'no_locations'
  | 'location_forbidden'
  | 'rate_limited'
  | 'sync_failed'
  | 'not_connected'
  | 'no_selected_locations'
  | 'server_error'
  | 'db_error';

export interface DiscoveredGoogleLocation {
  path: string;
  title: string | null;
  address: string | null;
  selected: boolean;
  locationId: string | null;
  branchName: string | null;
}

export interface OnboardingStep {
  key: 'basics' | 'google' | 'locations' | 'sync' | 'employee' | 'test_claim';
  done: boolean;
}

export interface OnboardingState {
  steps: OnboardingStep[];
  completed: number;
  total: number;
  percent: number;
  nextStep: OnboardingStep['key'] | null;
  complete: boolean;
  basics: {
    currencyCode: string | null;
    rewardPerReview: number;
    maxDailyClaims: number;
    timezone: string;
    firstBranchName: string | null;
    firstBranchId: string | null;
  };
  google: {
    connected: boolean;
    email: string | null;
    connectedAt: string | null;
    lastSyncAt: string | null;
    lastSyncStatus: 'ok' | 'error' | 'partial' | null;
    lastSyncCount: number | null;
    lastSyncError: string | null;
    selectedLocations: number;
  };
  locations: Array<{
    id: string;
    name: string;
    googleLocationName: string | null;
    googleSelected: boolean;
    googleTitle: string | null;
    googleAddress: string | null;
  }>;
  invitations: Array<{
    id: string;
    email: string;
    fullName: string;
    locationId: string | null;
    expiresAt: string;
    acceptedAt: string | null;
    revokedAt: string | null;
    createdAt: string;
  }>;
  employeeCount: number;
  testClaim: {
    id: string;
    invoiceNumber: string;
    status: string;
    completedAt: string | null;
    createdAt: string;
  } | null;
}

export function googleErrorMessage(code: string | null | undefined, isAr: boolean): string {
  const messages: Record<string, [string, string]> = {
    access_denied: ['رفضت منح صلاحية Google. أعد الربط ووافق على صلاحية إدارة النشاط.', 'Google permission was denied. Reconnect and grant business management access.'],
    invalid_state: ['انتهت جلسة الربط أو تغيرت. ابدأ الربط من جديد من هذه الصفحة.', 'The connection session expired. Start again from this page.'],
    unauthorized: ['الحساب الحالي غير مخول لربط هذه الشركة. سجل دخولك كمدير الشركة ثم حاول.', 'This account cannot connect this company. Sign in as the company admin and retry.'],
    missing_refresh_token: ['Google لم يرسل صلاحية مزامنة دائمة. افصل الربط ثم أعد الربط ووافق على كل الصلاحيات.', 'Google did not return offline sync access. Disconnect, reconnect, and grant all permissions.'],
    token_failed: ['تعذر تبادل رمز Google. أعد الربط من جديد.', 'Google token exchange failed. Reconnect again.'],
    token_expired: ['انتهت صلاحية ربط Google أو أُلغيت. أعد الربط لاستئناف المزامنة.', 'Google access expired or was revoked. Reconnect to resume sync.'],
    no_locations: ['حساب Google لا يدير أي فرع ظاهر. استخدم حساب مالك/مدير النشاط على Google.', 'This Google account manages no visible locations. Use the business owner/manager account.'],
    location_forbidden: ['صلاحيتك على أحد الفروع غير كافية. اطلب صلاحية مدير للفرع على Google ثم أعد المحاولة.', 'Your access to a location is insufficient. Request manager access on Google and retry.'],
    rate_limited: ['Google حدّت الطلبات مؤقتًا. انتظر دقائق ثم اضغط «زامن الآن».', 'Google temporarily rate-limited requests. Wait a few minutes and sync again.'],
    no_selected_locations: ['اختر فرعًا واحدًا على الأقل قبل المزامنة.', 'Select at least one location before syncing.'],
    not_connected: ['اربط Google أولًا ثم اختر الفروع.', 'Connect Google first, then select locations.'],
    sync_failed: ['فشلت المزامنة. راجع الربط ثم أعد المحاولة.', 'Sync failed. Check the connection and retry.'],
    server_error: ['إعداد Google على الخادم غير مكتمل. تواصل مع الدعم.', 'Google server configuration is incomplete. Contact support.'],
    db_error: ['تعذر حفظ الربط. أعد المحاولة، وإن تكرر تواصل مع الدعم.', 'Could not save the connection. Retry or contact support.'],
  };
  const pair = messages[code ?? ''] ?? messages.sync_failed;
  return isAr ? pair[0] : pair[1];
}

export function computeOnboardingSteps(input: {
  currencyCode: string | null;
  rewardPerReview: number;
  timezone: string | null;
  branchCount: number;
  googleConnected: boolean;
  selectedLocations: number;
  lastSyncStatus: string | null;
  employeeCount: number;
  hasTestClaim: boolean;
}): OnboardingStep[] {
  return [
    { key: 'basics', done: Boolean(input.currencyCode && input.rewardPerReview > 0 && input.timezone && input.branchCount > 0) },
    { key: 'google', done: input.googleConnected },
    { key: 'locations', done: input.selectedLocations > 0 },
    { key: 'sync', done: input.lastSyncStatus === 'ok' || input.lastSyncStatus === 'partial' },
    { key: 'employee', done: input.employeeCount > 0 },
    { key: 'test_claim', done: input.hasTestClaim },
  ];
}
