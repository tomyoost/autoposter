// Autoposter - central configuration.
// Loaded first on every extension page (popup, license, upgrade, settings) and
// before content.js on Vinted. This is the ONLY place with server and shop URLs.
// Classic scripts share one global scope, so never redeclare these names elsewhere.

const AP_CONFIG = (() => {
  const SUPABASE_URL = 'https://ydihejkkjjvqjjqnhfak.supabase.co';
  const FUNCTIONS_URL = `${SUPABASE_URL}/functions/v1`;

  return Object.freeze({
    SUPABASE_URL,
    VERIFY_LICENSE_URL: `${FUNCTIONS_URL}/verify-license`,
    // First scans without a key: the server hands a new install a trial key (may be switched off server-side).
    START_TRIAL_URL: `${FUNCTIONS_URL}/start-trial`,
    ANALYZE_IMAGE_URL: `${FUNCTIONS_URL}/analyze-image`,
    GENERATE_LISTING_URL: `${FUNCTIONS_URL}/generate-listing`,
    TRACK_EVENT_URL: `${FUNCTIONS_URL}/track-event`,

    GUMROAD: Object.freeze({
      // One membership product with Starter and Pro tiers; the buyer picks the tier there.
      BUY_URL: 'https://tomyoost.gumroad.com/l/autoposter-starter',
      FREE_URL: 'https://tomyoost.gumroad.com/l/autoposter-gratis',
      LIBRARY_URL: 'https://app.gumroad.com/library'
    }),

    // "Autoposter - Vinted Beta Feedback" Google Form, used for contact and feedback.
    FEEDBACK_URL: 'https://forms.gle/qgcvXNHsqoaGqoSY8',

    // AI photo analyses per month, for display only (-1 = unlimited). The server enforces the real limits.
    TIER_LIMITS: Object.freeze({ trial: 2, free: 5, starter: 200, pro: 1000 }),

    // Vinted sites the extension works on (same list as host_permissions in manifest.json).
    VINTED_ORIGINS: Object.freeze([
      'https://www.vinted.nl', 'https://www.vinted.com', 'https://www.vinted.fr',
      'https://www.vinted.de', 'https://www.vinted.be', 'https://www.vinted.es',
      'https://www.vinted.it', 'https://www.vinted.pl', 'https://www.vinted.pt',
      'https://www.vinted.co.uk',
      // Added in 1.2.8 (all checked on 22-11-2026: each answers with its own country page).
      'https://www.vinted.at', 'https://www.vinted.lu', 'https://www.vinted.ie',
      'https://www.vinted.cz', 'https://www.vinted.sk', 'https://www.vinted.hu',
      'https://www.vinted.ro', 'https://www.vinted.se', 'https://www.vinted.dk',
      'https://www.vinted.fi', 'https://www.vinted.lt', 'https://www.vinted.lv',
      'https://www.vinted.ee', 'https://www.vinted.hr', 'https://www.vinted.gr',
      'https://www.vinted.si', 'https://www.vinted.com.au'
    ]),
    // Vinted sites that do not use the euro. The AI always suggests a price in euros.
    VINTED_CURRENCY: Object.freeze({
      'https://www.vinted.co.uk': 'GBP', 'https://www.vinted.com': 'USD', 'https://www.vinted.pl': 'PLN',
      'https://www.vinted.cz': 'CZK', 'https://www.vinted.hu': 'HUF', 'https://www.vinted.ro': 'RON',
      'https://www.vinted.se': 'SEK', 'https://www.vinted.dk': 'DKK', 'https://www.vinted.com.au': 'AUD'
    }),
    // Units of local currency per euro (ECB reference rates of 20-11-2026, rounded). Only used for a
    // rounded price suggestion; the user is told to check it.
    EUR_RATES: Object.freeze({ GBP: 0.84, USD: 1.10, PLN: 4.46, CZK: 24.5, HUF: 374, RON: 5.35, SEK: 11.2, DKK: 7.47, AUD: 1.65 }),
    /**
     * Price to put in the Vinted form on this site. Euro sites get the euro price unchanged.
     * Other sites get a converted, tidy amount (45 euros -> 50 USD, 17000 HUF).
     */
    localPrice(origin, euros) {
      const currency = this.VINTED_CURRENCY[origin] || 'EUR';
      const amount = Number(String(euros).replace(',', '.'));
      const rate = this.EUR_RATES[currency];
      if (currency === 'EUR' || !rate || !Number.isFinite(amount) || amount <= 0) {
        return { amount: String(euros), currency: 'EUR', converted: false };
      }
      const raw = amount * rate;
      const base = Math.pow(10, Math.floor(Math.log10(raw)) - 1);
      const step = Math.max(1, (raw / (base * 10) >= 2 ? 5 : 1) * base);
      const tidy = Math.max(step, Math.round(raw / step) * step);
      return { amount: String(Math.round(tidy)), currency, converted: true };
    },
    // Fallback when we don't know which Vinted country site the user uses.
    DEFAULT_VINTED_ORIGIN: 'https://www.vinted.nl',
    /**
     * Vinted site to open when we have not yet seen which one the user uses: the one that fits the browser
     * language (en-US -> vinted.com, en-GB -> vinted.co.uk, fr -> vinted.fr). Unknown -> DEFAULT_VINTED_ORIGIN.
     */
    defaultOriginFor(locale) {
      const byRegion = { US: 'com', GB: 'co.uk', AU: 'com.au', IE: 'ie', NL: 'nl', BE: 'be', FR: 'fr', DE: 'de', AT: 'at', LU: 'lu',
        ES: 'es', IT: 'it', PL: 'pl', PT: 'pt', CZ: 'cz', SK: 'sk', HU: 'hu', RO: 'ro', SE: 'se', DK: 'dk', FI: 'fi',
        LT: 'lt', LV: 'lv', EE: 'ee', HR: 'hr', GR: 'gr', SI: 'si' };
      const byLanguage = { en: 'com', nl: 'nl', fr: 'fr', de: 'de', es: 'es', it: 'it', pl: 'pl', pt: 'pt', cs: 'cz', sk: 'sk',
        hu: 'hu', ro: 'ro', sv: 'se', da: 'dk', fi: 'fi', lt: 'lt', lv: 'lv', et: 'ee', hr: 'hr', el: 'gr', sl: 'si' };
      const parts = String(locale || '').replace('_', '-').split('-');
      const tld = byRegion[(parts[1] || '').toUpperCase()] || byLanguage[(parts[0] || '').toLowerCase()];
      const origin = tld ? `https://www.vinted.${tld}` : this.DEFAULT_VINTED_ORIGIN;
      return this.VINTED_ORIGINS.includes(origin) ? origin : this.DEFAULT_VINTED_ORIGIN;
    },

    // true = admin/debug panel (Ctrl+Shift+D), Vinted debug button and verbose console logging.
    // Must be false in every build that goes to the Chrome Web Store.
    DEV_MODE: false
  });
})();
