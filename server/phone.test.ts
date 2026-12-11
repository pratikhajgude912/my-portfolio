import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isValidWhatsAppRecipient } from './phone.ts';

describe('isValidWhatsAppRecipient', () => {
  it('accepts an Indian number with country code', () => {
    assert.equal(isValidWhatsAppRecipient('+919876543210'), true);
  });

  it('accepts spaces, brackets and hyphens', () => {
    assert.equal(isValidWhatsAppRecipient('+91 98765-43210'), true);
    assert.equal(isValidWhatsAppRecipient('+91 (98765) 43210'), true);
  });

  it('accepts a number without the plus sign', () => {
    assert.equal(isValidWhatsAppRecipient('919876543210'), true);
  });

  it('rejects a 10-digit Indian mobile number without its country code', () => {
    assert.equal(isValidWhatsAppRecipient('9876543210'), false);
  });

  it('rejects numbers that are too short', () => {
    assert.equal(isValidWhatsAppRecipient('98765'), false);
  });

  it('rejects numbers longer than 15 digits', () => {
    assert.equal(isValidWhatsAppRecipient('+1234567890123456'), false);
  });

  it('rejects numbers beginning with zero', () => {
    assert.equal(isValidWhatsAppRecipient('+910123456789'), false);
  });

  it('rejects letters and misplaced plus signs', () => {
    assert.equal(isValidWhatsAppRecipient('+91abc9876543210'), false);
    assert.equal(isValidWhatsAppRecipient('91+9876543210'), false);
  });

  it('rejects empty values', () => {
    assert.equal(isValidWhatsAppRecipient(''), false);
    assert.equal(isValidWhatsAppRecipient('   '), false);
  });
});
