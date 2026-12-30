import { getSection, getSite, insertSection, insertSite, type Db } from './db.ts';
import { nowMs, slugify } from './util.ts';

export const GOOGLE_ALERTS_SITE = 'googlenews';
export const GOOGLE_ALERTS_HOME = 'https://www.google.com/alerts';
export const GOOGLE_ALERTS_TITLE = 'Google Alerts';

function decodeValidEscapes(value: string): string {
  return value.replace(/%([0-9a-f]{2})/gi, (match, hex: string) => {
    const code = parseInt(hex, 16);
    return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : match;
  });
}

function googleAlertsHost(url: URL): boolean {
  const hostname = url.hostname.replace(/\.+$/, '').toLowerCase();
  return hostname === 'google.com' || hostname === 'www.google.com';
}

function normalizedAlertsPath(url: URL): string {
  return decodeValidEscapes(url.pathname).replace(/\/{2,}/g, '/');
}

export function isGoogleAlertsPage(url: URL): boolean {
  return googleAlertsHost(url) && /^\/alerts(?:\/|$)/i.test(normalizedAlertsPath(url));
}

export function isGoogleAlertsFeedPath(url: URL): boolean {
  return googleAlertsHost(url) && /^\/alerts\/feeds(?:\/|$)/i.test(normalizedAlertsPath(url));
}

export function isCanonicalGoogleAlertsFeedUrl(value: string): boolean {
  return /^https:\/\/www\.google\.com\/alerts\/feeds\/[\w-]+\/[\w-]+$/.test(value);
}

export class GoogleAlertsRegistrationError extends Error {
  readonly field: 'name' | 'url';

  constructor(field: 'name' | 'url', message: string) {
    super(message);
    this.field = field;
  }
}

/** Shared CLI/Admin registration: the source URL is stored, never fetched here. */
export function registerGoogleAlerts(db: Db, schedule: string, topic: string, feedUrl: string) {
  const title = topic.trim();
  const section = slugify(title);
  if (!section) {
    throw new GoogleAlertsRegistrationError('name', 'Enter a topic name containing letters or numbers.');
  }
  if (section.length > 40) {
    throw new GoogleAlertsRegistrationError('name', 'That topic name generates an ID longer than 40 characters. Choose a shorter topic name.');
  }
  // Retain the CLI's existing support for HTTP(S) Atom feed URLs. Admin
  // additionally checks for the Google Alerts URL shape before calling us.
  const url = URL.parse(feedUrl.trim());
  if (!url || !/^https?:$/.test(url.protocol)) {
    throw new GoogleAlertsRegistrationError('url', 'Enter a full http(s) Google Alerts Atom feed URL.');
  }
  const site = GOOGLE_ALERTS_SITE;
  const register = db.transaction(() => {
    if (getSection(db, site, section)) {
      throw new GoogleAlertsRegistrationError('name', 'This topic name is already registered. Choose another name.');
    }
    const createdSite = !getSite(db, site);
    if (createdSite) {
      insertSite(db, {
        site,
        url: GOOGLE_ALERTS_HOME,
        title: GOOGLE_ALERTS_TITLE,
        description: 'Google Alerts topics (private Atom feeds)',
        schedule,
        config_json: '{}',
        module_path: 'sites/googlenews.ts',
        private: 0,
        created_at: nowMs(),
      });
    }
    insertSection(db, { site, section, index_url: feedUrl.trim(), title, description: '', created_at: nowMs() });
    return { site, section, title, createdSite };
  });
  return register.immediate();
}
