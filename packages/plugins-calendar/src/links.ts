/** Meeting link extraction from the url, location and notes of a calendar event. */

export type MeetingKind = 'meet' | 'zoom' | 'teams' | 'other';
export interface MeetingLink {
  readonly url: string;
  readonly kind: MeetingKind;
}
export interface LinkSources {
  readonly url?: string | undefined;
  readonly location?: string | undefined;
  readonly notes?: string | undefined;
}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
};

/** Turn the HTML of a notes field into text: tags become spaces, `href`s are kept as text. */
export function stripHtml(input: string): string {
  if (!/<[a-z!/][^>]*>/i.test(input) && !input.includes('&')) return input;
  return input
    .replace(/<(https?:\/\/[^>\s]+)>/gi, ' $1 ')
    .replace(/<a\s[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>/gi, ' $1 ')
    .replace(/<(br|\/p|\/div|\/li)\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp);/g, (m) => HTML_ENTITIES[m] ?? m);
}

const URL_RE = /https?:\/\/[^\s<>"'`\\]+/gi;
const TRAILING = /[.,;:!?)\]}>'"]+$/;

/** All http(s) URLs in `text`, in order, without trailing punctuation. */
export function findUrls(text: string): string[] {
  const out: string[] = [];
  for (const m of stripHtml(text).matchAll(URL_RE)) {
    let u = m[0].replace(TRAILING, '');
    // A closing ")" belongs to the URL when it balances an opening one inside it.
    if (m[0].endsWith(')') && (u.match(/\(/g)?.length ?? 0) > (u.match(/\)/g)?.length ?? 0)) {
      u = `${u})`;
    }
    if (u.length > 8) out.push(u);
  }
  return out;
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Classify a URL as a known meeting provider, or undefined when it is none of them. */
export function classifyMeetingUrl(url: string): MeetingKind | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:') return undefined;
  const host = u.hostname.toLowerCase();
  if (host === 'meet.google.com' && u.pathname.length > 1) return 'meet';
  if ((host === 'zoom.us' || host.endsWith('.zoom.us')) && /^\/(j|my|wc\/join)\//.test(u.pathname))
    return 'zoom';
  if (host === 'teams.microsoft.com' && u.pathname.startsWith('/l/meetup-join/')) return 'teams';
  return undefined;
}

const ORDER: readonly MeetingKind[] = ['meet', 'zoom', 'teams'];

/**
 * The first of: Google Meet, Zoom, Microsoft Teams (searching url, location, then notes), else
 * the event's own `url` field when it is an https URL.
 */
export function extractMeetingLink(src: LinkSources): MeetingLink | undefined {
  const found: MeetingLink[] = [];
  for (const text of [src.url, src.location, src.notes]) {
    if (!text) continue;
    for (const url of findUrls(text)) {
      const kind = classifyMeetingUrl(url);
      if (kind) found.push({ url, kind });
    }
  }
  for (const kind of ORDER) {
    const hit = found.find((f) => f.kind === kind);
    if (hit) return hit;
  }
  if (src.url) {
    const own = findUrls(src.url).find((u) => u.startsWith('https://') && hostOf(u) !== undefined);
    if (own) return { url: own, kind: 'other' };
  }
  return undefined;
}
