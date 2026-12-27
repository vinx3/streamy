import { describe, expect, it } from '@jest/globals';
import { matchUrlGlob, stripScheme } from '../src/url-match.js';

describe('matchUrlGlob', () => {
  it('strips the scheme before matching', () => {
    expect(stripScheme('https://meet.google.com/a')).toBe('meet.google.com/a');
    expect(
      matchUrlGlob('meet.google.com/*', 'https://meet.google.com/abc-defg-hij?authuser=0'),
    ).toBe(true);
  });
  it('does not match other hosts or lookalikes', () => {
    expect(matchUrlGlob('meet.google.com/*', 'https://example.com/')).toBe(false);
    expect(matchUrlGlob('meet.google.com/*', 'https://notmeet.google.com/x')).toBe(false);
    expect(matchUrlGlob('meet.google.com/*', 'https://example.com/meet.google.com/x')).toBe(false);
  });
  it('treats regex characters literally and * as any run', () => {
    expect(matchUrlGlob('a.b/*', 'https://axb/c')).toBe(false);
    expect(matchUrlGlob('*.google.com/*', 'https://docs.google.com/d/1')).toBe(true);
    expect(matchUrlGlob('x.com/a?b=1', 'https://x.com/a?b=1')).toBe(true);
  });
});
