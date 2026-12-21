'use client';

import { useCallback, useEffect, useRef, useState, useTransition } from 'react';
import { toast } from 'sonner';
import { CheckCircle2, ChevronDown, Loader2, MessageCircle, Mic, MicOff, PencilLine, QrCode, Send, Trash2, WifiOff } from 'lucide-react';
import { useLanguage } from '@/lib/i18n/language-context';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import type { EnabledFeatures, PreClaim } from '@/lib/types/database';
import { sendClaimWhatsAppInvite, submitPreClaim } from '@/app/employee/actions';
import { OcrCaptureButton } from './ocr-capture-button';
import {
  CLAIM_DRAFT_KEY, CLAIM_TIMING_KEY, applyOcrToDraft, claimStatusMessage,
  dateTimeLocalInTimeZone, dateTimeLocalToIso, newClientSubmissionId, parseDraft,
  serializeDraft, type ClaimDraft, type ClaimTiming,
} from '@/lib/employee/claim-flow';

interface Props {
  enabledFeatures: EnabledFeatures;
  remaining: number;
  timezone?: string;
  onSubmitted: (claim: PreClaim) => void;
  googleReviewUrl?: string | null;
}
const QUICK_TAG_KEYS = ['positive', 'negative', 'neutral', 'followUp'] as const;

function emptyDraft(timezone?: string): ClaimDraft {
  const now = new Date().toISOString();
  return {
    version: 1, clientSubmissionId: newClientSubmissionId(), expectedClientName: '', invoiceNumber: '',
    invoiceTimestamp: dateTimeLocalInTimeZone(new Date(), timezone), selectedTags: [], voiceTranscript: '',
    ocrCapturedName: '', ocrConfidence: null, uncertainFields: [], savedAt: now, startedAt: now,
  };
}
function formatPhone(raw: string): string {
  let d = raw.replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('01')) d = `20${d.slice(1)}`;
  else if (d.length === 10 && d.startsWith('05')) d = `966${d.slice(1)}`;
  else if (d.startsWith('0')) d = `20${d.slice(1)}`;
  return d;
}

export function NewClaimForm({ enabledFeatures, remaining, timezone, onSubmitted, googleReviewUrl }: Props) {
  const { t, dir } = useLanguage(); const isAr = dir === 'rtl';
  const [draft, setDraft] = useState<ClaimDraft>(() => {
    if (typeof window !== 'undefined') {
      const restored = parseDraft(window.localStorage.getItem(CLAIM_DRAFT_KEY));
      if (restored && (restored.expectedClientName || restored.invoiceNumber)) return restored;
    }
    return emptyDraft(timezone);
  });
  const [stage, setStage] = useState<'start' | 'review' | 'success'>('start');
  const [hasDraft, setHasDraft] = useState(() => typeof window !== 'undefined' && Boolean(parseDraft(window.localStorage.getItem(CLAIM_DRAFT_KEY))?.invoiceNumber || parseDraft(window.localStorage.getItem(CLAIM_DRAFT_KEY))?.expectedClientName));
  const [preview, setPreview] = useState<string | null>(null);
  const [showOptional, setShowOptional] = useState(false);
  const [showTime, setShowTime] = useState(false);
  const [phone, setPhone] = useState('');
  const [consent, setConsent] = useState(false);
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
  const [savedClaim, setSavedClaim] = useState<PreClaim | null>(null);
  const [waState, setWaState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  const [isPending, startTransition] = useTransition();
  const [isRecording, setIsRecording] = useState(false);
  const recognitionRef = useRef<{ stop: () => void } | null>(null);
  const startedRef = useRef<number>(0);
  const ocrMsRef = useRef<number | undefined>(undefined);
  const submittingRef = useRef(false);

  useEffect(() => {
    const on = () => setOnline(true); const off = () => setOnline(false);
    window.addEventListener('online', on); window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);

  useEffect(() => {
    if (stage === 'success') return;
    if (!draft.expectedClientName && !draft.invoiceNumber && !draft.voiceTranscript) return;
    const next = { ...draft, savedAt: new Date().toISOString() };
    window.localStorage.setItem(CLAIM_DRAFT_KEY, serializeDraft(next));
  }, [draft, stage]);

  const recordTiming = useCallback((outcome: 'success' | 'failure', submitMs?: number) => {
    try {
      const raw = window.localStorage.getItem(CLAIM_TIMING_KEY);
      const samples = raw ? (JSON.parse(raw) as ClaimTiming[]) : [];
      samples.push({ totalMs: Date.now() - startedRef.current, ocrMs: ocrMsRef.current, submitMs, outcome, at: new Date().toISOString() });
      window.localStorage.setItem(CLAIM_TIMING_KEY, JSON.stringify(samples.slice(-50)));
    } catch { /* timing is best-effort and contains no client data */ }
  }, []);

  const update = (patch: Partial<ClaimDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const uncertain = (field: string) => draft.uncertainFields.includes(field);

  function discardDraft() {
    window.localStorage.removeItem(CLAIM_DRAFT_KEY);
    setDraft(emptyDraft(timezone)); setHasDraft(false); setPreview(null); setStage('start');
    startedRef.current = Date.now(); ocrMsRef.current = undefined;
  }

  function toggleTag(key: string) {
    update({ selectedTags: draft.selectedTags.includes(key) ? draft.selectedTags.filter((x) => x !== key) : [...draft.selectedTags, key] });
  }

  function toggleVoice() {
    type Recognition = { lang: string; interimResults: boolean; maxAlternatives: number; onstart: (() => void) | null; onresult: ((e: { results: { 0: { transcript: string } }[] }) => void) | null; onerror: (() => void) | null; onend: (() => void) | null; start: () => void; stop: () => void };
    const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!Ctor) { toast.error(isAr ? 'المتصفح لا يدعم التسجيل الصوتي.' : 'Voice recognition is not supported.'); return; }
    if (isRecording && recognitionRef.current) { recognitionRef.current.stop(); setIsRecording(false); return; }
    const rec = new Ctor(); rec.lang = isAr ? 'ar-EG' : 'en-US'; rec.interimResults = false; rec.maxAlternatives = 1;
    rec.onstart = () => setIsRecording(true);
    rec.onresult = (e) => update({ voiceTranscript: `${draft.voiceTranscript} ${e.results[0][0].transcript}`.trim() });
    rec.onerror = () => { setIsRecording(false); toast.error(isAr ? 'تعذر التقاط الصوت.' : 'Microphone error.'); };
    rec.onend = () => setIsRecording(false);
    recognitionRef.current = rec; rec.start();
  }

  async function optionalLocation(): Promise<{ lat: number | null; lng: number | null; zone: string | null }> {
    if (!('geolocation' in navigator)) return { lat: null, lng: null, zone: null };
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => resolve({ lat: null, lng: null, zone: null }), 3000);
      navigator.geolocation.getCurrentPosition(
        (pos) => { window.clearTimeout(timer); const lat = Math.round(pos.coords.latitude * 100) / 100; const lng = Math.round(pos.coords.longitude * 100) / 100; resolve({ lat, lng, zone: `${lat.toFixed(2)}, ${lng.toFixed(2)}` }); },
        () => { window.clearTimeout(timer); resolve({ lat: null, lng: null, zone: null }); },
        { enableHighAccuracy: false, timeout: 3000, maximumAge: 300000 },
      );
    });
  }

  const submit = useCallback(() => {
    if (submittingRef.current) return;
    if (!navigator.onLine) { toast.error(isAr ? 'المسودة محفوظة على الجهاز، هنبعتها لما النت يرجع.' : 'Draft saved on this device; retry when online.'); return; }
    submittingRef.current = true;
    const submitStarted = performance.now();
    startTransition(async () => {
      try {
        const gps = await optionalLocation();
        const iso = dateTimeLocalToIso(draft.invoiceTimestamp, timezone) ?? new Date().toISOString();
        const result = await submitPreClaim({
          expectedClientName: draft.expectedClientName.trim(),
          invoiceNumber: draft.invoiceNumber.trim(),
          invoiceTimestamp: iso,
          quickTags: enabledFeatures.quick_tags && draft.selectedTags.length ? draft.selectedTags : null,
          voiceTranscript: enabledFeatures.voice_notes && draft.voiceTranscript ? draft.voiceTranscript : null,
          ocrCapturedName: enabledFeatures.ocr_scanner && draft.ocrCapturedName ? draft.ocrCapturedName : null,
          clientConsent: consent,
          clientPhone: enabledFeatures.whatsapp_link && consent && phone.trim() ? formatPhone(phone) : null,
          latitude: gps.lat, longitude: gps.lng, locationZone: gps.zone,
          clientSubmissionId: draft.clientSubmissionId,
        });
        if (result.success && result.claim) {
          recordTiming('success', Math.round(performance.now() - submitStarted));
          window.localStorage.removeItem(CLAIM_DRAFT_KEY);
          setSavedClaim(result.claim); setStage('success'); setHasDraft(false);
          if (!result.idempotentReplay) onSubmitted(result.claim);
        } else {
          recordTiming('failure', Math.round(performance.now() - submitStarted));
          if (result.error === 'DUPLICATE_INVOICE') toast.error(isAr ? 'رقم الفاتورة ده متسجل قبل كده — عدّل الرقم أو افتح السجل.' : t.employee.newClaimForm.duplicateInvoice);
          else if (result.error === 'DAILY_LIMIT_REACHED') toast.error(t.employee.dailyLimit.reachedDesc);
          else toast.error(result.error ?? t.employee.newClaimForm.toastError);
        }
      } catch {
        recordTiming('failure', Math.round(performance.now() - submitStarted));
        toast.error(isAr ? 'المسودة محفوظة على الجهاز، هنبعتها لما النت يرجع.' : 'Draft saved on this device; retry when online.');
      } finally { submittingRef.current = false; }
    });
  }, [consent, draft, enabledFeatures, isAr, onSubmitted, phone, recordTiming, t, timezone]);

  useEffect(() => {
    if (!online || stage !== 'review' || !hasDraft) return;
    // One gentle retry when connectivity returns; idempotency makes it safe.
    const timer = window.setTimeout(() => { if (draft.expectedClientName.trim().length > 1 && draft.invoiceNumber.trim()) submit(); }, 800);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- retry only on reconnect
  }, [online]);

  async function sendWhatsAppAfterSave() {
    if (!savedClaim) return;
    setWaState('sending');
    const result = await sendClaimWhatsAppInvite(savedClaim.id).catch(() => ({ success: false }));
    setWaState(result.success ? 'sent' : 'failed');
    if (!result.success && phone.trim() && consent && googleReviewUrl) {
      const message = isAr ? `شكراً لزيارتك. إذا رغبت، شارك تقييمك الصادق على جوجل:\n${googleReviewUrl}` : `Thank you for visiting. If you wish, share your honest Google review:\n${googleReviewUrl}`;
      window.open(`https://wa.me/${formatPhone(phone)}?text=${encodeURIComponent(message)}`, '_blank', 'noopener,noreferrer');
    }
  }

  const isValid = draft.expectedClientName.trim().length > 1 && draft.invoiceNumber.trim().length > 0 && remaining > 0;
  const fieldClass = (field: string) => uncertain(field) ? 'border-amber-500 ring-2 ring-amber-500/25' : '';

  if (stage === 'success' && savedClaim) {
    return (
      <section className="space-y-4 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 p-5" aria-live="polite">
        <div className="flex items-start gap-3">
          <CheckCircle2 className="mt-0.5 h-7 w-7 shrink-0 text-emerald-600" />
          <div>
            <h2 className="text-lg font-extrabold">{isAr ? 'اتسجلت المطالبة' : 'Claim saved'}</h2>
            <p className="text-sm text-zinc-600 dark:text-zinc-300">{claimStatusMessage(savedClaim.status, isAr)}</p>
            <p className="mt-2 text-sm">{isAr ? 'رقم الفاتورة' : 'Invoice'}: <strong>{savedClaim.invoice_number}</strong></p>
            {savedClaim.verification_code && <p className="text-sm">{isAr ? 'كود التحقق' : 'Verification code'}: <strong>{savedClaim.verification_code}</strong></p>}
          </div>
        </div>
        {enabledFeatures.whatsapp_link && consent && phone.trim() && (
          <Button type="button" onClick={sendWhatsAppAfterSave} disabled={waState === 'sending' || waState === 'sent'} className="min-h-12 w-full gap-2 bg-emerald-600 text-white hover:bg-emerald-700">
            {waState === 'sending' ? <Loader2 className="h-4 w-4 animate-spin" /> : <MessageCircle className="h-4 w-4" />}
            {waState === 'sent' ? (isAr ? 'اتبعتت دعوة واتساب' : 'WhatsApp invite sent') : waState === 'failed' ? (isAr ? 'حاول واتساب تاني' : 'Retry WhatsApp') : (isAr ? 'إرسال دعوة واتساب (اختياري)' : 'Send WhatsApp invite (optional)')}
          </Button>
        )}
        {enabledFeatures.qr_gateway && googleReviewUrl && <p className="flex gap-2 text-xs text-zinc-500"><QrCode className="h-4 w-4 shrink-0" />{isAr ? 'اعرض رابط التقييم على العميل من صفحة الفرع؛ مسح QR ليس وسيلة تحقق.' : 'Show the review link from the branch page; QR is not verification.'}</p>}
        <Button type="button" onClick={discardDraft} className="min-h-12 w-full bg-orange-500 font-bold text-white hover:bg-orange-600">{isAr ? 'تسجيل مطالبة تانية' : 'Record another claim'}</Button>
      </section>
    );
  }

  return (
    <section className="space-y-4 rounded-2xl border border-white/20 bg-white/60 p-5 shadow-xl backdrop-blur-xl dark:border-white/10 dark:bg-zinc-900/60">
      <div>
        <h2 className="text-lg font-extrabold">{t.employee.newClaimForm.title}</h2>
        <p className="text-sm text-zinc-500">{isAr ? 'صوّر، راجع، وأكد — في شاشة واحدة.' : 'Photograph, review, confirm — on one screen.'}</p>
      </div>
      {!online && <p className="flex items-center gap-2 rounded-xl bg-amber-500/15 px-3 py-2 text-sm font-semibold text-amber-700 dark:text-amber-300"><WifiOff className="h-4 w-4" />{isAr ? 'المسودة محفوظة على الجهاز، هنبعتها لما النت يرجع.' : 'Draft saved on this device; it will retry when online.'}</p>}
      {hasDraft && stage === 'start' && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-orange-500/30 bg-orange-500/10 px-3 py-2 text-sm">
          <span>{isAr ? 'في مسودة محفوظة على الجهاز.' : 'A draft is saved on this device.'}</span>
          <span className="flex gap-2">
            <button type="button" className="font-extrabold text-orange-600 underline" onClick={() => setStage('review')}>{isAr ? 'استكمال' : 'Resume'}</button>
            <button type="button" aria-label={isAr ? 'حذف المسودة' : 'Delete draft'} className="text-zinc-500" onClick={discardDraft}><Trash2 className="h-4 w-4" /></button>
          </span>
        </div>
      )}

      {stage === 'start' && (
        <div className="space-y-3">
          {enabledFeatures.ocr_scanner ? (
            <OcrCaptureButton
              onStarted={() => { startedRef.current = Date.now(); }}
              onManual={() => setStage('review')}
              onExtracted={(data, previewUrl, durationMs) => {
                ocrMsRef.current = durationMs; setPreview(previewUrl);
                setDraft((d) => ({ ...d, ...applyOcrToDraft(d, data, timezone) }));
                setStage('review');
              }}
            />
          ) : null}
          <Button type="button" variant="outline" className="min-h-12 w-full gap-2 font-bold" onClick={() => { startedRef.current = Date.now(); setStage('review'); }}>
            <PencilLine className="h-4 w-4" />{isAr ? 'إدخال يدوي' : 'Manual entry'}
          </Button>
        </div>
      )}

      {stage === 'review' && (
        <div className="space-y-4 pb-20">
          {preview && // eslint-disable-next-line @next/next/no-img-element -- local compressed preview
            <img src={preview} alt={isAr ? 'صورة الفاتورة' : 'Invoice photo'} className="max-h-40 w-full rounded-xl object-cover" />}
          {draft.ocrConfidence !== null && <p className="text-xs font-semibold text-zinc-500">{isAr ? `ثقة القراءة ${draft.ocrConfidence}% — راجع الحقول المميزة بس.` : `OCR confidence ${draft.ocrConfidence}% — review highlighted fields only.`}</p>}
          <div className="space-y-2">
            <Label htmlFor="claim-client-name">{t.employee.newClaimForm.clientName}{uncertain('expectedClientName') && <span className="text-amber-600"> — {isAr ? 'راجع الحقل ده' : 'review this field'}</span>}</Label>
            <Input id="claim-client-name" autoComplete="off" className={fieldClass('expectedClientName')} value={draft.expectedClientName} onChange={(e) => update({ expectedClientName: e.target.value, uncertainFields: draft.uncertainFields.filter((x) => x !== 'expectedClientName') })} placeholder={t.employee.newClaimForm.clientNamePlaceholder} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="claim-invoice-number">{t.employee.newClaimForm.invoiceNumber}{uncertain('invoiceNumber') && <span className="text-amber-600"> — {isAr ? 'راجع الحقل ده' : 'review this field'}</span>}</Label>
            <Input id="claim-invoice-number" inputMode="text" className={fieldClass('invoiceNumber')} value={draft.invoiceNumber} onChange={(e) => update({ invoiceNumber: e.target.value, uncertainFields: draft.uncertainFields.filter((x) => x !== 'invoiceNumber') })} placeholder={t.employee.newClaimForm.invoiceNumberPlaceholder} />
          </div>
          <button type="button" className="text-sm font-bold text-orange-600 underline" onClick={() => setShowTime((v) => !v)}>{isAr ? 'تعديل وقت الفاتورة' : 'Edit invoice time'}</button>
          {showTime && (
            <div className="space-y-2">
              <Label htmlFor="claim-invoice-time">{t.employee.newClaimForm.invoiceTimestamp}</Label>
              <Input id="claim-invoice-time" type="datetime-local" className={fieldClass('invoiceTimestamp')} value={draft.invoiceTimestamp} onChange={(e) => update({ invoiceTimestamp: e.target.value })} />
            </div>
          )}

          <button type="button" aria-expanded={showOptional} className="flex w-full items-center justify-between rounded-xl border border-zinc-200 px-3 py-3 text-sm font-bold dark:border-zinc-800" onClick={() => setShowOptional((v) => !v)}>
            <span>{isAr ? 'إضافة تفاصيل اختيارية' : 'Add optional details'}</span>
            <ChevronDown className={`h-4 w-4 transition ${showOptional ? 'rotate-180' : ''}`} />
          </button>
          {showOptional && (
            <div className="space-y-4">
              {enabledFeatures.quick_tags && (
                <div className="space-y-2"><Label>{t.employee.newClaimForm.quickTagsLabel}</Label><div className="flex flex-wrap gap-2">
                  {QUICK_TAG_KEYS.map((key) => <button type="button" key={key} onClick={() => toggleTag(key)} className={`min-h-11 rounded-full border px-3 text-xs font-semibold ${draft.selectedTags.includes(key) ? 'border-orange-500 bg-orange-500 text-white' : 'border-zinc-300 bg-white text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300'}`}>{t.employee.newClaimForm.quickTagsOptions[key]}</button>)}
                </div></div>
              )}
              {enabledFeatures.voice_notes && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between"><Label>{t.employee.newClaimForm.voiceNotesLabel}</Label>
                    <button type="button" onClick={toggleVoice} className={`inline-flex min-h-11 items-center gap-1.5 rounded-lg px-3 text-xs font-bold ${isRecording ? 'animate-pulse bg-rose-500 text-white' : 'bg-orange-500/15 text-orange-600'}`}>{isRecording ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}{isRecording ? (isAr ? 'إيقاف' : 'Stop') : (isAr ? 'تسجيل صوتي' : 'Voice')}</button></div>
                  <Textarea value={draft.voiceTranscript} onChange={(e) => update({ voiceTranscript: e.target.value })} placeholder={t.employee.newClaimForm.voiceNotesPlaceholder} rows={3} />
                </div>
              )}
              {enabledFeatures.whatsapp_link && (
                <div className="space-y-2">
                  <Label htmlFor="claim-client-phone">{t.employee.newClaimForm.whatsappLabel}</Label>
                  <Input id="claim-client-phone" type="tel" autoComplete="off" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="01012345678" />
                  <label htmlFor="claim-client-consent" className="flex cursor-pointer items-start gap-2 text-xs font-semibold">
                    <input id="claim-client-consent" type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-0.5 h-4 w-4 accent-emerald-600" />
                    <span>{isAr ? 'وافق العميل صراحة على التواصل عبر واتساب وإرسال رابط التقييم. الرقم لا يُحفظ في المسودة المحلية.' : 'The client explicitly agreed to WhatsApp contact. The number is not stored in the local draft.'}</span>
                  </label>
                </div>
              )}
              <p className="text-[11px] text-zinc-500">{isAr ? 'الموقع اختياري ويُطلب عند الإرسال فقط بدقة مخفضة، ورفضه لا يمنع الحفظ.' : 'Location is optional, requested only on submit at reduced precision, and refusal never blocks saving.'}</p>
            </div>
          )}

          <div className="fixed inset-x-0 bottom-16 z-30 mx-auto w-full max-w-xl px-4 sm:bottom-4">
            <Button type="button" onClick={submit} disabled={!isValid || isPending} className="min-h-14 w-full gap-2 bg-orange-500 text-base font-extrabold text-white shadow-xl hover:bg-orange-600">
              {isPending ? <Loader2 className="h-5 w-5 animate-spin" /> : <Send className="h-5 w-5" />}
              {isPending ? t.employee.newClaimForm.submitting : (isAr ? 'تأكيد وإرسال' : 'Confirm and send')}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
