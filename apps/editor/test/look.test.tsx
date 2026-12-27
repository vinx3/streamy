// The Page panel's Background and Cards controls and the ops they emit (docs/glass-spec.md 4).
import { afterEach, describe, expect, it } from '@jest/globals';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App.js';
import { FAKE_CONFIG, FakeClient } from '../src/api/fake.js';
import type { Config } from '../src/api/types.js';
import {
  chooseBackground,
  chooseCards,
  costText,
  effectiveLook,
  lookScope,
  moveLook,
} from '../src/model/look.js';
import { applyOps } from '../src/model/ops.js';
import { createEditorStore } from '../src/store/store.js';

afterEach(cleanup);

const R = { pi: 0, gi: 0 };
const withLook = (profile: object, page: object): Config => {
  const c = structuredClone(FAKE_CONFIG);
  const p = c.profiles[0];
  if (!p || !p.pages[0]) throw new Error('fake config');
  Object.assign(p, profile);
  Object.assign(p.pages[0], page);
  return c;
};

describe('look ops', () => {
  it('writes to the page unless only the profile has a look', () => {
    expect(lookScope(FAKE_CONFIG, R)).toBe('page');
    expect(lookScope(withLook({ cards: 'glass' }, {}), R)).toBe('profile');
    expect(lookScope(withLook({ cards: 'glass' }, { cards: 'none' }), R)).toBe('page');
  });

  it('choosing a background keeps dim and blur; none removes it', () => {
    const doc = withLook({}, { background: { image: 'builtin:dusk', dim: 50 } });
    const cmd = chooseBackground(doc, R, 'page', 'builtin:ocean');
    expect(cmd?.ops).toEqual([
      {
        op: 'set',
        path: ['profiles', 0, 'pages', 0, 'background'],
        value: { image: 'builtin:ocean', dim: 50 },
      },
    ]);
    expect(chooseBackground(doc, R, 'page', null)?.ops).toEqual([
      { op: 'remove', path: ['profiles', 0, 'pages', 0, 'background'] },
    ]);
  });

  it('solid cards are the default and only written to override the profile', () => {
    const doc = withLook({}, { cards: 'glass' });
    expect(chooseCards(doc, R, 'page', 'solid')?.ops).toEqual([
      { op: 'remove', path: ['profiles', 0, 'pages', 0, 'cards'] },
    ]);
    const inherited = withLook({ cards: 'glass' }, { background: { image: 'builtin:dusk' } });
    expect(chooseCards(inherited, R, 'page', 'solid')?.ops).toEqual([
      { op: 'set', path: ['profiles', 0, 'pages', 0, 'cards'], value: 'solid' },
    ]);
  });

  it('moving the look to the profile and back is one undo step each way', () => {
    const doc = withLook(
      {},
      { background: { image: 'builtin:dusk' }, cards: 'glass', glass: { blur: 10 } },
    );
    const up = moveLook(doc, R, 'profile');
    if (!up) throw new Error('no command');
    const lifted = applyOps(doc, up.ops);
    const p = lifted.profiles[0];
    expect(p?.background).toEqual({ image: 'builtin:dusk' });
    expect(p?.cards).toBe('glass');
    expect(p?.glass).toEqual({ blur: 10 });
    expect(p?.pages[0]?.background).toBeUndefined();
    expect(lookScope(lifted, R)).toBe('profile');
    expect(effectiveLook(lifted, R)).toEqual(effectiveLook(doc, R));
    // undo restores the page-level look exactly
    expect(applyOps(lifted, up.inverse)).toEqual(doc);
    const down = moveLook(lifted, R, 'page');
    if (!down) throw new Error('no command');
    expect(applyOps(lifted, down.ops)).toEqual(doc);
  });

  it('formats the cost line', () => {
    expect(costText(317_440, 7_900)).toBe('310 KB · about 8 s first load');
    expect(costText(20_000, 600)).toBe('20 KB · under 1 s first load');
  });
});

async function mount() {
  const client = new FakeClient();
  const store = createEditorStore(client);
  const utils = render(<App store={store} client={client} />);
  await waitFor(() => expect(store.getState().phase).toBe('ready'));
  return { client, store, ...utils };
}

const homePage = (c: FakeClient) => c.config.profiles[0]?.pages[0];

describe('Background and Cards sections', () => {
  it('lists None, the built-ins and uploads; picking one saves it on the page', async () => {
    const { client } = await mount();
    const sec = await screen.findByTestId('background-section');
    await within(sec).findByRole('radio', { name: 'Dusk' });
    expect(
      within(sec).getByRole('radio', { name: 'No background' }).getAttribute('aria-checked'),
    ).toBe('true');
    fireEvent.click(within(sec).getByRole('radio', { name: 'Ocean' }));
    await waitFor(() => expect(homePage(client)?.background).toEqual({ image: 'builtin:ocean' }), {
      timeout: 2000,
    });
    expect(within(sec).getByRole('radio', { name: 'Ocean' }).getAttribute('aria-checked')).toBe(
      'true',
    );
    // darken and blur appear once a background is set
    fireEvent.change(within(sec).getByLabelText('Darken'), { target: { value: '60' } });
    await waitFor(() => expect(homePage(client)?.background?.dim).toBe(60), { timeout: 2000 });
    fireEvent.click(within(sec).getByRole('radio', { name: 'No background' }));
    await waitFor(() => expect(homePage(client)?.background).toBeUndefined(), { timeout: 2000 });
  });

  it('Glass shows blur, transparency and tint; they write glass tuning', async () => {
    const { client } = await mount();
    const cards = await screen.findByTestId('cards-section');
    expect(within(cards).queryByLabelText('Glass blur')).toBeNull();
    fireEvent.click(within(cards).getByRole('radio', { name: 'Glass' }));
    await waitFor(() => expect(homePage(client)?.cards).toBe('glass'), { timeout: 2000 });
    fireEvent.change(within(cards).getByLabelText('Glass transparency'), {
      target: { value: '30' },
    });
    fireEvent.change(within(cards).getByLabelText('Glass blur'), { target: { value: '24' } });
    fireEvent.click(within(cards).getByRole('radio', { name: 'amber' }));
    await waitFor(
      () => expect(homePage(client)?.glass).toEqual({ opacity: 70, blur: 24, tint: 'amber' }),
      { timeout: 2000 },
    );
    fireEvent.click(within(cards).getByRole('radio', { name: 'Auto' }));
    await waitFor(() => expect(homePage(client)?.glass?.tint).toBeUndefined(), { timeout: 2000 });
    fireEvent.click(within(cards).getByRole('radio', { name: 'Solid' }));
    await waitFor(() => expect(homePage(client)?.cards).toBeUndefined(), { timeout: 2000 });
  });

  it('"Whole profile" moves the look onto the profile', async () => {
    const { client } = await mount();
    const sec = await screen.findByTestId('background-section');
    fireEvent.click(await within(sec).findByRole('radio', { name: 'Ember' }));
    await waitFor(() => expect(homePage(client)?.background).toBeDefined(), { timeout: 2000 });
    fireEvent.click(within(sec).getByRole('radio', { name: 'Whole profile' }));
    await waitFor(
      () => expect(client.config.profiles[0]?.background).toEqual({ image: 'builtin:ember' }),
      { timeout: 2000 },
    );
    expect(homePage(client)?.background).toBeUndefined();
  });

  it('uploading an image stores it and makes it the background', async () => {
    const { client } = await mount();
    const input = (await screen.findByTestId('bg-file')) as HTMLInputElement;
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'My Coast.jpg', {
      type: 'image/jpeg',
    });
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });
    await waitFor(
      () =>
        expect(homePage(client)?.background).toEqual({ image: 'file:backgrounds/my-coast.jpg' }),
      { timeout: 2000 },
    );
    expect(client.calls.some((c) => c.method === 'uploadBackground')).toBe(true);
    const sec = screen.getByTestId('background-section');
    await within(sec).findByRole('radio', { name: 'my-coast' });
  });

  it('shows the cost of a background page under the device', async () => {
    const { client, store } = await mount();
    client.cost = {
      page: 'desk/home',
      assets: 20,
      assetBytes: 317_440,
      decodedBytes: 500_000,
      coldLoadMs: 7_900,
      background: 'ok',
    };
    await act(async () => {
      store
        .getState()
        .run(chooseBackground(store.getState().doc as Config, R, 'page', 'builtin:dusk'));
      client.emit({ type: 'status', data: await client.getStatus() });
    });
    expect((await screen.findByTestId('page-cost')).textContent).toBe(
      'Dusk background · 310 KB · about 8 s first load',
    );
  });
});
