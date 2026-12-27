import { describe, expect, it } from '@jest/globals';
import { classifyMeetingUrl, extractMeetingLink, findUrls, stripHtml } from '../src/links.js';

describe('extractMeetingLink', () => {
  const table: Array<{
    name: string;
    src: { url?: string; location?: string; notes?: string };
    want: { url: string; kind: string } | undefined;
  }> = [
    {
      name: 'meet in url',
      src: { url: 'https://meet.google.com/abc-defg-hij' },
      want: { url: 'https://meet.google.com/abc-defg-hij', kind: 'meet' },
    },
    {
      name: 'meet in notes with trailing period',
      src: { notes: 'Join: https://meet.google.com/abc-defg-hij.' },
      want: { url: 'https://meet.google.com/abc-defg-hij', kind: 'meet' },
    },
    {
      name: 'meet in html notes',
      src: {
        notes:
          '<p>Join <a href="https://meet.google.com/xyz-abcd-efg?authuser=0">this</a>&nbsp;now</p>',
      },
      want: { url: 'https://meet.google.com/xyz-abcd-efg?authuser=0', kind: 'meet' },
    },
    {
      name: 'zoom in location',
      src: { location: 'https://acme.zoom.us/j/123456789?pwd=abc' },
      want: { url: 'https://acme.zoom.us/j/123456789?pwd=abc', kind: 'zoom' },
    },
    {
      name: 'bare zoom.us host',
      src: { notes: 'https://zoom.us/j/99' },
      want: { url: 'https://zoom.us/j/99', kind: 'zoom' },
    },
    {
      name: 'teams',
      src: {
        notes: 'Click <https://teams.microsoft.com/l/meetup-join/19%3ameeting_x/0?context=1>',
      },
      want: {
        url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_x/0?context=1',
        kind: 'teams',
      },
    },
    {
      name: 'meet beats zoom beats teams regardless of field order',
      src: {
        url: 'https://teams.microsoft.com/l/meetup-join/a/0',
        location: 'https://x.zoom.us/j/1',
        notes: 'https://meet.google.com/aaa-bbbb-ccc',
      },
      want: { url: 'https://meet.google.com/aaa-bbbb-ccc', kind: 'meet' },
    },
    {
      name: 'zoom beats teams',
      src: {
        url: 'https://teams.microsoft.com/l/meetup-join/a/0',
        notes: 'zoom: https://x.zoom.us/j/1',
      },
      want: { url: 'https://x.zoom.us/j/1', kind: 'zoom' },
    },
    {
      name: 'falls back to the event url',
      src: { url: 'https://example.com/standup', notes: 'see https://other.example/x' },
      want: { url: 'https://example.com/standup', kind: 'other' },
    },
    {
      name: 'a plain https url only in notes is not a meeting link',
      src: { notes: 'agenda https://docs.example.com/doc' },
      want: undefined,
    },
    { name: 'http event url is not used', src: { url: 'http://example.com' }, want: undefined },
    {
      name: 'lookalike hosts are rejected',
      src: { notes: 'https://meet.google.com.evil.io/x https://notzoom.us/j/1' },
      want: undefined,
    },
    {
      name: 'http meet is rejected',
      src: { notes: 'http://meet.google.com/abc' },
      want: undefined,
    },
    { name: 'nothing', src: {}, want: undefined },
    {
      name: 'zoom in parentheses',
      src: { notes: '(https://acme.zoom.us/j/5)' },
      want: { url: 'https://acme.zoom.us/j/5', kind: 'zoom' },
    },
  ];
  for (const t of table) {
    it(t.name, () => {
      expect(extractMeetingLink(t.src)).toEqual(t.want);
    });
  }
});

describe('helpers', () => {
  it('stripHtml keeps hrefs and decodes entities', () => {
    expect(stripHtml('a<br>b &amp; c')).toBe('a\nb & c');
    expect(stripHtml('<a href="https://x.io/a">link</a>')).toContain('https://x.io/a');
    expect(stripHtml('plain text')).toBe('plain text');
  });
  it('findUrls strips trailing punctuation and keeps balanced parentheses', () => {
    expect(findUrls('see https://a.io/x, and https://b.io/y).')).toEqual([
      'https://a.io/x',
      'https://b.io/y',
    ]);
    expect(findUrls('https://en.wikipedia.org/wiki/A_(b)')).toEqual([
      'https://en.wikipedia.org/wiki/A_(b)',
    ]);
  });
  it('classifyMeetingUrl', () => {
    expect(classifyMeetingUrl('https://meet.google.com/')).toBeUndefined();
    expect(classifyMeetingUrl('https://teams.microsoft.com/l/other')).toBeUndefined();
    expect(classifyMeetingUrl('not a url')).toBeUndefined();
  });
});
