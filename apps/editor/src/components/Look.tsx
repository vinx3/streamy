// The Page panel's Background and Cards sections (docs/glass-spec.md 4).
import type { Json } from '@streamy/types';
import { Ban, ImagePlus } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { BackgroundInfo, Config } from '../api/types.js';
import {
  BG_DEFAULTS,
  GLASS_DEFAULTS,
  chooseBackground,
  chooseCards,
  effectiveLook,
  lookScope,
  moveLook,
  setLook,
  type Cards,
  type LookScope,
} from '../model/look.js';
import type { Command } from '../model/ops.js';
import { useClient, useEditor, useEditorStore, type Focus } from '../store/context.js';
import { resolvePage } from '../store/store.js';
import { Row, Section, Segmented, Slider } from './controls.js';
import { TONE_INK, toneVar } from './tones.js';

/** Fired after an upload so every background list reloads. */
const BACKGROUNDS_CHANGED = 'streamy:backgrounds';

/** Run a command; consecutive edits of one slider merge into a single undo step. */
function useRun(): (cmd: Command | null, coalesce?: string) => void {
  const run = useEditor((s) => s.run);
  return (cmd, coalesce) => run(cmd && coalesce ? { ...cmd, coalesce } : cmd);
}

/** The background list, refreshed after an upload. */
export function useBackgrounds(): {
  list: readonly BackgroundInfo[];
  reload: () => void;
} {
  const client = useClient();
  const [list, setList] = useState<readonly BackgroundInfo[]>([]);
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    client
      .getBackgrounds()
      .then((l) => live && setList(l))
      .catch((e: unknown) => console.warn('streamy: backgrounds failed', { error: String(e) }));
    return () => {
      live = false;
    };
  }, [client, n]);
  return { list, reload: useCallback(() => setN((x) => x + 1), []) };
}

/** Upload an image file and make it the background of the selected page (or its profile). */
export function useUploadBackground(): (file: File) => Promise<void> {
  const client = useClient();
  const store = useEditorStore();
  return async (file) => {
    const { toast } = store.getState();
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
      toast('error', 'Backgrounds are PNG, JPEG or WebP images.');
      return;
    }
    if (file.size > 12 * 1024 * 1024) {
      toast('error', 'That image is over 12 MB.');
      return;
    }
    try {
      const { ref } = await client.uploadBackground(file, file.name);
      const st = store.getState();
      const r = resolvePage(st.doc, st.selection);
      if (st.doc && r) st.run(chooseBackground(st.doc, r, lookScope(st.doc, r), ref));
      window.dispatchEvent(new Event(BACKGROUNDS_CHANGED));
    } catch (e) {
      toast('error', `Upload failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
}

function Thumb(props: {
  label: string;
  active: boolean;
  onClick: () => void;
  src?: string;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={props.active}
      aria-label={props.label}
      title={props.label}
      className={`bg-thumb ${props.active ? 'active' : ''} ${props.src ? '' : 'empty'}`}
      onClick={props.onClick}
    >
      {props.src ? <img src={props.src} alt="" width={56} height={56} draggable={false} /> : null}
      {props.children}
    </button>
  );
}

export function BackgroundSection({ doc, f }: { doc: Config; f: Focus }) {
  const client = useClient();
  const run = useRun();
  const upload = useUploadBackground();
  const { list, reload } = useBackgrounds();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    window.addEventListener(BACKGROUNDS_CHANGED, reload);
    return () => window.removeEventListener(BACKGROUNDS_CHANGED, reload);
  }, [reload]);
  const r = f.ref;
  const scope = lookScope(doc, r);
  const look = effectiveLook(doc, r);
  const bg = look.background;
  const image = bg?.image;
  const known = list.some((b) => b.ref === image);
  const shown: readonly BackgroundInfo[] =
    image && !known && list.length > 0
      ? [...list, { ref: image, name: image.replace(/^file:backgrounds\//, ''), kind: 'file' }]
      : list;
  return (
    <Section
      title="Background"
      testId="background-section"
      aside={
        <Segmented<LookScope>
          label="Look applies to"
          size="sm"
          value={scope}
          onChange={(v) => v !== scope && run(moveLook(doc, r, v))}
          options={[
            { value: 'page', label: 'This page' },
            { value: 'profile', label: 'Whole profile' },
          ]}
        />
      }
    >
      <div className="bg-grid" role="radiogroup" aria-label="Background image">
        <Thumb
          label="No background"
          active={!image}
          onClick={() => run(chooseBackground(doc, r, scope, null))}
        >
          <Ban size={18} aria-hidden="true" />
          <span>None</span>
        </Thumb>
        {shown.map((b) => (
          <Thumb
            key={b.ref}
            label={b.name}
            active={b.ref === image}
            src={client.backgroundThumbUrl(b.ref, 56)}
            onClick={() => run(chooseBackground(doc, r, scope, b.ref))}
          />
        ))}
      </div>
      <div className="bg-actions">
        <button className="btn" type="button" onClick={() => input.current?.click()}>
          <ImagePlus size={16} /> Upload image
        </button>
        <span className="note">or drop one on the device</span>
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          hidden
          data-testid="bg-file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void upload(file);
          }}
        />
      </div>
      {bg ? (
        <>
          <Row label="Darken">
            {(id) => (
              <Slider
                id={id}
                aria-label="Darken"
                value={bg.dim ?? BG_DEFAULTS.dim}
                min={0}
                max={100}
                step={1}
                unit="%"
                onChange={(v) =>
                  run(
                    setLook(doc, r, scope, ['background', 'dim'], v, 'Darken background'),
                    'bg.dim',
                  )
                }
              />
            )}
          </Row>
          <Row label="Blur">
            {(id) => (
              <Slider
                id={id}
                aria-label="Background blur"
                value={bg.blur ?? BG_DEFAULTS.blur}
                min={0}
                max={40}
                step={1}
                unit=" px"
                onChange={(v) =>
                  run(
                    setLook(
                      doc,
                      r,
                      scope,
                      ['background', 'blur'],
                      v || undefined,
                      'Blur background',
                    ),
                    'bg.blur',
                  )
                }
              />
            )}
          </Row>
        </>
      ) : (
        <p className="note">Pick a photo or a built-in: keys can then be frosted glass over it.</p>
      )}
    </Section>
  );
}

function TintDots(props: { value: string; onChange: (v: string) => void }) {
  const catalog = useEditor((s) => s.catalog);
  const tones = catalog?.tones.length ? catalog.tones.map((t) => t.id) : Object.keys(TONE_INK);
  return (
    <div className="dots" role="radiogroup" aria-label="Glass tint">
      <button
        type="button"
        role="radio"
        aria-checked={props.value === 'auto'}
        className={`tint-auto ${props.value === 'auto' ? 'active' : ''}`}
        title="From the photo under each card"
        onClick={() => props.onChange('auto')}
      >
        Auto
      </button>
      {tones.map((t) => (
        <button
          key={t}
          type="button"
          role="radio"
          aria-checked={props.value === t}
          aria-label={t}
          title={t}
          className={`dot-btn ${props.value === t ? 'active' : ''}`}
          style={{ ['--c' as string]: toneVar(t) }}
          onClick={() => props.onChange(t)}
        />
      ))}
    </div>
  );
}

export function CardsSection({ doc, f }: { doc: Config; f: Focus }) {
  const run = useRun();
  const r = f.ref;
  const scope = lookScope(doc, r);
  const look = effectiveLook(doc, r);
  const g = look.glass;
  const glassSet = (field: string, v: Json | undefined, label: string): void =>
    run(setLook(doc, r, scope, ['glass', field], v, label), `glass.${field}`);
  return (
    <Section title="Cards" testId="cards-section">
      <Segmented<Cards>
        label="Card style"
        stretch
        value={look.cards}
        onChange={(v) => run(chooseCards(doc, r, scope, v))}
        options={[
          { value: 'glass', label: 'Glass', title: 'Frosted glass over the background' },
          { value: 'solid', label: 'Solid', title: 'Each key keeps its own plate' },
          { value: 'none', label: 'None', title: 'Content straight on the background' },
        ]}
      />
      {look.cards === 'glass' ? (
        <>
          <Row label="Blur">
            {(id) => (
              <Slider
                id={id}
                aria-label="Glass blur"
                value={g.blur ?? GLASS_DEFAULTS.blur}
                min={0}
                max={40}
                step={1}
                unit=" px"
                onChange={(v) =>
                  glassSet('blur', v === GLASS_DEFAULTS.blur ? undefined : v, 'Glass blur')
                }
              />
            )}
          </Row>
          <Row label="Transparency">
            {(id) => (
              <Slider
                id={id}
                aria-label="Glass transparency"
                value={100 - (g.opacity ?? GLASS_DEFAULTS.opacity)}
                min={0}
                max={100}
                step={1}
                unit="%"
                onChange={(v) =>
                  glassSet(
                    'opacity',
                    100 - v === GLASS_DEFAULTS.opacity ? undefined : 100 - v,
                    'Glass transparency',
                  )
                }
              />
            )}
          </Row>
          <Row label="Tint">
            {() => (
              <TintDots
                value={g.tint ?? 'auto'}
                onChange={(v) => glassSet('tint', v === 'auto' ? undefined : v, 'Glass tint')}
              />
            )}
          </Row>
        </>
      ) : null}
      {look.cards !== 'solid' && !look.background ? (
        <p className="note">Without a background, glass shows as tinted plates.</p>
      ) : null}
    </Section>
  );
}
