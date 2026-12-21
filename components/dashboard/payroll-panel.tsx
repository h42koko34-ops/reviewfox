// File: components/dashboard/payroll-panel.tsx
'use client';

import { useState, useTransition } from 'react';
import { toast } from 'sonner';
import { Download, Loader2, Lock } from 'lucide-react';
import { useLanguage } from '@/lib/i18n/language-context';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import type { AdminPermissions, Company } from '@/lib/types/database';
import type { PayrollRow } from '@/lib/types/dashboard';
import { generatePayrollReport, updateCurrencyCode, updateRewardAmount, type RoiPeriodInput } from '@/app/dashboard/actions';
import { CURRENCY_CODES, formatMoney } from '@/lib/owner/roi';

function downloadBase64File(base64: string, filename: string) {
  const byteCharacters = atob(base64);
  const byteNumbers = new Array(byteCharacters.length);
  for (let i = 0; i < byteCharacters.length; i++) byteNumbers[i] = byteCharacters.charCodeAt(i);
  const blob = new Blob([new Uint8Array(byteNumbers)], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * Payroll for the selected ROI period. Rows come from the same server
 * aggregation as the dashboard cards and the Excel export, so the three
 * always reconcile. No client-side recomputation from a claims sample.
 */
export function PayrollPanel({
  company,
  rows,
  currencyCode,
  periodInput,
  includeFinancials,
}: {
  company: Company;
  rows: PayrollRow[];
  currencyCode: string | null;
  periodInput: RoiPeriodInput;
  includeFinancials: boolean;
}) {
  const { t, dir } = useLanguage();
  const isAr = dir === 'rtl';
  const locale = isAr ? 'ar-EG' : 'en-US';
  const permissions = company.admin_permissions as AdminPermissions;
  const [rewardAmount, setRewardAmount] = useState(company.reward_per_review);
  const [currency, setCurrency] = useState(currencyCode ?? '');
  const [isSaving, startSaving] = useTransition();
  const [isExporting, startExporting] = useTransition();

  const grandTotal = rows.reduce((sum, r) => sum + Number(r.totalReward ?? 0), 0);
  const grandMatched = rows.reduce((sum, r) => sum + r.matchedCount, 0);

  function handleSaveReward() {
    startSaving(async () => {
      const result = await updateRewardAmount(rewardAmount);
      if (result.success) toast.success(t.common.saving);
      else if (result.error === 'LOCKED_FEATURE') {
        toast.error(t.dashboard.payroll.rewardLocked);
        setRewardAmount(company.reward_per_review);
      } else toast.error(result.error ?? t.godMode.toastError);
    });
  }

  function handleSaveCurrency() {
    if (!currency) return;
    startSaving(async () => {
      const result = await updateCurrencyCode(currency);
      if (result.success) toast.success(isAr ? 'تم حفظ العملة. حدّث الصفحة لعرضها.' : 'Currency saved. Refresh to display it.');
      else toast.error(result.error ?? t.godMode.toastError);
    });
  }

  function handleExport() {
    startExporting(async () => {
      const result = await generatePayrollReport(periodInput);
      if (result.success && result.base64 && result.filename) {
        downloadBase64File(result.base64, result.filename);
        toast.success(t.dashboard.excelExport.toastSuccess);
      } else if (result.error === 'LOCKED_FEATURE') {
        toast.error(t.dashboard.excelExport.lockedTooltip);
      } else toast.error(result.error ?? t.dashboard.excelExport.toastError);
    });
  }

  if (!includeFinancials) {
    return (
      <section className="rounded-2xl border border-zinc-200 bg-white p-6 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
        <h2 className="flex items-center gap-2 text-lg font-extrabold text-zinc-900 dark:text-white">
          <Lock className="h-4 w-4" /> {t.dashboard.payroll.title}
        </h2>
        <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
          {isAr
            ? 'البيانات المالية مخفية عن حسابك. اطلب من المشرف العام تفعيل صلاحية عرض البيانات المالية.'
            : 'Financial data is hidden for your account. Ask the super admin to enable financial viewing.'}
        </p>
      </section>
    );
  }

  return (
    <section className="rounded-2xl border border-white/20 bg-white/60 p-6 shadow-xl backdrop-blur-xl dark:border-white/10 dark:bg-zinc-900/60">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-extrabold text-zinc-900 dark:text-white">{t.dashboard.payroll.title}</h2>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            {isAr
              ? 'نفس فترة وأرقام لوحة العائد، بسعر المكافأة وقت المنح، وتشمل الموظفين السابقين.'
              : 'Same period and numbers as the ROI dashboard, at grant-time reward snapshots, including former employees.'}
          </p>
        </div>
        {permissions.can_export_excel ? (
          <Button onClick={handleExport} disabled={isExporting} className="gap-2 bg-orange-500 text-white hover:bg-orange-600">
            {isExporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            {isExporting ? t.dashboard.excelExport.generating : t.dashboard.excelExport.button}
          </Button>
        ) : (
          <Tooltip>
            <TooltipTrigger render={<span className="inline-block" />}>
              <Button disabled className="gap-2 opacity-60">
                <Lock className="h-4 w-4" /> {t.dashboard.excelExport.button}
              </Button>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs text-center">{t.dashboard.excelExport.lockedTooltip}</TooltipContent>
          </Tooltip>
        )}
      </div>

      <div className="mb-5 flex flex-wrap items-end gap-3 rounded-xl border border-zinc-200/70 bg-white/50 p-4 dark:border-zinc-800 dark:bg-zinc-900/40">
        <div className="space-y-1.5">
          <label className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
            {t.dashboard.payroll.rewardPerReview}
          </label>
          <Input
            type="number" step="0.01" min={0}
            disabled={!permissions.can_edit_reward_amount}
            value={rewardAmount}
            onChange={(e) => setRewardAmount(Number(e.target.value))}
            className="w-40"
          />
        </div>
        {permissions.can_edit_reward_amount ? (
          <Button size="sm" onClick={handleSaveReward} disabled={isSaving} className="bg-orange-500 text-white hover:bg-orange-600">
            {isSaving && <Loader2 className="me-1.5 h-3.5 w-3.5 animate-spin" />}
            {t.dashboard.payroll.saveReward}
          </Button>
        ) : (
          <span className="flex items-center gap-1.5 text-xs font-medium text-zinc-400">
            <Lock className="h-3.5 w-3.5" /> {t.dashboard.payroll.rewardLocked}
          </span>
        )}
        <div className="space-y-1.5">
          <label className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
            {isAr ? 'عملة الشركة' : 'Company currency'}
          </label>
          <select
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
            className="h-9 rounded-md border border-zinc-300 bg-white px-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
            aria-label={isAr ? 'عملة الشركة' : 'Company currency'}
          >
            <option value="">{isAr ? 'اختر العملة' : 'Select currency'}</option>
            {CURRENCY_CODES.map((code) => <option key={code} value={code}>{code}</option>)}
          </select>
        </div>
        <Button size="sm" variant="outline" onClick={handleSaveCurrency} disabled={isSaving || !currency}>
          {isAr ? 'حفظ العملة' : 'Save currency'}
        </Button>
        {!currencyCode && (
          <p className="w-full text-xs text-amber-600 dark:text-amber-400">
            {isAr
              ? 'العملة غير مضبوطة بعد؛ الأرقام تظهر من غير عملة حتى تختارها. تغيير العملة يغير التسمية فقط ولا يحوّل المبالغ.'
              : 'Currency is not set yet; amounts show without a currency until you choose one. Changing it relabels only and never converts amounts.'}
          </p>
        )}
      </div>

      <div className="overflow-x-auto rounded-xl border border-zinc-200/60 dark:border-zinc-800">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.dashboard.payroll.employeeCol}</TableHead>
              <TableHead>{t.dashboard.payroll.matchedCol}</TableHead>
              <TableHead>{t.dashboard.payroll.totalCol}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.employeeId}>
                <TableCell className="font-medium">
                  {row.fullName}
                  {row.isFormer && (
                    <span className="ms-2 text-xs text-zinc-400">{isAr ? '(سابق)' : '(former)'}</span>
                  )}
                </TableCell>
                <TableCell>{row.matchedCount}</TableCell>
                <TableCell className="font-semibold text-orange-600">
                  {formatMoney(row.totalReward, currencyCode, locale)}
                </TableCell>
              </TableRow>
            ))}
            <TableRow>
              <TableCell className="font-extrabold">{t.dashboard.payroll.grandTotal}</TableCell>
              <TableCell className="font-extrabold">{grandMatched}</TableCell>
              <TableCell className="font-extrabold text-orange-600">
                {formatMoney(grandTotal, currencyCode, locale)}
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>
    </section>
  );
}
