/** Glob matching of a browser tab URL for profile `when: [{ url }]` rules. */

/** `https://meet.google.com/abc?x=1` -> `meet.google.com/abc?x=1`. */
export function stripScheme(url: string): string {
  return url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
}

/** Whole-string glob where `*` is any run of characters; everything else is literal. */
export function matchUrlGlob(pattern: string, url: string): boolean {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`, 'i').test(stripScheme(url));
}
