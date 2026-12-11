import { eq } from 'drizzle-orm';
import { isValidWhatsAppRecipient } from './phone.ts';
import { db, ensureInitialized, integrationSettings, notificationLogs, recordAuditLog } from './db.ts';

export interface WhatsAppEnvStatus {
  accessTokenConfigured: boolean;
  phoneNumberIdConfigured: boolean;
  ready: boolean;
}

export function getWhatsAppEnvStatus(): WhatsAppEnvStatus {
  const tokenOk = Boolean(process.env['WHATSAPP_ACCESS_TOKEN'] && process.env['WHATSAPP_ACCESS_TOKEN'].trim().length > 0);
  const phoneIdOk = Boolean(
    process.env['WHATSAPP_PHONE_NUMBER_ID'] && process.env['WHATSAPP_PHONE_NUMBER_ID'].trim().length > 0,
  );
  return {
    accessTokenConfigured: tokenOk,
    phoneNumberIdConfigured: phoneIdOk,
    ready: tokenOk && phoneIdOk,
  };
}

export function normalizeWhatsAppNumber(phone: string): string {
  return String(phone || '').replace(/[^\d]/g, '');
}

export interface WhatsAppSendParams {
  jobId?: number | null;
  eventType: 'new_match' | 'awaiting_approval' | 'prep_completed' | 'submitted_confirmed' | 'status_update' | 'test';
  templateName: string;
  bodyParams: string[];
  messagePreview: string;
}

export interface WhatsAppSendResult {
  status: 'sent' | 'skipped_unconfigured' | 'pending_opt_in' | 'failed';
  providerMessageId: string;
  errorDetail: string;
}

export async function sendWhatsAppNotification(params: WhatsAppSendParams): Promise<WhatsAppSendResult> {
  await ensureInitialized();
  const settingsRows = await db
    .select()
    .from(integrationSettings)
    .where(eq(integrationSettings.id, 1))
    .limit(1);
  const settings = settingsRows[0];
  const optIn = settings ? Number(settings.whatsappOptIn) === 1 : false;
  const recipient = normalizeWhatsAppNumber(settings?.whatsappRecipientPhone || '');
  const lang = settings?.whatsappTemplateLang || 'en';
  const envStatus = getWhatsAppEnvStatus();
  const createdAt = new Date().toISOString();

  const logNotif = async (status: string, providerMessageId: string, errorDetail: string) => {
    try {
      await db.insert(notificationLogs).values({
        jobId: params.jobId ?? null,
        eventType: params.eventType,
        recipientPhone: recipient,
        templateName: params.templateName,
        messagePreview: params.messagePreview,
        status,
        providerMessageId,
        errorDetail,
        createdAt,
      });
    } catch (error) {
      console.error('Failed to record WhatsApp notification log:', error);
    }
  };

  if (!optIn) {
    const msg = 'Consent-based WhatsApp notifications are disabled in Settings.';
    await logNotif('pending_opt_in', '', msg);
    return { status: 'pending_opt_in', providerMessageId: '', errorDetail: msg };
  }

  if (!envStatus.ready) {
    const missing = [
      !envStatus.accessTokenConfigured ? 'WHATSAPP_ACCESS_TOKEN' : '',
      !envStatus.phoneNumberIdConfigured ? 'WHATSAPP_PHONE_NUMBER_ID' : '',
    ]
      .filter(Boolean)
      .join(', ');
    const msg = `Missing server environment credentials: ${missing}.`;
    await logNotif('skipped_unconfigured', '', msg);
    return { status: 'skipped_unconfigured', providerMessageId: '', errorDetail: msg };
  }

  if (!isValidWhatsAppRecipient(settings?.whatsappRecipientPhone || '')) {
    const msg = 'Recipient WhatsApp phone number (E.164 digits with country code) is missing or invalid.';
    await logNotif('failed', '', msg);
    return { status: 'failed', providerMessageId: '', errorDetail: msg };
  }

  const accessToken = process.env['WHATSAPP_ACCESS_TOKEN']!.trim();
  const phoneNumberId = process.env['WHATSAPP_PHONE_NUMBER_ID']!.trim();
  const templateName = params.templateName.trim();

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: recipient,
    type: 'template',
    template: {
      name: templateName,
      language: { code: lang },
      components:
        params.bodyParams.length > 0
          ? [
              {
                type: 'body',
                parameters: params.bodyParams.map((text) => ({
                  type: 'text',
                  text: String(text).slice(0, 512),
                })),
              },
            ]
          : undefined,
    },
  };

  let lastErrText = 'WhatsApp API call failed';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      });

      const data = (await resp.json()) as {
        messages?: Array<{ id?: string }>;
        error?: { message?: string; code?: number };
      };

      if (resp.ok) {
        const messageId = data?.messages?.[0]?.id || '';
        await logNotif('sent', messageId, '');
        await recordAuditLog({
          eventType: 'whatsapp_notification',
          jobId: params.jobId ?? null,
          actor: 'system',
          summary: `Sent WhatsApp notification (${params.eventType}) via template ${templateName}.`,
          details: { providerMessageId: messageId },
        });
        return { status: 'sent', providerMessageId: messageId, errorDetail: '' };
      }

      lastErrText = data?.error?.message || `WhatsApp Cloud API returned HTTP ${resp.status}`;
      const isTransient = resp.status === 429 || resp.status >= 500;
      if (!isTransient || attempt === 3) {
        break;
      }
    } catch (err) {
      lastErrText = err instanceof Error ? err.message : 'Network error calling WhatsApp Cloud API';
      if (attempt === 3) break;
    }
    await new Promise((r) => setTimeout(r, 700 * attempt));
  }

  await logNotif('failed', '', lastErrText);
  await recordAuditLog({
    eventType: 'whatsapp_notification',
    jobId: params.jobId ?? null,
    actor: 'system',
    summary: `WhatsApp notification failed (${params.eventType}): ${lastErrText}`,
  });
  return { status: 'failed', providerMessageId: '', errorDetail: lastErrText };
}
