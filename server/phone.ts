export function isValidWhatsAppRecipient(phone: string): boolean {
  const value = String(phone || '').trim();

  if (!value || !/^\+?[\d\s().-]+$/.test(value)) {
    return false;
  }

  const digits = value.replace(/\D/g, '');

  if (digits.length === 10 || !/^[1-9]\d{9,14}$/.test(digits)) {
    return false;
  }

  // Indian mobile numbers: country code 91 followed by 10 digits starting 6–9.
  if (digits.startsWith('91')) {
    return digits.length === 12 && /^[6-9]/.test(digits.slice(2));
  }

  return true;
}
