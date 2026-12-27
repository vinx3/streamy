import { z } from 'zod';

/** Field hints: zod strings carrying editor metadata, surfaced by `z.toJSONSchema()`. */
export const field = {
  app: (): z.ZodString => z.string().meta({ 'x-streamy-field': 'app' }),
  hotkey: (): z.ZodString => z.string().meta({ 'x-streamy-field': 'hotkey' }),
  icon: (): z.ZodString => z.string().meta({ 'x-streamy-field': 'icon' }),
  color: (): z.ZodString => z.string().meta({ 'x-streamy-field': 'color' }),
  file: (): z.ZodString => z.string().meta({ 'x-streamy-field': 'file' }),
  text: (opts?: { multiline?: boolean; template?: boolean }): z.ZodString =>
    z.string().meta({
      'x-streamy-field': 'text',
      ...(opts?.multiline ? { 'x-streamy-multiline': true } : {}),
      ...(opts?.template ? { 'x-streamy-template': true } : {}),
    }),
};
