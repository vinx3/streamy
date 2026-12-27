/** The single source of truth for streamy.yaml (spec 4.4). `Config` is derived from it. */
import { compile, compileTemplate } from '@streamy/expr';
import type {
  ActionStep,
  FaceDef,
  IconRef,
  Json,
  JsonObject,
  Tone,
  VarValue,
} from '@streamy/types';
import { z } from 'zod';

const isJson = (v: unknown): v is Json => {
  if (v === null) return true;
  switch (typeof v) {
    case 'boolean':
    case 'string':
      return true;
    case 'number':
      return Number.isFinite(v);
    case 'object':
      return Array.isArray(v)
        ? (v as unknown[]).every(isJson)
        : Object.values(v as object).every(isJson);
    default:
      return false;
  }
};

export const JsonSchema = z.custom<Json>(isJson, { message: 'Expected a JSON value' });
export const JsonObjectSchema = z.custom<JsonObject>(
  (v) => typeof v === 'object' && v !== null && !Array.isArray(v) && isJson(v),
  { message: 'Expected an object' },
);
export const VarValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const TONES = [
  'neutral',
  'amber',
  'ember',
  'rose',
  'orchid',
  'violet',
  'azure',
  'cyan',
  'mint',
  'lime',
  'profile',
] as const;
const HEX = /^#[0-9a-fA-F]{3,8}$/;
export const ToneSchema = z.custom<Tone>(
  (v) => typeof v === 'string' && ((TONES as readonly string[]).includes(v) || HEX.test(v)),
  { message: `Expected one of ${TONES.join(', ')} or a #hex colour` },
);
export const IconRefSchema = z.custom<IconRef>(
  (v) => typeof v === 'string' && /^(lucide|app|file|emoji):.+/.test(v),
  { message: 'Expected lucide:<name>, app:<bundle id>, file:<path> or emoji:<char>' },
);

/** Plate styles the editor offers. `none` (no card) is also accepted in a key's face. */
export const PLATE_STYLES = ['slab', 'tint', 'solid', 'ghost', 'bleed', 'glass'] as const;
const PLATE_STYLES_ALL = [...PLATE_STYLES, 'none'] as const;

export const FaceDefSchema: z.ZodType<FaceDef> = z.strictObject({
  icon: IconRefSchema.optional(),
  label: z.string().optional(),
  tone: ToneSchema.optional(),
  plate: z.enum(PLATE_STYLES_ALL).optional(),
  layout: z.enum(['stack', 'hero', 'value', 'meter', 'bleed', 'row', 'media']).optional(),
  image: z.string().optional(),
});

const DoStep = z.strictObject({
  do: z.string().regex(/^[a-z][a-z0-9-]*\.[A-Za-z0-9_.-]+$/, 'Expected <plugin>.<action>'),
  with: JsonObjectSchema.optional(),
  confirm: z.string().optional(),
  timeoutSec: z.number().positive().optional(),
  onError: z.enum(['stop', 'continue']).optional(),
});
const DelayStep = z.strictObject({ delay: z.number().int().min(0).max(600_000) });
const NavStep = z.strictObject({
  nav: z.union([
    z.enum(['back', 'home']),
    z.strictObject({ page: z.string().optional(), profile: z.string().optional() }),
  ]),
});

/** `ctx.addIssue` for every issue of a nested parse, under a path prefix. */
function forward(
  ctx: z.core.$RefinementCtx,
  prefix: readonly PropertyKey[],
  r: { success: boolean; error?: z.ZodError },
): void {
  if (r.success || !r.error) return;
  for (const i of r.error.issues) {
    ctx.addIssue({ code: 'custom', message: i.message, path: [...prefix, ...i.path] });
  }
}

function exprIssue(src: string): string | undefined {
  try {
    compile(src);
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** One step of an action chain. Errors name the offending key, not "invalid union". */
export const ActionStepSchema: z.ZodType<ActionStep> = JsonObjectSchema.superRefine((v, ctx) => {
  const keys = Object.keys(v);
  if ('do' in v) {
    forward(ctx, [], DoStep.safeParse(v));
  } else if ('delay' in v) {
    forward(ctx, [], DelayStep.safeParse(v));
  } else if ('nav' in v) {
    forward(ctx, [], NavStep.safeParse(v));
  } else if ('if' in v) {
    const extra = keys.filter((k) => !['if', 'then', 'else'].includes(k));
    if (extra.length > 0) ctx.addIssue({ code: 'custom', message: `Unknown key "${extra[0]}"` });
    const cond = v['if'];
    if (typeof cond !== 'string') {
      ctx.addIssue({ code: 'custom', message: 'if: expected an expression string', path: ['if'] });
    } else {
      const bad = exprIssue(cond);
      if (bad) ctx.addIssue({ code: 'custom', message: `if: ${bad}`, path: ['if'] });
    }
    for (const branch of ['then', 'else'] as const) {
      const steps = v[branch];
      if (steps === undefined && branch === 'else') continue;
      forward(ctx, [branch], z.array(ActionStepSchema).safeParse(steps));
    }
  } else {
    ctx.addIssue({
      code: 'custom',
      message: 'An action step needs one of: do, delay, nav, if',
    });
  }
}) as unknown as z.ZodType<ActionStep>;

const StepOrSteps = z.union([ActionStepSchema, z.array(ActionStepSchema)]);

const ExprString = z.string().superRefine((s, ctx) => {
  const bad = exprIssue(s);
  if (bad) ctx.addIssue({ code: 'custom', message: bad });
});

const StateSchema = z.strictObject({
  when: ExprString,
  set: z.strictObject({
    icon: IconRefSchema.optional(),
    label: z.string().optional(),
    tone: ToneSchema.optional(),
    plate: z.enum(PLATE_STYLES_ALL).optional(),
    layout: z.enum(['stack', 'hero', 'value', 'meter', 'bleed', 'row']).optional(),
    image: z.string().optional(),
    active: z.boolean().optional(),
    disabled: z.boolean().optional(),
  }),
});

const Pair = z.tuple([z.number().int().min(0), z.number().int().min(0)]);
const Span = z.tuple([z.number().int().min(1), z.number().int().min(1)]);
const GridPair = z.tuple([z.number().int().min(2).max(5), z.number().int().min(2).max(5)]);
const TILE_ID = /^[a-z][a-z0-9-]*\.[A-Za-z0-9_.-]+$/;

export interface KeyDef {
  id?: string;
  at: [col: number, row: number];
  span?: [cols: number, rows: number];
  tile?: string;
  do?: string;
  with?: JsonObject;
  face?: FaceDef;
  on?: Partial<Record<'tap' | 'long' | 'double', ActionStep | ActionStep[]>>;
  trigger?: 'up' | 'down';
  states?: Array<{
    when: string;
    set: Partial<FaceDef> & { active?: boolean; disabled?: boolean };
  }>;
  offline?: 'dim' | 'keep' | 'hide';
  [ext: `x-${string}`]: Json;
}

const KNOWN_KEY_FIELDS = new Set([
  'id',
  'at',
  'span',
  'tile',
  'do',
  'with',
  'face',
  'on',
  'trigger',
  'states',
  'offline',
]);

/** Loose object so `x-*` keys survive; any other unknown key is an error. */
export const KeyDefSchema = z
  .looseObject({
    id: z.string().min(1).optional(),
    at: Pair,
    span: Span.optional(),
    tile: z.string().regex(TILE_ID, 'Expected <plugin>.<tile>').optional(),
    do: z.string().regex(TILE_ID, 'Expected <plugin>.<action>').optional(),
    with: JsonObjectSchema.optional(),
    face: FaceDefSchema.optional(),
    on: z
      .strictObject({
        tap: StepOrSteps.optional(),
        long: StepOrSteps.optional(),
        double: StepOrSteps.optional(),
      })
      .optional(),
    trigger: z.enum(['up', 'down']).optional(),
    states: z.array(StateSchema).optional(),
    offline: z.enum(['dim', 'keep', 'hide']).optional(),
  })
  .superRefine((k, ctx) => {
    for (const key of Object.keys(k)) {
      if (!KNOWN_KEY_FIELDS.has(key) && !key.startsWith('x-')) {
        ctx.addIssue({
          code: 'custom',
          message: `Unknown key field "${key}" (extensions must start with "x-")`,
          path: [key],
        });
      }
    }
    if ((k.tile === undefined) === (k.do === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'A key needs exactly one of "tile" or "do"' });
    }
    if (k.tile !== undefined && k.on !== undefined) {
      ctx.addIssue({ code: 'custom', message: '"on" applies to "do" keys, not "tile" keys' });
    }
  }) as unknown as z.ZodType<KeyDef>;

const ID = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'Use letters, digits, "_" and "-"');

/** Names of the procedurally generated backgrounds (`builtin:<name>`). */
export const BUILTIN_BACKGROUNDS = [
  'dusk',
  'ocean',
  'ember',
  'forest',
  'aurora',
  'graphite',
] as const;
const BG_IMAGE = /^(builtin:[a-z0-9-]+|file:[^\0]+)$/;

/** A page background (docs/glass-spec.md 1). Only `image` is required. */
export const BackgroundSchema = z.strictObject({
  image: z
    .string()
    .regex(BG_IMAGE, 'Expected builtin:<name> or file:<path under the config assets/ folder>'),
  fit: z.enum(['cover', 'contain']).optional(),
  position: z.tuple([z.number().min(0).max(100), z.number().min(0).max(100)]).optional(),
  dim: z.number().min(0).max(100).optional(),
  blur: z.number().min(0).max(40).optional(),
});
export type BackgroundDef = z.infer<typeof BackgroundSchema>;

const HEX6 = /^#[0-9a-fA-F]{6}$/;
/** Glass tuning; every field has a default (docs/glass-spec.md 1). */
export const GlassSchema = z.strictObject({
  blur: z.number().min(0).max(40).optional(),
  tint: z
    .string()
    .refine((v) => v === 'auto' || (TONES as readonly string[]).includes(v) || HEX6.test(v), {
      message: 'Expected auto, a tone name or #RRGGBB',
    })
    .optional(),
  opacity: z.number().min(0).max(100).optional(),
  edge: z.boolean().optional(),
});
export type GlassDef = z.infer<typeof GlassSchema>;
export const CardsSchema = z.enum(['glass', 'solid', 'none']);

export const PageDefSchema = z.strictObject({
  id: ID,
  title: z.string().optional(),
  grid: GridPair.optional(),
  strip: z.boolean().optional(),
  background: BackgroundSchema.optional(),
  cards: CardsSchema.optional(),
  glass: GlassSchema.optional(),
  keys: z.array(KeyDefSchema),
});

const WhenSchema = z.union([
  z.strictObject({ app: z.string().min(1), url: z.string().min(1).optional() }),
  z.strictObject({ url: z.string().min(1) }),
  z.strictObject({ expr: ExprString }),
]);

export const ProfileDefSchema = z.strictObject({
  id: ID,
  name: z.string().min(1),
  tone: ToneSchema.optional(),
  when: z.array(WhenSchema).optional(),
  grid: GridPair,
  background: BackgroundSchema.optional(),
  cards: CardsSchema.optional(),
  glass: GlassSchema.optional(),
  pages: z.array(PageDefSchema).min(1),
});

const ThemeTokensPartial = z.strictObject({
  bg: z.string().optional(),
  ink: z.string().optional(),
  dim: z.string().optional(),
  mute: z.string().optional(),
  ok: z.string().optional(),
  warn: z.string().optional(),
  err: z.string().optional(),
  tones: z.record(z.string(), z.string()).optional(),
});

export const DeviceSchema = z.strictObject({
  port: z.string().min(1).default('auto'),
  maxBaud: z
    .union([
      z.literal(115200),
      z.literal(230400),
      z.literal(500000),
      z.literal(1000000),
      z.literal(2000000),
    ])
    .default(500000),
  // Spec default is 180; the board verified on glass has the connector on the right at 0.
  rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0),
  brightness: z.number().min(0).max(100).default(80),
  idle: z
    .strictObject({
      dimAfterSec: z.number().min(0).default(120),
      dimTo: z.number().min(0).max(100).default(25),
      sleepAfterSec: z.number().min(0).default(1800),
      goneAfterSec: z.number().min(10).default(20),
    })
    .default({ dimAfterSec: 120, dimTo: 25, sleepAfterSec: 1800, goneAfterSec: 20 }),
  // Device gestures. `home`: which touch goes to the first page of the default profile
  // (`edgeSwipeDown`: a swipe down from the top edge). Absent means edgeSwipeDown. More gestures
  // become more enum values here. `swipeUp`: the page a swipe up from the bottom edge shows
  // (`page` absent: the profile's first page); absent or `off` means the gesture is off. The
  // device only reports the swipe (firmware 0.1.3), the daemon resolves the target.
  gestures: z
    .strictObject({
      home: z.enum(['edgeSwipeDown', 'off']).default('edgeSwipeDown'),
      swipeUp: z
        .union([
          z.literal('off'),
          z.strictObject({ profile: z.string().min(1), page: z.string().min(1).optional() }),
        ])
        .optional(),
    })
    .optional(),
});

export const ConfigSchema = z
  .strictObject({
    version: z.literal(1),
    device: DeviceSchema.default({
      port: 'auto',
      maxBaud: 500000,
      rotation: 0,
      brightness: 80,
      idle: { dimAfterSec: 120, dimTo: 25, sleepAfterSec: 1800, goneAfterSec: 20 },
    }),
    theme: z
      .union([
        z.string().min(1),
        z.strictObject({ base: z.string(), tokens: ThemeTokensPartial.optional() }),
      ])
      .default('obsidian'),
    plugins: z.array(z.string().min(1)).default(['core']),
    settings: z.record(z.string(), JsonObjectSchema).optional(),
    vars: z.record(z.string(), VarValueSchema).optional(),
    switching: z
      .strictObject({
        mode: z.enum(['auto', 'manual']).default('auto'),
        debounceMs: z.number().int().min(0).max(5000).default(150),
      })
      .default({ mode: 'auto', debounceMs: 150 }),
    profiles: z.array(ProfileDefSchema).min(1),
    offline: PageDefSchema.optional(),
    lock: PageDefSchema.optional(),
  })
  .superRefine((c, ctx) => {
    const dup = (ids: readonly string[], path: PropertyKey[], what: string): void => {
      const seen = new Set<string>();
      ids.forEach((id, i) => {
        if (seen.has(id)) {
          ctx.addIssue({
            code: 'custom',
            message: `Duplicate ${what} id "${id}"`,
            path: [...path, i, 'id'],
          });
        }
        seen.add(id);
      });
    };
    dup(
      c.profiles.map((p) => p.id),
      ['profiles'],
      'profile',
    );
    c.profiles.forEach((p, pi) => {
      dup(
        p.pages.map((g) => g.id),
        ['profiles', pi, 'pages'],
        'page',
      );
      p.pages.forEach((g, gi) =>
        checkPage(ctx, g, g.grid ?? p.grid, ['profiles', pi, 'pages', gi]),
      );
    });
    if (c.offline) checkPage(ctx, c.offline, c.offline.grid ?? [3, 3], ['offline']);
    if (c.lock) checkPage(ctx, c.lock, c.lock.grid ?? [3, 3], ['lock']);
  });

export type Config = z.infer<typeof ConfigSchema>;
export type ProfileDef = z.infer<typeof ProfileDefSchema>;
export type PageDef = z.infer<typeof PageDefSchema>;

/** strftime codes that can appear in a clock format and the alphabet each produces. */
const DIGIT_CODES = new Set(['H', 'M', 'S', 'I', 'd', 'm', 'y', 'Y', 'j', 'e', 'k', 'l', 'u', 'w']);
const LETTER_CODES = new Set(['p', 'a', 'A', 'b', 'B', 'Z', 'P']);
const CLOCK_FONT_FIX: Readonly<Record<string, string>> = {
  lg: 'num32 covers digits and : . - / + % , space',
  xl: 'num56 covers digits and : . - / + % , space',
  xxl: 'num112 covers only 0-9 and :',
};

/** A message when the clock `format` needs a glyph the font for `size` lacks (4.5). */
export function clockFormatIssue(format: string, size: string): string | undefined {
  const font = CLOCK_FONT_FIX[size];
  if (font === undefined) return undefined; // sm / md: ui fonts, full Latin
  const bad: string[] = [];
  for (let i = 0; i < format.length; i++) {
    const ch = format[i] ?? '';
    if (ch === '%') {
      const code = format[++i] ?? '';
      if (LETTER_CODES.has(code)) bad.push(`%${code}`);
      else if (!DIGIT_CODES.has(code) && code !== '%') bad.push(`%${code}`);
      else if (code === '%' && size === 'xxl') bad.push('%%');
    } else if (size === 'xxl' ? !/[0-9:]/.test(ch) : !/[0-9:.\-/+%, °]/.test(ch)) {
      bad.push(JSON.stringify(ch));
    }
  }
  if (bad.length === 0) return undefined;
  return `Clock format "${format}" needs glyphs size "${size}" lacks (${bad.join(', ')}); ${font}. Use size sm or md for letters`;
}

function checkPage(
  ctx: z.core.$RefinementCtx,
  page: z.infer<typeof PageDefSchema>,
  grid: readonly [number, number],
  path: PropertyKey[],
): void {
  const [cols, rows] = grid;
  const taken = new Map<string, number>();
  page.keys.forEach((k, ki) => {
    const kp = [...path, 'keys', ki];
    const [c, r] = k.at;
    const [sc, sr] = k.span ?? [1, 1];
    if (c + sc > cols || r + sr > rows) {
      ctx.addIssue({
        code: 'custom',
        message: `Key at [${c}, ${r}] span [${sc}, ${sr}] does not fit the ${cols}x${rows} grid`,
        path: [...kp, 'at'],
      });
      return;
    }
    for (let y = r; y < r + sr; y++) {
      for (let x = c; x < c + sc; x++) {
        const other = taken.get(`${x},${y}`);
        if (other !== undefined) {
          ctx.addIssue({
            code: 'custom',
            message: `Key overlaps keys[${other}] at cell [${x}, ${y}]`,
            path: [...kp, 'at'],
          });
          return;
        }
        taken.set(`${x},${y}`, ki);
      }
    }
    if (k.tile === 'core.clock') {
      const w = k.with ?? {};
      const fmt = typeof w['format'] === 'string' ? w['format'] : '%H:%M';
      const size = typeof w['size'] === 'string' ? w['size'] : 'lg';
      const bad = clockFormatIssue(fmt, size);
      if (bad) ctx.addIssue({ code: 'custom', message: bad, path: [...kp, 'with', 'format'] });
    }
    const label = k.face?.label;
    if (label !== undefined) {
      try {
        compileTemplate(label);
      } catch (e) {
        ctx.addIssue({
          code: 'custom',
          message: `label: ${e instanceof Error ? e.message : String(e)}`,
          path: [...kp, 'face', 'label'],
        });
      }
    }
  });
}

export type { VarValue };

/** Glass defaults (docs/glass-spec.md 1). */
export const GLASS_DEFAULTS = { blur: 18, tint: 'auto', opacity: 38, edge: true } as const;
/** Background defaults (docs/glass-spec.md 1). */
export const BACKGROUND_DEFAULTS = { fit: 'cover', position: [50, 50], dim: 35, blur: 0 } as const;

export interface PageLook {
  readonly background?: BackgroundDef;
  readonly cards: 'glass' | 'solid' | 'none';
  readonly glass: {
    readonly blur: number;
    readonly tint: string;
    readonly opacity: number;
    readonly edge: boolean;
  };
}

/** The background, card style and glass tuning a page uses: the page overrides its profile. */
export function pageLook(
  profile: Pick<ProfileDef, 'background' | 'cards' | 'glass'>,
  page: Pick<PageDef, 'background' | 'cards' | 'glass'>,
): PageLook {
  const background = page.background ?? profile.background;
  const g = { ...GLASS_DEFAULTS, ...profile.glass, ...page.glass };
  return {
    ...(background ? { background } : {}),
    cards: page.cards ?? profile.cards ?? 'solid',
    glass: { blur: g.blur, tint: g.tint, opacity: g.opacity, edge: g.edge },
  };
}
