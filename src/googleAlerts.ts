import { getSection, getSite, insertSection, insertSite, type Db } from './db.ts';
import { isValidIdentifier, nowMs, slugify } from './util.ts';

export const GOOGLE_ALERTS_SITE = 'googlenews';
export const GOOGLE_ALERTS_HOME = 'https://www.google.com/alerts';
export const GOOGLE_ALERTS_TITLE = 'Google Alerts';

function normalizedPathForDetection(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

export function isGoogleAlertsPage(url: URL): boolean {
  const hostname = url.hostname.replace(/\.+$/, '').toLowerCase();
  return (hostname === 'google.com' || hostname === 'www.google.com') &&
    /^\/alerts(?:\/|$)/i.test(normalizedPathForDetection(url.pathname));
}

export function displaySiteTitle(site: string, title: string | null | undefined): string {
  if (site === GOOGLE_ALERTS_SITE && title === 'Google News') return GOOGLE_ALERTS_TITLE;
  return title || site;
}

export function isGoogleAlertsFeed(url: URL): boolean {
  return url.protocol === 'https:' && url.hostname === 'www.google.com' &&
    !url.username && !url.password && !url.port &&
    url.search === '' && url.hash === '' &&
    /^\/alerts\/feeds\/[\w-]+\/[\w-]+$/.test(url.pathname);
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
  if (!isValidIdentifier(section)) {
    throw new GoogleAlertsRegistrationError('name', 'Enter a topic name containing letters or numbers.');
  }
  // Retain the CLI's existing support for HTTP(S) Atom feed URLs. Admin
  // additionally checks for the Google Alerts URL shape before calling us.
  const url = URL.parse(feedUrl.trim());
  if (!url || !/^https?:$/.test(url.protocol)) {
    throw new GoogleAlertsRegistrationError('url', 'Enter a full http(s) Google Alerts Atom feed URL.');
  }
  const site = GOOGLE_ALERTS_SITE;
  return db.transaction(() => {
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
  })();
}
