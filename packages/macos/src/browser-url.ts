/** Active-tab URL lookup for supported browsers: the script table and a pure output parser. */

/** AppleScript that prints the URL of the frontmost tab, keyed by bundle id. */
export const BROWSER_URL_SCRIPTS: Readonly<Record<string, string>> = {
  'com.google.Chrome': 'tell application "Google Chrome" to get URL of active tab of front window',
  'company.thebrowser.Browser': 'tell application "Arc" to get URL of active tab of front window',
  'com.apple.Safari': 'tell application "Safari" to get URL of front document',
};

export function isUrlBrowser(bundleId: string): boolean {
  return Object.prototype.hasOwnProperty.call(BROWSER_URL_SCRIPTS, bundleId);
}

/** The script for `bundleId`, or undefined when it is not a supported browser. */
export function browserUrlScript(bundleId: string): string | undefined {
  return isUrlBrowser(bundleId) ? BROWSER_URL_SCRIPTS[bundleId] : undefined;
}

/** osascript stdout -> URL, or undefined for empty output, `missing value` or a non-URL. */
export function parseBrowserUrl(out: string): string | undefined {
  const s = out.trim();
  if (s === '' || s === 'missing value') return undefined;
  return /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : undefined;
}
