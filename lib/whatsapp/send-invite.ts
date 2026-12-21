// File: lib/whatsapp/send-invite.ts
import 'server-only';
import { decryptSecret } from '@/lib/security/crypto';
import { cleanGoogleUrl, cleanPhone } from '@/lib/security/validation';

interface SendWhatsAppParams {
  clientPhone: string;
  clientName: string;
  companyName: string;
  // Kept for caller compatibility but intentionally NOT used in the message:
  // the invite must be neutral — it must not ask the customer to mention an
  // employee or a code, and must not steer the review (audit item 9).
  employeeName?: string;
  locationZone?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  googleReviewUrl?: string | null;
  verificationCode?: string | null;
  companyPhoneId?: string | null;
  /** May be stored encrypted (enc:v1); decrypted here, never logged. */
  companyAccessToken?: string | null;
}

const clip = (v: string | null | undefined, max: number) => (v ?? '').trim().slice(0, max);

export async function sendAutomatedCompanyWhatsApp(
  params: SendWhatsAppParams,
): Promise<{ sent: boolean; error?: string }> {
  const phoneId = clip(params.companyPhoneId, 32) || process.env.WHATSAPP_PHONE_NUMBER_ID || '';
  let accessToken: string | null = null;
  try {
    accessToken = decryptSecret(params.companyAccessToken) || process.env.WHATSAPP_ACCESS_TOKEN || null;
  } catch {
    return { sent: false, error: 'TOKEN_DECRYPT_FAILED' };
  }
  if (!/^\d{5,32}$/.test(phoneId) || !accessToken) {
    return { sent: false, error: 'MISSING_API_CREDENTIALS' };
  }

  const phone = cleanPhone(params.clientPhone);
  if (!phone) return { sent: false, error: 'INVALID_PHONE' };

  // Only a validated Google review URL is sent — never a maps link carrying
  // precise employee GPS coordinates.
  const reviewUrl = cleanGoogleUrl(params.googleReviewUrl);
  if (!reviewUrl) return { sent: false, error: 'INVALID_REVIEW_URL' };

  const clientName = clip(params.clientName, 80) || 'عميلنا العزيز';
  const companyName = clip(params.companyName, 120) || 'ReviewFox';

  // Neutral invite: thanks the customer and optionally invites an honest
  // review. No employee name, no code, no requested wording or rating.
  const messageBody =
    `أهلاً بك ${clientName}، شكرًا لزيارتك ${companyName}.\n\n` +
    `لو حابب تشارك تجربتك بصراحة، تقدر تكتب تقييمك على جوجل من الرابط ده:\n${reviewUrl}\n\n` +
    `رأيك — أيًا كان — بيساعدنا نطوّر خدمتنا.`;

  // Optional approved template (required outside Meta's 24h window). The
  // template is expected to take {{1}}=client name, {{2}}=company,
  // {{3}}=review URL as body parameters; document/adjust at approval time.
  const templateName = process.env.WHATSAPP_TEMPLATE_NAME?.trim();
  const templateLang = process.env.WHATSAPP_TEMPLATE_LANG?.trim() || 'ar';
  const useTemplate =
    !!templateName && /^[a-z0-9_]{1,64}$/.test(templateName) && /^[a-z]{2}(_[A-Z]{2})?$/.test(templateLang);

  const payload = useTemplate
    ? {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: phone,
        type: 'template',
        template: {
          name: templateName,
          language: { code: templateLang },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: clientName },
                { type: 'text', text: companyName },
                { type: 'text', text: reviewUrl },
              ],
            },
          ],
        },
      }
    : {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: phone,
        type: 'text',
        text: { preview_url: true, body: messageBody },
      };

  try {
    const response = await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      // Status only — error bodies may echo the recipient number.
      console.error('[ReviewFox WhatsApp] API error status:', response.status);
      return { sent: false, error: 'API_ERROR' };
    }
    return { sent: true };
  } catch (err) {
    console.error('[ReviewFox WhatsApp] request failed:', err instanceof Error ? err.name : 'unknown');
    return { sent: false, error: 'NETWORK_ERROR' };
  }
}
