import { db } from './db.ts';

export interface WhatsAppEnvStatus {
  accessTokenConfigured: boolean;
  phoneNumberIdConfigured: boolean;
  ready: boolean;
}

export function getWhatsAppEnvStatus(): WhatsAppEnvStatus {
  const tokenOk = Boolean(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_ACCESS_TOKEN.trim().length > 0);
  const phoneIdOk = Boolean(process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.WHATSAPP_PHONE_NUMBER_ID.trim().length > 0);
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
  const settings = db.prepare('SELECT * FROM integration_settings WHERE id = 1').get() as Record<string, unknown>;
  const optIn = Number(settings.whatsapp_opt_in) === 1;
  const recipient = normalizeWhatsAppNumber(String(settings.whatsapp_recipient_phone || ''));
  const lang = String(settings.whatsapp_template_lang || 'en') || 'en';
  const envStatus = getWhatsAppEnvStatus();
  const createdAt = new Date().toISOString();

  if (!optIn) {
    const msg = 'Consent-based WhatsApp notifications are disabled in Settings.';
    db.prepare(`
      INSERT INTO notification_logs (job_id, event_type, recipient_phone, template_name, message_preview, status, provider_message_id, error_detail, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(params.jobId ?? null, params.eventType, recipient, params.templateName, params.messagePreview, 'pending_opt_in', '', msg, createdAt);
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
    db.prepare(`
      INSERT INTO notification_logs (job_id, event_type, recipient_phone, template_name, message_preview, status, provider_message_id, error_detail, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(params.jobId ?? null, params.eventType, recipient, params.templateName, params.messagePreview, 'skipped_unconfigured', '', msg, createdAt);
    return { status: 'skipped_unconfigured', providerMessageId: '', errorDetail: msg };
  }

  if (!recipient || recipient.length < 10) {
    const msg = 'Recipient WhatsApp phone number (E.164 digits with country code) is missing or invalid.';
    db.prepare(`
      INSERT INTO notification_logs (job_id, event_type, recipient_phone, template_name, message_preview, status, provider_message_id, error_detail, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(params.jobId ?? null, params.eventType, recipient, params.templateName, params.messagePreview, 'failed', '', msg, createdAt);
    return { status: 'failed', providerMessageId: '', errorDetail: msg };
  }

  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN!.trim();
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID!.trim();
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

  try {
    const resp = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const data = (await resp.json()) as {
      messages?: Array<{ id?: string }>;
      error?: { message?: string; code?: number };
    };

    if (!resp.ok) {
      const errText = data?.error?.message || `WhatsApp Cloud API returned HTTP ${resp.status}`;
      db.prepare(`
        INSERT INTO notification_logs (job_id, event_type, recipient_phone, template_name, message_preview, status, provider_message_id, error_detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(params.jobId ?? null, params.eventType, recipient, templateName, params.messagePreview, 'failed', '', errText, createdAt);
      return { status: 'failed', providerMessageId: '', errorDetail: errText };
    }

    const messageId = data?.messages?.[0]?.id || '';
    db.prepare(`
      INSERT INTO notification_logs (job_id, event_type, recipient_phone, template_name, message_preview, status, provider_message_id, error_detail, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(params.jobId ?? null, params.eventType, recipient, templateName, params.messagePreview, 'sent', messageId, '', createdAt);
    return { status: 'sent', providerMessageId: messageId, errorDetail: '' };
  } catch (err) {
    const errText = err instanceof Error ? err.message : 'Network error calling WhatsApp Cloud API';
    db.prepare(`
      INSERT INTO notification_logs (job_id, event_type, recipient_phone, template_name, message_preview, status, provider_message_id, error_detail, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(params.jobId ?? null, params.eventType, recipient, templateName, params.messagePreview, 'failed', '', errText, createdAt);
    return { status: 'failed', providerMessageId: '', errorDetail: errText };
  }
}
