import { AlertTriangle, ArrowRight, Check, Plus, Search, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { PackInfo } from '../api/types.js';
import {
  CATEGORY_ICON,
  CATEGORY_TITLE,
  filterPacks,
  followsText,
  packCategories,
  packState,
} from '../model/packs.js';
import { useClient, useEditor } from '../store/context.js';
import { Switch } from './controls.js';
import { toneVar } from './tones.js';

/** The Packs gallery (docs/packs-spec.md section 6), shown in the right pane. */
export function PacksPanel() {
  const client = useClient();
  const rev = useEditor((s) => s.rev);
  const [packs, setPacks] = useState<readonly PackInfo[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [category, setCategory] = useState('all');
  const [q, setQ] = useState('');

  useEffect(() => {
    let live = true;
    client
      .getPacks()
      .then((list) => {
        if (!live) return;
        setPacks(list);
        setFailed(null);
      })
      .catch((e: unknown) => {
        if (live) setFailed(e instanceof Error ? e.message : String(e));
      });
    return () => {
      live = false;
    };
  }, [client, rev]);

  const cats = useMemo(() => packCategories(packs ?? []), [packs]);
  const shown = useMemo(() => filterPacks(packs ?? [], category, q), [packs, category, q]);

  return (
    <div className="inspector packs" data-testid="packs-panel">
      <header className="insp-head">
        <div className="insp-text">
          <h2>Packs</h2>
          <p>
            Ready-made profiles for one app or one job. Adding one writes ordinary keys you can edit
            afterwards.
          </p>
        </div>
      </header>
      <div className="packs-filters">
        <div className="search">
          <Search size={16} aria-hidden="true" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search packs"
            aria-label="Search packs"
            spellCheck={false}
          />
          {q ? (
            <button className="icon-btn xs" onClick={() => setQ('')} aria-label="Clear search">
              <X size={14} />
            </button>
          ) : null}
        </div>
        <div className="cat-chips" role="radiogroup" aria-label="Category">
          {cats.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={category === c}
              className={`cat-chip ${category === c ? 'active' : ''}`}
              onClick={() => setCategory(c)}
            >
              {c === 'all' ? 'All' : (CATEGORY_TITLE[c] ?? c)}
            </button>
          ))}
        </div>
      </div>
      <div className="pack-list">
        {failed ? <p className="empty-note err-text">Packs could not be loaded: {failed}</p> : null}
        {!packs && !failed ? (
          <div className="skeleton-list" aria-hidden="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className="skeleton-card tall" />
            ))}
          </div>
        ) : null}
        {packs && shown.length === 0 ? (
          <p className="empty-note">
            No pack matches “{q}”{category !== 'all' ? ' here' : ''}.
          </p>
        ) : null}
        {shown.map((p) => (
          <PackCard key={p.id} pack={p} bust={rev} />
        ))}
      </div>
    </div>
  );
}

function PackIcon({ pack }: { pack: PackInfo }) {
  const client = useClient();
  const tone = pack.tone ?? 'neutral';
  const fallback = CATEGORY_ICON[pack.category] ?? 'lucide:package';
  const first = pack.iconFile
    ? client.packIconUrl(pack.id)
    : client.iconUrl(pack.icon.startsWith('file:') ? fallback : pack.icon, 20, tone);
  const [src, setSrc] = useState(first);
  useEffect(() => setSrc(first), [first]);
  return (
    <span className="chip pack-chip" style={{ ['--c' as string]: toneVar(tone) }}>
      <img
        src={src}
        width={20}
        height={20}
        alt=""
        onError={() => {
          const alt = client.iconUrl(fallback, 20, tone);
          if (src !== alt) setSrc(alt);
        }}
      />
    </span>
  );
}

function PackCard({ pack, bust }: { pack: PackInfo; bust: number }) {
  const client = useClient();
  const doc = useEditor((s) => s.doc);
  const install = useEditor((s) => s.installPack);
  const select = useEditor((s) => s.select);
  const setPanel = useEditor((s) => s.setPanel);
  const follows = followsText(pack);
  const [follow, setFollow] = useState(follows !== undefined);
  const [shortcut, setShortcut] = useState(true);
  const [busy, setBusy] = useState(false);
  // The page a launcher key would go to: the first page of the default (first) profile.
  const home = doc?.profiles[0];
  const homeName = home?.pages[0]?.title ?? home?.name ?? 'the first page';
  const offerShortcut = follows === undefined || !follow;
  const [shotOk, setShotOk] = useState(true);
  const state = packState(pack, doc);
  const grid = pack.grid ? `${pack.grid[0]} × ${pack.grid[1]}` : null;

  const onAdd = async (): Promise<void> => {
    setBusy(true);
    try {
      await install(pack.id, follow && follows !== undefined, offerShortcut && shortcut);
    } finally {
      setBusy(false);
    }
  };
  const onOpen = (): void => {
    const p = doc?.profiles.find((x) => x.id === pack.installedAs);
    const page = p?.pages[0];
    if (p && page) {
      select({ profile: p.id, page: page.id, cell: null });
      setPanel('page');
    }
  };

  return (
    <article className={`pack-card ${state}`} data-testid={`pack-${pack.id}`}>
      <div className="pack-top">
        <div className="pack-shot">
          {shotOk && !pack.error ? (
            <img
              src={client.packPreviewUrl(pack.id, bust)}
              alt={`${pack.name} pack preview`}
              width={112}
              height={112}
              loading="lazy"
              onError={() => setShotOk(false)}
            />
          ) : (
            <AlertTriangle size={20} aria-hidden="true" />
          )}
        </div>
        <div className="pack-info">
          <div className="pack-title">
            <PackIcon pack={pack} />
            <h3>{pack.name}</h3>
          </div>
          <p className="pack-desc">{pack.description}</p>
          <div className="pack-meta">
            {grid ? <span className="pack-tag">{grid}</span> : null}
            <span className="pack-tag">
              {pack.keyCount} key{pack.keyCount === 1 ? '' : 's'}
            </span>
            {pack.source === 'user' ? <span className="pack-tag">Yours</span> : null}
            {follows ? (
              <span className="follow-chip" title={`Shown while ${follows} is the frontmost app`}>
                <span className="dot on" /> follows {follows}
              </span>
            ) : null}
          </div>
        </div>
      </div>
      {state === 'error' ? (
        <p className="pack-reason err-text" title={pack.error}>
          {pack.error}
        </p>
      ) : null}
      {state === 'blocked' ? <p className="pack-reason">{pack.reason}</p> : null}
      {state === 'ready' ? (
        <div className="pack-actions">
          {follows ? (
            <label className="pack-follow">
              <Switch
                checked={follow}
                onChange={setFollow}
                label={`Show automatically when ${follows} is frontmost`}
              />
              <span>Show automatically when {follows} is frontmost</span>
            </label>
          ) : null}
          {offerShortcut ? (
            <label className="pack-follow">
              <Switch
                checked={shortcut}
                onChange={setShortcut}
                label={`Add a key to open it on ${homeName}`}
              />
              <span>Add a key to open it on {homeName}</span>
            </label>
          ) : null}
          <button
            className="btn primary"
            onClick={() => void onAdd()}
            disabled={busy}
            data-testid={`pack-add-${pack.id}`}
          >
            <Plus size={16} /> {busy ? 'Adding…' : 'Add to deck'}
          </button>
        </div>
      ) : null}
      {state === 'added' ? (
        <div className="pack-actions row-split">
          <span className="ok-text">
            <Check size={16} /> Added
          </span>
          <button className="btn sm" onClick={onOpen} data-testid={`pack-open-${pack.id}`}>
            Open <ArrowRight size={14} />
          </button>
        </div>
      ) : null}
    </article>
  );
}
