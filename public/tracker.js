/* Tracker — script de captura de UTMs, click IDs, consentimento LGPD e eventos (original, MIT).
   Uso:
   <script src="https://SEU-DOMINIO/tracker.js" data-public-key="pk_..." async defer></script>
   Atributos opcionais:
     data-api-base="https://SEU-DOMINIO"          (padrão: origem do script)
     data-checkout-origins="https://pay.exemplo"  (origens externas autorizadas a receber UTMs)
     data-prevent-xcod-sck                        (não preencher xcod/sck nos links)
     data-prevent-subids                          (não preencher subid nos links)
     data-consent-required                        (aguarda window.Tracker.grantConsent() antes de persistir/enviar)
   API JS:
     window.Tracker.getTrackingParameters()
     window.Tracker.getConversionContext()
     window.Tracker.track("InitiateCheckout", { value_cents: 9700, currency: "BRL" })
     window.Tracker.identify({ email: "...", phone: "...", consent: true })
     window.Tracker.grantConsent() / window.Tracker.revokeConsent()
*/
(function () {
  "use strict";
  var script = document.currentScript;
  var publicKey = script && script.getAttribute("data-public-key");
  var apiBase = (script && script.getAttribute("data-api-base")) ||
    (script && script.src ? new URL(script.src).origin : location.origin);
  var preventXcodSck = !!(script && script.hasAttribute("data-prevent-xcod-sck"));
  var preventSubids = !!(script && script.hasAttribute("data-prevent-subids"));
  var consentRequired = !!(script && script.hasAttribute("data-consent-required"));

  var KEYS = [
    "utm_source", "utm_campaign", "utm_medium", "utm_content", "utm_term",
    "src", "sck", "xcod", "fbclid", "gclid", "ttclid", "gbraid", "wbraid", "kwai_click_id", "msclkid"
  ];
  var STORE_KEY = "tracker_attribution_v2:" + publicKey;
  var FIRST_KEY = "tracker_first_touch_v2:" + publicKey;
  var VISITOR_KEY = "tracker_visitor_id:" + publicKey;
  var CONSENT_KEY = "tracker_consent:" + publicKey;
  var allowedOrigins = ((script && script.getAttribute("data-checkout-origins")) || "")
    .split(",").map(function (s) { return s.trim(); }).filter(Boolean);

  var consentRevoked = false;
  function hasConsent() {
    if (consentRevoked) return false;
    if (!consentRequired) return true;
    try { return localStorage.getItem(CONSENT_KEY) === "granted"; } catch (e) { return false; }
  }

  function readCookie(name) {
    try {
      if (!document || typeof document.cookie !== "string" || !document.cookie) return null;
      var parts = document.cookie.split(";");
      for (var i = 0; i < parts.length; i++) {
        var p = parts[i].trim();
        if (p.indexOf(name + "=") === 0) return decodeURIComponent(p.slice(name.length + 1));
      }
    } catch (e) {}
    return null;
  }

  function makeId() {
    return (typeof crypto !== "undefined" && crypto.randomUUID)
      ? crypto.randomUUID()
      : (String(Date.now()) + Math.random().toString(16).slice(2));
  }

  function visitorId() {
    var inbound = null;
    try { inbound = new URLSearchParams(location.search).get("visitor_id"); } catch (e) {}
    if (!hasConsent()) return inbound || ("ephemeral-" + makeId());
    try {
      var id = localStorage.getItem(VISITOR_KEY) || inbound;
      if (!id) id = makeId();
      localStorage.setItem(VISITOR_KEY, id);
      return id;
    } catch (e) { return inbound || ("anon-" + Math.random().toString(16).slice(2)); }
  }

  function readStored(key) {
    if (!hasConsent()) return null;
    try {
      var stored = JSON.parse(localStorage.getItem(key) || "null");
      return stored && Date.now() - Date.parse(stored.captured_at) < 30 * 86400000 ? stored : null;
    } catch (e) { return null; }
  }

  function captureFromUrl() {
    var params = new URLSearchParams(location.search);
    var found = {};
    var any = false;
    KEYS.forEach(function (k) {
      var v = params.get(k);
      if (v) { found[k] = v; any = true; }
    });
    var fbp = readCookie("_fbp") || params.get("fbp");
    var fbc = readCookie("_fbc") || params.get("fbc") ||
      (found.fbclid ? ("fb.1." + Date.now() + "." + found.fbclid) : null);
    if (fbp) found.fbp = fbp;
    if (fbc) found.fbc = fbc;

    if (any) {
      found.captured_at = new Date().toISOString();
      found.landing_url = location.origin + location.pathname;
      if (hasConsent()) {
        try {
          localStorage.setItem(STORE_KEY, JSON.stringify(found));
          if (!readStored(FIRST_KEY)) localStorage.setItem(FIRST_KEY, JSON.stringify(found));
        } catch (e) {}
      }
      return found;
    }
    var prev = readStored(STORE_KEY) || {};
    if (fbp && !prev.fbp) prev.fbp = fbp;
    if (fbc && !prev.fbc) prev.fbc = fbc;
    return prev;
  }

  var attribution = captureFromUrl();
  var vid = visitorId();

  function trackingParameters() {
    if (!hasConsent()) return {};
    var out = {};
    KEYS.forEach(function (k) { if (attribution[k]) out[k] = attribution[k]; });
    if (attribution.fbp) out.fbp = attribution.fbp;
    if (attribution.fbc) out.fbc = attribution.fbc;
    out.visitor_id = vid;
    if (!out.sck && !preventXcodSck) out.sck = vid;
    return out;
  }

  function conversionContext() {
    if (!hasConsent()) return { consent: false };
    return {
      consent: hasConsent(),
      visitor_id: vid,
      event_source_url: location.origin + location.pathname,
      user_agent: (typeof navigator !== "undefined" && navigator.userAgent) ? navigator.userAgent : null,
      fbp: attribution.fbp || readCookie("_fbp") || null,
      fbc: attribution.fbc || readCookie("_fbc") || null,
    };
  }

  var decoratedLinks = [];
  function decorateLinks() {
    if (!hasConsent()) return;
    var params = trackingParameters();
    document.querySelectorAll("a[href]").forEach(function (a) {
      try {
        if (a.hasAttribute("data-tracker-ignore")) return;
        var url = new URL(a.href, location.href);
        if (!/^https?:$/.test(url.protocol) || url.username || url.password) return;
        if (url.origin !== location.origin && allowedOrigins.indexOf(url.origin) < 0) return;
        KEYS.forEach(function (k) {
          if (preventXcodSck && (k === "xcod" || k === "sck")) return;
          if (params[k] && !url.searchParams.has(k)) url.searchParams.set(k, params[k]);
        });
        if (!url.searchParams.has("visitor_id")) url.searchParams.set("visitor_id", vid);
        if (!preventSubids && params.utm_campaign && !url.searchParams.has("subid")) {
          url.searchParams.set("subid", params.utm_campaign);
        }
        var nextHref = url.toString();
        if (a.href !== nextHref) {
          if (!decoratedLinks.some(function (entry) { return entry.link === a; })) decoratedLinks.push({link:a, original:a.href});
          a.href = nextHref;
        }
      } catch (e) {}
    });
    if (typeof document.querySelectorAll === "function") {
      try {
        document.querySelectorAll("input[data-tracker-field]").forEach(function (inp) {
          var field = inp.getAttribute("data-tracker-field");
          if (field && params[field] && !inp.value) inp.value = params[field];
        });
      } catch (e) {}
    }
  }

  function send(payload) {
    if (!publicKey || !hasConsent()) return Promise.resolve(null);
    return fetch(apiBase + "/api/collect?k=" + encodeURIComponent(publicKey), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.assign({
        public_key: publicKey,
        visitor_id: vid,
        url: location.origin + location.pathname,
        referrer: document.referrer ? new URL(document.referrer).origin : null,
        tracking: trackingParameters(),
      }, payload || {})),
      credentials: "omit",
      keepalive: true,
    }).catch(function () { return null; });
  }

  function track(eventName, data) {
    data = data || {};
    return send({
      event_name: eventName,
      event_id: data.event_id || makeId(),
      value_cents: data.value_cents != null ? data.value_cents : null,
      currency: data.currency || null,
      payload: data.payload || {},
    });
  }

  function identify(info) {
    if (!info || !hasConsent()) return Promise.resolve(null);
    return send({
      identify: {
        email: info.email || null,
        phone: info.phone || null,
        consent: info.consent !== false,
      },
    });
  }

  function grantConsent() {
    consentRevoked = false;
    try { localStorage.setItem(CONSENT_KEY, "granted"); } catch (e) {}
    vid = visitorId();
    window.Tracker.visitorId = vid;
    attribution = captureFromUrl();
    decorateLinks();
    return send({ event_name: "PageView" });
  }

  function revokeConsent() {
    consentRevoked = true;
    decoratedLinks.forEach(function(entry) { entry.link.href = entry.original; });
    decoratedLinks = [];
    attribution = {};
    vid = "ephemeral-" + makeId();
    window.Tracker.visitorId = vid;
    try {
      localStorage.removeItem(CONSENT_KEY);
      localStorage.removeItem(STORE_KEY);
      localStorage.removeItem(FIRST_KEY);
      localStorage.removeItem(VISITOR_KEY);
    } catch (e) {}
  }

  window.Tracker = {
    visitorId: vid,
    getTrackingParameters: trackingParameters,
    getFirstTouch: function () { return readStored(FIRST_KEY); },
    getConversionContext: conversionContext,
    track: track,
    identify: identify,
    decorateLinks: decorateLinks,
    grantConsent: grantConsent,
    revokeConsent: revokeConsent,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", decorateLinks);
  } else {
    decorateLinks();
  }
  document.addEventListener("click", function (e) {
    var link = e.target && e.target.closest && e.target.closest("a[href]");
    if (link) {
      decorateLinks();
      try {
        var dest = new URL(link.href, location.href);
        if (allowedOrigins.indexOf(dest.origin) >= 0) {
          track("InitiateCheckout", { payload: { checkout_origin: dest.origin } });
        }
      } catch (err) {}
    }
  }, true);

  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    var timer = null;
    var obs = new MutationObserver(function () {
      if (timer) clearTimeout(timer);
      timer = setTimeout(decorateLinks, 250);
    });
    try { obs.observe(document.documentElement, { childList: true, subtree: true }); } catch (e) {}
  }

  if (hasConsent()) {
    send({ event_name: "PageView" });
  }
})();
