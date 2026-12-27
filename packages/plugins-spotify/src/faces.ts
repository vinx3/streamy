import { Bar, Icon, Image, Label, Text, Tile, Value, type TileElement } from '@streamy/sdk';
import { formatTime, positionNow, progressOf, type Snapshot, type TrackSnapshot } from './state.js';

const isEpisode = (s: TrackSnapshot): boolean => s.track.id.startsWith('spotify:episode:');

/** Faces that carry no track: loading, closed, denied, error, nothing loaded. */
export function statusFace(
  s: Exclude<Snapshot, { phase: 'track' }>,
  compact: boolean,
): TileElement {
  const label = (t: string): TileElement => Label({ children: t, lines: 2, color: 'dim' });
  switch (s.phase) {
    case 'closed':
      return Tile({
        plate: 'ghost',
        tone: 'neutral',
        children: [
          Icon({ src: 'lucide:music', color: 'dim', size: compact ? 44 : 48 }),
          label(compact ? 'Closed' : 'Spotify is closed'),
        ],
      });
    case 'denied':
      return Tile({
        plate: 'ghost',
        tone: 'rose',
        children: [
          Icon({ src: 'lucide:shield-alert', color: 'tone', size: compact ? 44 : 48 }),
          Label({ children: compact ? 'Allow Spotify' : 'Allow control of Spotify', lines: 2 }),
        ],
      });
    case 'error':
      return Tile({
        plate: 'ghost',
        tone: 'neutral',
        children: [
          Icon({ src: 'lucide:triangle-alert', color: 'dim', size: compact ? 44 : 48 }),
          label(compact ? 'Unavailable' : 'Spotify unavailable'),
        ],
      });
    case 'stopped':
      return Tile({
        plate: 'ghost',
        tone: 'neutral',
        children: [
          Icon({ src: 'lucide:music', color: 'dim', size: compact ? 44 : 48 }),
          label('Nothing playing'),
        ],
      });
    default:
      return Tile({
        plate: 'ghost',
        tone: 'neutral',
        children: [Icon({ src: 'lucide:music', color: 'dim', size: compact ? 44 : 48 })],
      });
  }
}

/** The wide now-playing row (layout `media`). */
export function nowPlayingFace(s: TrackSnapshot, now: number): TileElement {
  const playing = s.state === 'playing';
  const dur = s.track.durationMs;
  return Tile({
    plate: playing ? 'tint' : 'slab',
    tone: playing ? 'mint' : 'neutral',
    active: playing,
    layout: 'media',
    children: [
      s.art
        ? Image({ src: s.art, fit: 'cover' })
        : Icon({
            src: isEpisode(s) ? 'lucide:podcast' : 'lucide:music',
            color: 'dim',
            role: 'art',
          }),
      Label({ children: s.track.name, lines: 2 }),
      Text({ children: s.track.artist, color: 'dim', size: 18 }),
      playing ? false : Icon({ src: 'lucide:pause', color: 'dim', role: 'badge', size: 28 }),
      Value({ children: formatTime(positionNow(s, now)), size: 'sm', color: 'dim' }),
      Value({ children: dur > 0 ? formatTime(dur) : '--:--', size: 'sm', color: 'dim' }),
      Bar({ value: progressOf(s, now), color: playing ? 'tone' : 'dim' }),
    ],
  });
}

/** The 1x1 cover key: full-bleed art with a small state glyph. */
export function coverFace(s: TrackSnapshot): TileElement {
  const playing = s.state === 'playing';
  if (!s.art) {
    return Tile({
      plate: playing ? 'tint' : 'slab',
      tone: playing ? 'mint' : 'neutral',
      active: playing,
      children: [
        Icon({
          src: playing ? 'lucide:play' : isEpisode(s) ? 'lucide:podcast' : 'lucide:pause',
          color: 'tone',
          size: 44,
        }),
        Label({ children: s.track.name, lines: 2 }),
      ],
    });
  }
  return Tile({
    plate: 'bleed',
    layout: 'bleed',
    tone: 'mint',
    active: playing,
    children: [
      Image({ src: s.art, fit: 'cover' }),
      Icon({
        src: playing ? 'lucide:play' : 'lucide:pause',
        color: 'ink',
        role: 'badge',
        size: 28,
      }),
    ],
  });
}
