// Finer permissions + branch scope (later-expansions item 2).
// Pure logic only: no DB, no server-only imports, unit-testable.
//
// Backward-compatibility contract (critical):
// - company_admin with capabilities === null/undefined keeps FULL access,
//   exactly as before this feature. Nothing narrows or widens silently.
// - branch_scope === null/undefined means ALL branches (current behaviour).
// - Only when an owner explicitly sets capabilities / branch_scope does
//   access narrow. An empty branch_scope array means NO branches.
// - employee role never gains admin capabilities, even if the column is set
//   by mistake; super_admin is unrestricted (internal ops).

export const CAPABILITIES = [
  'view_dashboard',
  'manage_employees',
  'review_claims',
  'view_reviews',
  'manage_replies',
  'view_payroll',
  'export_payroll',
  'view_financials',
  'export_data',
  'request_deletion',
  'manage_settings',
  'manage_permissions',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const CAPABILITY_PRESETS = {
  company_owner: [...CAPABILITIES],
  branch_manager: [
    'view_dashboard', 'manage_employees', 'review_claims',
    'view_reviews', 'manage_replies', 'view_payroll',
  ],
  reviewer: ['view_dashboard', 'review_claims', 'view_reviews'],
  payroll_accountant: [
    'view_dashboard', 'view_payroll', 'export_payroll', 'view_financials',
  ],
} as const satisfies Record<string, readonly Capability[]>;
export type CapabilityPreset = keyof typeof CAPABILITY_PRESETS;

export const PRESET_LABELS_AR: Record<CapabilityPreset, string> = {
  company_owner: 'مالك الشركة',
  branch_manager: 'مدير فرع',
  reviewer: 'مراجع مطالبات',
  payroll_accountant: 'محاسب رواتب',
};

export interface PermissionProfile {
  role: string;
  company_id?: string | null;
  is_active?: boolean | null;
  /** null/undefined = legacy full access for company_admin. */
  capabilities?: unknown;
  /** null/undefined = all branches; [] = no branches. */
  branch_scope?: readonly string[] | null;
}

const isCapability = (v: unknown): v is Capability =>
  typeof v === 'string' && (CAPABILITIES as readonly string[]).includes(v);

/**
 * Normalize a stored capabilities value into an explicit set, or null when
 * the value means "legacy / not configured". Accepted shapes:
 * - null/undefined                       -> null (legacy)
 * - Capability[]                         -> exactly those (unknown dropped)
 * - { preset, grants?, revokes? }        -> preset +/- adjustments
 * - { [capability]: boolean }            -> true entries only
 * Anything unrecognized returns an EMPTY set (fail closed), never full.
 */
export function normalizeCapabilities(raw: unknown): Set<Capability> | null {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) return new Set(raw.filter(isCapability));
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.preset === 'string' && obj.preset in CAPABILITY_PRESETS) {
      const set = new Set<Capability>(
        CAPABILITY_PRESETS[obj.preset as CapabilityPreset],
      );
      if (Array.isArray(obj.grants)) obj.grants.filter(isCapability).forEach((c) => set.add(c));
      if (Array.isArray(obj.revokes)) obj.revokes.filter(isCapability).forEach((c) => set.delete(c));
      return set;
    }
    const set = new Set<Capability>();
    for (const cap of CAPABILITIES) if (obj[cap] === true) set.add(cap);
    return set;
  }
  return new Set();
}

/** Effective capabilities for a profile. Employees always get none. */
export function resolveCapabilities(profile: PermissionProfile): Set<Capability> {
  if (profile.is_active === false) return new Set();
  if (profile.role === 'super_admin') return new Set(CAPABILITIES);
  if (profile.role !== 'company_admin') return new Set();
  return normalizeCapabilities(profile.capabilities) ?? new Set(CAPABILITIES);
}

export function hasCapability(profile: PermissionProfile, cap: Capability): boolean {
  return resolveCapabilities(profile).has(cap);
}

export function hasAllCapabilities(
  profile: PermissionProfile, caps: readonly Capability[],
): boolean {
  const set = resolveCapabilities(profile);
  return caps.every((c) => set.has(c));
}

/**
 * Branch access. A null branchId means a company-wide row (no branch):
 * only all-branch profiles may see it, so scoped managers never leak
 * company-wide data. Employees/super_admin handled by role first.
 */
export function canAccessBranch(
  profile: PermissionProfile, branchId: string | null | undefined,
): boolean {
  if (profile.is_active === false) return false;
  if (profile.role === 'super_admin') return true;
  if (profile.role !== 'company_admin') return false;
  const scope = profile.branch_scope;
  if (scope === null || scope === undefined) return true;
  if (!branchId) return false;
  return scope.includes(branchId);
}

/** Capability AND branch scope must both pass for a branch-bound action. */
export function canActOnBranch(
  profile: PermissionProfile, cap: Capability, branchId: string | null | undefined,
): boolean {
  return hasCapability(profile, cap) && canAccessBranch(profile, branchId);
}

/** Keep only rows inside the profile's branch scope (zero out-of-scope). */
export function filterByBranchScope<T>(
  rows: readonly T[],
  profile: PermissionProfile,
  getBranchId: (row: T) => string | null | undefined,
): T[] {
  return rows.filter((row) => canAccessBranch(profile, getBranchId(row)));
}

/**
 * Validate an owner-submitted capability assignment before persisting.
 * Returns a storable value or an error code. Refuses to let a non-owner
 * preset silently include owner-only powers (deletion/permissions) unless
 * explicitly granted one by one.
 */
export function validateCapabilityAssignment(input: {
  preset?: string | null;
  grants?: unknown;
  revokes?: unknown;
  branchScope?: unknown;
}): { ok: true; capabilities: unknown; branchScope: string[] | null }
  | { ok: false; error: string } {
  let capabilities: unknown = null;
  if (input.preset !== null && input.preset !== undefined) {
    if (!(input.preset in CAPABILITY_PRESETS)) return { ok: false, error: 'UNKNOWN_PRESET' };
    const grants = Array.isArray(input.grants) ? input.grants : [];
    const revokes = Array.isArray(input.revokes) ? input.revokes : [];
    if (!grants.every(isCapability) || !revokes.every(isCapability)) {
      return { ok: false, error: 'UNKNOWN_CAPABILITY' };
    }
    capabilities = { preset: input.preset, grants, revokes };
  } else if (input.grants !== undefined) {
    if (!Array.isArray(input.grants) || !input.grants.every(isCapability)) {
      return { ok: false, error: 'UNKNOWN_CAPABILITY' };
    }
    capabilities = [...new Set(input.grants as Capability[])];
  }
  let branchScope: string[] | null = null;
  if (input.branchScope !== null && input.branchScope !== undefined) {
    if (!Array.isArray(input.branchScope)
      || !input.branchScope.every((v) => typeof v === 'string' && v.length > 0)) {
      return { ok: false, error: 'INVALID_BRANCH_SCOPE' };
    }
    branchScope = [...new Set(input.branchScope as string[])];
  }
  return { ok: true, capabilities, branchScope };
}
