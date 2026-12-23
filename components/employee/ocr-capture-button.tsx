'use client';

import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { Camera, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useLanguage } from '@/lib/i18n/language-context';
import { Capacitor } from '@capacitor/core';
import { Camera as NativeCamera } from '@capacitor/camera';
import type { OcrData } from '@/lib/employee/claim-flow';

interface Props {
  onExtracted: (result: OcrData, previewUrl: string, durationMs: number) => void;
  onManual?: () => void;
  onStarted?: () => void;
}

function compressImage(file: File): Promise<{ base64: string; mimeType: string; previewUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const maxDim = 1280;
        let width = img.width; let height = img.height;
        if (width > height && width > maxDim) { height = Math.round((height * maxDim) / width); width = maxDim; }
        else if (height > maxDim) { width = Math.round((width * maxDim) / height); height = maxDim; }
        canvas.width = width; canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) { reject(new Error('canvas')); return; }
        ctx.drawImage(img, 0, 0, width, height);
        const previewUrl = canvas.toDataURL('image/jpeg', 0.72);
        resolve({ base64: previewUrl.split(',')[1] ?? '', mimeType: 'image/jpeg', previewUrl });
      };
      img.onerror = () => reject(new Error('image'));
      img.src = e.target?.result as string;
    };
    reader.onerror = () => reject(new Error('read'));
    reader.readAsDataURL(file);
  });
}

export function OcrCaptureButton({ onExtracted, onManual, onStarted }: Props) {
  const { dir } = useLanguage(); const isAr = dir === 'rtl';
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [processing, setProcessing] = useState(false);
  const [slow, setSlow] = useState(false);

  async function processFile(file: File) {
    if (file.size > 8 * 1024 * 1024) { toast.error(isAr ? 'حجم الصورة كبير جدًا (الحد 8 ميجابايت)' : 'Image is too large (8 MB max)'); return; }
    const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    const ok = (head[0] === 0x89 && head[1] === 0x50) || (head[0] === 0xff && head[1] === 0xd8) || (head[0] === 0x52 && head[8] === 0x57);
    if (!ok) { toast.error(isAr ? 'نوع الصورة غير مدعوم — استخدم PNG أو JPEG أو WebP' : 'Unsupported image type'); return; }
    onStarted?.(); setProcessing(true); setSlow(false);
    const started = performance.now();
    const slowTimer = window.setTimeout(() => setSlow(true), 6000);
    const controller = new AbortController(); abortRef.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 12000);
    try {
      const { base64, mimeType, previewUrl } = await compressImage(file);
      const response = await fetch('/api/ocr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ imageBase64: base64, mimeType }), signal: controller.signal });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.data) throw new Error(result?.error || 'ocr');
      onExtracted(result.data as OcrData, previewUrl, Math.round(performance.now() - started));
    } catch {
      toast.error(isAr ? 'تعذر قراءة الفاتورة بسرعة — أكمل يدويًا ومسودتك محفوظة.' : 'OCR was unavailable — continue manually; your draft is saved.');
      onManual?.();
    } finally {
      window.clearTimeout(slowTimer); window.clearTimeout(timeout);
      setProcessing(false); setSlow(false); abortRef.current = null;
      if (inputRef.current) inputRef.current.value = '';
    }
  }

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (file) await processFile(file);
  }

  async function nativePhoto(source: 'camera' | 'gallery') {
    try {
      const permission = await NativeCamera.requestPermissions({
        permissions: source === 'camera' ? ['camera'] : ['photos'],
      });
      const state = source === 'camera' ? permission.camera : permission.photos;
      if (state !== 'granted' && state !== 'limited') {
        toast.error(isAr ? 'إذن الكاميرا أو الصور مرفوض — أكمل يدويًا أو فعّل الإذن من إعدادات Android.' : 'Camera/photos permission denied — continue manually or enable it in Android settings.');
        onManual?.();
        return;
      }
      const result = source === 'camera'
        ? await NativeCamera.takePhoto({ quality: 72, targetWidth: 1280, targetHeight: 1280, correctOrientation: true, saveToGallery: false })
        : (await NativeCamera.chooseFromGallery({ quality: 72, targetWidth: 1280, targetHeight: 1280, correctOrientation: true })).results[0];
      const webPath = result?.webPath;
      if (!webPath) throw new Error('no-photo');
      const blob = await (await fetch(webPath)).blob();
      await processFile(new File([blob], 'invoice.jpg', { type: blob.type || 'image/jpeg' }));
    } catch {
      // Cancel is not an error worth a toast; manual entry stays available.
      onManual?.();
    }
  }

  const native = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';

  return (
    <div className="space-y-2">
      <input ref={inputRef} type="file" accept="image/png,image/jpeg,image/webp" aria-label={isAr ? 'تصوير الفاتورة' : 'Photograph invoice'} capture="environment" className="hidden" onChange={handleFileChange} />
      <Button type="button" disabled={processing} onClick={() => (native ? void nativePhoto('camera') : inputRef.current?.click())} className="min-h-14 w-full gap-2 bg-orange-500 text-base font-extrabold text-white hover:bg-orange-600">
        {processing ? <Loader2 className="h-5 w-5 animate-spin" /> : <Camera className="h-5 w-5" />}
        {processing ? (isAr ? 'بنقرأ الفاتورة…' : 'Reading invoice…') : (isAr ? 'صوّر الفاتورة' : 'Photograph invoice')}
      </Button>
      <button
        type="button"
        disabled={processing}
        onClick={() => (native ? void nativePhoto('gallery') : inputRef.current?.click())}
        className="min-h-11 w-full text-sm font-bold text-orange-600 underline disabled:opacity-60"
      >
        {isAr ? 'أو اختر صورة فاتورة من المعرض' : 'Or choose an invoice photo from gallery'}
      </button>
      {processing && slow && (
        <button type="button" className="w-full text-sm font-bold text-orange-600 underline" onClick={() => abortRef.current?.abort()}>
          {isAr ? 'القراءة بطيئة — أكمل يدويًا' : 'Reading is slow — continue manually'}
        </button>
      )}
    </div>
  );
}
