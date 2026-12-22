/* PRARTS Privacy-Conscious Portfolio Analytics (no cookies, no PII, honors Do Not Track) */
(function () {
  try {
    if (window.doNotTrack === '1' || navigator.doNotTrack === '1') return;
    if (/^\/job-assistant/.test(window.location.pathname || '')) return;

    var ENDPOINT = '/api/analytics/collect';
    var SESSION_TTL_MS = 30 * 60 * 1000;
    var SEEN_KEY = 'prarts_seen_v1';

    function randId(prefix) {
      var chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
      var out = prefix;
      if (window.crypto && window.crypto.getRandomValues) {
        var bytes = new Uint8Array(18);
        window.crypto.getRandomValues(bytes);
        for (var i = 0; i < bytes.length; i++) out += chars[bytes[i] % chars.length];
        return out;
      }
      for (var j = 0; j < 18; j++) out += chars[Math.floor(Math.random() * chars.length)];
      return out;
    }

    function lsGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
    function lsSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) {} }
    function ssGet(k) { try { return window.sessionStorage.getItem(k); } catch (e) { return null; } }
    function ssSet(k, v) { try { window.sessionStorage.setItem(k, v); } catch (e) {} }

    var existingVid = lsGet('prarts_vid');
    var isReturning = Boolean(existingVid);
    var visitorId = existingVid || randId('v_');
    if (!existingVid) lsSet('prarts_vid', visitorId);

    var now = Date.now();
    var lastTs = Number(ssGet('prarts_sid_ts') || 0);
    var sessionId = ssGet('prarts_sid');
    if (!sessionId || !lastTs || now - lastTs > SESSION_TTL_MS) {
      sessionId = randId('s_');
      ssSet('prarts_sid', sessionId);
      ssSet(SEEN_KEY, '{}');
      ssSet('prarts_start_ts', String(now));
    }
    ssSet('prarts_sid_ts', String(now));

    var sessionStart = Number(ssGet('prarts_start_ts') || now);
    var seen = {};
    try { seen = JSON.parse(ssGet(SEEN_KEY) || '{}') || {}; } catch (e) { seen = {}; }

    function markSeen(key) {
      if (seen[key]) return false;
      seen[key] = 1;
      ssSet(SEEN_KEY, JSON.stringify(seen));
      return true;
    }

    function getDurationSec() {
      return Math.max(0, Math.min(14400, Math.round((Date.now() - sessionStart) / 1000)));
    }

    function send(payload, useBeacon) {
      payload.visitorId = visitorId;
      payload.sessionId = sessionId;
      payload.isReturning = isReturning;
      payload.durationSeconds = getDurationSec();
      payload.referrer = document.referrer || '';
      ssSet('prarts_sid_ts', String(Date.now()));

      var body = JSON.stringify(payload);
      if (useBeacon && navigator.sendBeacon) {
        try {
          var blob = new Blob([body], { type: 'application/json' });
          if (navigator.sendBeacon(ENDPOINT, blob)) return;
        } catch (e) {}
      }
      if (window.fetch) {
        try {
          window.fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: body,
            keepalive: true,
            credentials: 'omit',
          }).catch(function () {});
        } catch (e) {}
      }
    }

    function trackOnce(eventType, pageKey, pageLabel, target, meta) {
      var key = sessionId + ':' + eventType + ':' + pageKey + (target ? ':' + target : '');
      if (!markSeen(key)) return;
      send({
        eventKey: key,
        eventType: eventType,
        pageKey: pageKey,
        pageLabel: pageLabel || '',
        target: target || '',
        meta: meta || {},
      }, false);
    }

    function trackClick(target, pageKey, pageLabel, meta) {
      var bucket = Math.floor(Date.now() / 1500);
      var key = sessionId + ':cta_click:' + pageKey + ':' + target + ':' + bucket;
      if (!markSeen(key)) return;
      send({
        eventKey: key,
        eventType: 'cta_click',
        pageKey: pageKey,
        pageLabel: pageLabel || '',
        target: target,
        meta: meta || {},
      }, true);
    }

    // 1. Initial Home load
    trackOnce('page_view', 'home', 'Home');

    // 2. Section visibility tracking (Home, About, Services, Recent, Experience, Contact)
    var SECTION_MAP = {
      home: 'Home',
      about: 'About',
      services: 'Services',
      recent: 'Recent Work',
      experience: 'Experience',
      contact: 'Contact',
    };

    if ('IntersectionObserver' in window) {
      var io = new IntersectionObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) {
          if (entries[i].isIntersecting) {
            var id = entries[i].target.id;
            if (SECTION_MAP[id]) {
              trackOnce('page_view', id, SECTION_MAP[id]);
            }
          }
        }
      }, { threshold: 0.35 });

      Object.keys(SECTION_MAP).forEach(function (id) {
        var el = document.getElementById(id);
        if (el) io.observe(el);
      });
    }

    // 3. Work gallery, case studies, resume modal, and hire-me overlay tracking
    var OVERLAYS = {
      workpage: { type: 'page_view', key: 'work', label: 'Work Gallery' },
      deckproj: { type: 'project_view', key: 'case-study:deck', label: 'ICR Strategic Communications' },
      ngoproj: { type: 'project_view', key: 'case-study:ngo', label: 'Animal NGO Structure' },
      olympproj: { type: 'project_view', key: 'case-study:olymp', label: 'Olympic Athletes Social Media' },
      trendproj: { type: 'project_view', key: 'case-study:trend', label: 'Trendcast Platform UI/UX' },
      trioproj: { type: 'project_view', key: 'case-study:trio', label: 'TrioXeon Logistics UI/UX' },
      tarribajproj: { type: 'project_view', key: 'case-study:tarribaj', label: 'Tarri Baj Branding' },
      aakarproj: { type: 'project_view', key: 'case-study:aakar', label: 'Aakar Logo & Brand Identity' },
      freshproj: { type: 'project_view', key: 'case-study:fresh', label: 'Fresh Farm UI/UX' },
      persistentproj: { type: 'project_view', key: 'case-study:persistent', label: 'Persistent Systems – Annual Report 2026' },
      resume: { type: 'resume_open', key: 'resume', label: 'Resume Modal' },
      hire: { type: 'page_view', key: 'hire', label: 'Hire Me Form' },
    };

    if ('MutationObserver' in window) {
      Object.keys(OVERLAYS).forEach(function (elId) {
        var el = document.getElementById(elId);
        if (!el) return;
        var cfg = OVERLAYS[elId];
        var wasOpen = el.classList.contains('open');
        var mo = new MutationObserver(function () {
          var isOpen = el.classList.contains('open');
          if (isOpen && !wasOpen) {
            trackOnce(cfg.type, cfg.key, cfg.label, '', { project: elId });
          }
          wasOpen = isOpen;
        });
        mo.observe(el, { attributes: true, attributeFilter: ['class'] });
      });
    }

    // 4. Delegated click tracking for Email, WhatsApp, Phone, Social Media, Resume PDF, & Contact Buttons
    document.addEventListener('click', function (e) {
      var node = e.target;
      if (!node || !node.closest) return;

      var anchor = node.closest('a[href], button');
      if (!anchor) return;

      var href = (anchor.getAttribute('href') || '').trim();
      var placement = anchor.closest('#contact') ? 'contact'
        : anchor.closest('#resume') ? 'resume'
        : anchor.closest('#hire') ? 'hire'
        : anchor.closest('#workpage') ? 'work'
        : anchor.closest('.page.open') ? (anchor.closest('.page.open').id || 'project')
        : anchor.closest('header, .rail') ? 'header'
        : 'page';

      if (anchor.id === 'rs-dl') {
        send({
          eventKey: sessionId + ':resume_download:resume:' + Math.floor(Date.now() / 2000),
          eventType: 'resume_download',
          pageKey: 'resume',
          pageLabel: 'Resume Modal',
          target: 'resume-pdf',
          meta: { placement: placement },
        }, true);
        return;
      }

      if (anchor.id === 'hf-wa' || anchor.id === 'hf-web') {
        trackClick('whatsapp-hire-hello', 'hire', 'Hire Me Form', { placement: 'hire' });
        return;
      }

      if (anchor.id === 'hf-go') {
        send({
          eventKey: sessionId + ':form_submit:hire:' + Math.floor(Date.now() / 3000),
          eventType: 'form_submit',
          pageKey: 'hire',
          pageLabel: 'Hire Me Form',
          target: 'hire-form-submit',
          meta: { placement: 'hire' },
        }, true);
        return;
      }

      if (anchor.hasAttribute('data-hire') || anchor.classList.contains('hire') || anchor.classList.contains('hv')) {
        trackClick('contact-button-hire', 'contact', 'Contact', { placement: placement });
        return;
      }

      if (href.indexOf('mailto:') === 0) {
        trackClick('email', placement === 'contact' ? 'contact' : 'home', 'Contact Email', { placement: placement });
        return;
      }

      if (href.indexOf('tel:') === 0) {
        trackClick('phone', placement === 'contact' ? 'contact' : 'home', 'Contact Phone', { placement: placement });
        return;
      }

      if (/^https?:\/\/(wa\.me|api\.whatsapp\.com)\//i.test(href)) {
        trackClick('whatsapp', placement === 'contact' ? 'contact' : 'home', 'WhatsApp CTA', { placement: placement });
        return;
      }

      if (/^https?:\/\/(www\.)?linkedin\.com\//i.test(href)) {
        trackClick('linkedin', placement, 'LinkedIn Link', { placement: placement });
        return;
      }

      if (/^https?:\/\/(www\.)?instagram\.com\//i.test(href)) {
        trackClick('instagram', placement, 'Instagram Link', { placement: placement });
        return;
      }

      if (/^https?:\/\/(www\.)?behance\.net\//i.test(href)) {
        var galleryMatch = href.match(/behance\.net\/gallery\/\d+\/([^/?#]+)/i);
        if (galleryMatch) {
          var slug = galleryMatch[1].toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 48);
          trackOnce('project_view', 'behance:' + slug, slug.replace(/-/g, ' '), 'case-study-behance', { placement: placement });
        }
        trackClick('behance', placement, 'Behance Link', { placement: placement });
      }
    }, true);

    // 5. Heartbeats for accurate active visitors & session duration
    var hbTimer = window.setInterval(function () {
      if (document.visibilityState === 'visible') {
        send({ eventType: 'heartbeat', pageKey: 'home' }, false);
      }
    }, 45000);

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        send({ eventType: 'heartbeat', pageKey: 'home' }, true);
      }
    });

    window.addEventListener('pagehide', function () {
      window.clearInterval(hbTimer);
      send({ eventType: 'heartbeat', pageKey: 'home' }, true);
    });
  } catch (err) {
    // Analytics must never break the public portfolio experience
  }
})();
