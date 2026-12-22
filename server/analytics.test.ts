import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Request } from 'express';
import { classifyReferrer, extractVerifiedGeoFromHeaders, parseUserAgent } from './analytics.ts';

function fakeReq(headers: Record<string, string>): Request {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return { headers: lower } as unknown as Request;
}

describe('analytics helpers', () => {
  it('classifies major traffic sources and strips sensitive referrer query params', () => {
    assert.equal(classifyReferrer('', 'prarts-design-07.ai.studio').source, 'Direct');
    assert.equal(
      classifyReferrer('https://prarts-design-07.ai.studio/work', 'prarts-design-07.ai.studio').source,
      'Direct',
    );
    assert.equal(classifyReferrer('https://www.google.co.in/search?q=pratik', 'prarts.example').source, 'Google');

    const li = classifyReferrer(
      'https://www.linkedin.com/in/pratik/?token=secret123&trk=public#bio',
      'prarts.example',
    );
    assert.equal(li.source, 'LinkedIn');
    assert.equal(li.url.includes('secret123'), false);
    assert.equal(li.url.includes('#bio'), false);

    assert.equal(classifyReferrer('https://www.behance.net/pratik08', 'prarts.example').source, 'Behance');
    assert.equal(classifyReferrer('https://l.instagram.com/?u=https://prarts.example', 'prarts.example').source, 'Instagram');
    assert.equal(classifyReferrer('https://designblog.example.org/post', 'prarts.example').source, 'Other Referrals');
    assert.equal(classifyReferrer('javascript:alert(1)', 'prarts.example').source, 'Direct');
  });

  it('extracts only verified geo headers and never fabricates missing locations', () => {
    const empty = extractVerifiedGeoFromHeaders(fakeReq({}));
    assert.equal(empty.countryCode, '');
    assert.equal(empty.geoSource, 'unavailable');

    const unknown = extractVerifiedGeoFromHeaders(fakeReq({ 'cf-ipcountry': 'XX' }));
    assert.equal(unknown.countryCode, '');
    assert.equal(unknown.geoSource, 'unavailable');

    const verified = extractVerifiedGeoFromHeaders(
      fakeReq({
        'x-appengine-country': 'IN',
        'x-appengine-region': 'mh',
        'x-appengine-city': 'pune',
      }),
    );
    assert.equal(verified.countryCode, 'IN');
    assert.equal(verified.countryName, 'India');
    assert.equal(verified.regionName, 'mh');
    assert.equal(verified.cityName, 'pune');
    assert.equal(verified.geoSource, 'header:x-appengine-country');
  });

  it('identifies device type, browser, and filters bots cleanly', () => {
    const desk = parseUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36');
    assert.equal(desk.deviceType, 'Desktop');
    assert.equal(desk.browserName, 'Chrome');
    assert.equal(desk.isBot, false);

    const mob = parseUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile Safari/604.1');
    assert.equal(mob.deviceType, 'Mobile');
    assert.equal(mob.browserName, 'Safari');
    assert.equal(mob.isBot, false);

    const bot = parseUserAgent('Googlebot/2.1 (+http://www.google.com/bot.html)');
    assert.equal(bot.isBot, true);
  });
});
