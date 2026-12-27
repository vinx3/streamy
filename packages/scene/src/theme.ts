// Colour tokens the compiler needs. The plate tables live in @streamy/render; the tone INK values
// are duplicated here so scene stays free of any render runtime dependency. A test pins both.
import type { Theme } from '@streamy/types';

export const DEFAULT_THEME: Theme = {
  bg: '#050608',
  ink: '#EEF0F3',
  dim: '#A0A5AC',
  mute: '#5E646B',
  ok: '#5EDB81',
  warn: '#F4BF3F',
  err: '#FC5855',
  tones: {
    neutral: '#EEF0F3',
    amber: '#F3AE58',
    ember: '#FF9F7F',
    rose: '#FF99A7',
    orchid: '#F59CD8',
    violet: '#CBAAFF',
    azure: '#83C1FF',
    cyan: '#37D2F2',
    mint: '#5ED8A9',
    lime: '#A2CE72',
  },
  rev: 1,
};

export const INK_ON_SOLID = 0x0a0c10;

export const hexInt = (hex: string): number => parseInt(hex.replace('#', ''), 16);
