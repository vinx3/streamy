// The Packs gallery and the pack palette groups against the in-memory daemon.
import { afterEach, describe, expect, it } from '@jest/globals';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App.js';
import { FAKE_PACKS, FakeClient } from '../src/api/fake.js';
import type { PackInfo } from '../src/api/types.js';
import {
  describePackKey,
  filterPacks,
  followsText,
  keyFromPreset,
  packCategories,
  packState,
  prettyChord,
} from '../src/model/packs.js';
import { createEditorStore } from '../src/store/store.js';

afterEach(cleanup);

async function mount() {
  const client = new FakeClient();
  const store = createEditorStore(client);
  render(<App store={store} client={client} />);
  await waitFor(() => expect(store.getState().phase).toBe('ready'));
  return { client, store };
}

async function openGallery(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: /Packs/ }));
  const panel = await screen.findByTestId('packs-panel');
  await within(panel).findByTestId('pack-slack');
  return panel;
}

describe('pack model', () => {
  const slack = FAKE_PACKS[0] as PackInfo;

  it('filters by category and search, and lists only present categories', () => {
    expect(packCategories(FAKE_PACKS)).toEqual(['all', 'communication', 'media', 'productivity']);
    expect(filterPacks(FAKE_PACKS, 'media', '').map((p) => p.id)).toEqual(['spotify']);
    expect(filterPacks(FAKE_PACKS, 'all', 'agenda').map((p) => p.id)).toEqual([]);
    expect(filterPacks(FAKE_PACKS, 'all', 'events').map((p) => p.id)).toEqual(['google-calendar']);
    expect(filterPacks(FAKE_PACKS, 'all', 'slack').map((p) => p.id)).toEqual(['slack']);
  });

  it('works out each card state', () => {
    expect(packState(slack, null)).toBe('ready');
    expect(packState({ ...slack, error: 'bad' }, null)).toBe('error');
    expect(packState({ ...slack, installable: false }, null)).toBe('blocked');
    const doc = new FakeClient().config;
    expect(packState({ ...slack, installedAs: 'desk' }, doc)).toBe('added');
    // a profile that was deleted since: offer "Add" again
    expect(packState({ ...slack, installedAs: 'gone' }, doc)).toBe('ready');
  });

  it('names followed apps and pretty-prints chords', () => {
    expect(followsText(slack)).toBe('Slack');
    expect(
      followsText({
        ...slack,
        follows: [
          { bundleId: 'a', name: 'Chrome' },
          { bundleId: 'b', name: 'Safari' },
          { bundleId: 'c', name: 'Arc' },
        ],
      }),
    ).toBe('Chrome, Safari and Arc');
    expect(followsText({ ...slack, follows: [] })).toBeUndefined();
    expect(prettyChord('cmd+shift+a')).toBe('⌘⇧A');
    expect(prettyChord('cmd+leftbracket')).toBe('⌘[');
    expect(prettyChord('shift+escape')).toBe('⇧Esc');
    expect(describePackKey({ id: 'k', do: 'core.url', with: { url: 'https://meet.new' } })).toBe(
      'Opens meet.new',
    );
  });

  it('a preset key gets a fresh id and a 1 x 1 place', () => {
    const doc = new FakeClient().config;
    const key = keyFromPreset(
      doc,
      { pi: 0, gi: 0 },
      { id: 'clock', span: [3, 1], tile: 'calendar.event', with: { index: 0 } },
      [2, 2],
    );
    expect(key.at).toEqual([2, 2]);
    expect(key.span).toBeUndefined();
    expect(key.id).not.toBe('clock');
    expect(key.tile).toBe('calendar.event');
  });
});

describe('packs gallery', () => {
  it('shows ready, blocked and plugin packs with their details', async () => {
    await mount();
    const panel = await openGallery();
    const slack = within(panel).getByTestId('pack-slack');
    expect(slack.textContent).toContain('follows Slack');
    expect(slack.textContent).toContain('3 × 2');
    expect(slack.textContent).toContain('3 keys');
    expect(within(slack).getByRole('switch').getAttribute('aria-checked')).toBe('true');
    const spotify = within(panel).getByTestId('pack-spotify');
    expect(spotify.textContent).toContain('Spotify is not installed');
    expect(within(spotify).queryByRole('button', { name: /Add to deck/ })).toBeNull();
    const cal = within(panel).getByTestId('pack-google-calendar');
    expect(within(cal).queryByRole('switch', { name: /Show automatically/ })).toBeNull();
    expect(within(cal).getByRole('switch', { name: /Add a key to open it on Desk/ })).toBeTruthy();
    expect(within(cal).getByRole('button', { name: /Add to deck/ })).toBeTruthy();
  });

  it('category chips and search filter the cards', async () => {
    await mount();
    const panel = await openGallery();
    fireEvent.click(within(panel).getByRole('radio', { name: 'Media' }));
    expect(within(panel).queryByTestId('pack-slack')).toBeNull();
    expect(within(panel).getByTestId('pack-spotify')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('radio', { name: 'All' }));
    fireEvent.change(within(panel).getByLabelText('Search packs'), {
      target: { value: 'nothing-like-this' },
    });
    expect(within(panel).getByText(/No pack matches/)).toBeTruthy();
  });

  it('Add to deck installs, selects the new profile and turns into "Added"', async () => {
    const { client, store } = await mount();
    const panel = await openGallery();
    const slack = within(panel).getByTestId('pack-slack');
    await act(async () => {
      fireEvent.click(within(slack).getByRole('button', { name: /Add to deck/ }));
    });
    await waitFor(() => expect(store.getState().selection?.profile).toBe('slack'));
    expect(client.calls.find((c) => c.method === 'installPack')?.body).toEqual({
      id: 'slack',
      baseRev: 1,
      followApp: true,
      addShortcut: false,
    });
    expect(client.config.profiles.find((p) => p.id === 'slack')?.when).toEqual([
      { app: 'com.tinyspeck.slackmacgap' },
    ]);
    await waitFor(() =>
      expect(within(screen.getByTestId('pack-slack')).getByText('Added')).toBeTruthy(),
    );
    fireEvent.click(within(screen.getByTestId('pack-slack')).getByRole('button', { name: /Open/ }));
    expect(await screen.findByTestId('page-inspector')).toBeTruthy();
  });

  it('a pack that follows no app offers a launcher key; the toast says where it went', async () => {
    const { client, store } = await mount();
    client.editOnDisk((c) => {
      c.profiles[0]!.pages[0]!.keys = c.profiles[0]!.pages[0]!.keys.filter((k) => k.id !== 'more');
    });
    await waitFor(() => expect(store.getState().rev).toBe(client.rev));
    const panel = await openGallery();
    const cal = within(panel).getByTestId('pack-google-calendar');
    const sw = within(cal).getByRole('switch', { name: /Add a key to open it on/ });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      fireEvent.click(within(cal).getByRole('button', { name: /Add to deck/ }));
    });
    await waitFor(() => expect(store.getState().selection?.profile).toBe('google-calendar'));
    const key = client.config.profiles[0]?.pages[0]?.keys.find(
      (k) => k.id === 'open-google-calendar',
    );
    expect(key).toMatchObject({
      at: [2, 2],
      do: 'core.nav',
      with: { profile: 'google-calendar', page: 'agenda' },
    });
    expect(
      store
        .getState()
        .toasts.map((t) => t.text)
        .join(' '),
    ).toMatch(/A key that opens it is on .*column 3, row 3/);
  });

  it('with no free cell the pack is still added and the toast gives the note', async () => {
    const { client, store } = await mount();
    const panel = await openGallery();
    const cal = within(panel).getByTestId('pack-google-calendar');
    await act(async () => {
      fireEvent.click(within(cal).getByRole('button', { name: /Add to deck/ }));
    });
    await waitFor(() =>
      expect(client.config.profiles.some((p) => p.id === 'google-calendar')).toBe(true),
    );
    await waitFor(() =>
      expect(
        store
          .getState()
          .toasts.map((t) => t.text)
          .join(' '),
      ).toMatch(/No free cell/),
    );
  });

  it('turning the follow switch off offers the launcher key instead', async () => {
    await mount();
    const panel = await openGallery();
    const slack = within(panel).getByTestId('pack-slack');
    expect(within(slack).queryByRole('switch', { name: /Add a key/ })).toBeNull();
    fireEvent.click(within(slack).getByRole('switch', { name: /Show automatically/ }));
    expect(within(slack).getByRole('switch', { name: /Add a key/ })).toBeTruthy();
  });

  it('the follow switch off installs without the app rule', async () => {
    const { client } = await mount();
    const panel = await openGallery();
    const slack = within(panel).getByTestId('pack-slack');
    fireEvent.click(within(slack).getByRole('switch', { name: /Show automatically/ }));
    await act(async () => {
      fireEvent.click(within(slack).getByRole('button', { name: /Add to deck/ }));
    });
    await waitFor(() => expect(client.config.profiles.some((p) => p.id === 'slack')).toBe(true));
    expect(client.config.profiles.find((p) => p.id === 'slack')?.when).toBeUndefined();
  });

  it('a stale rev reloads and asks to try again', async () => {
    const { client, store } = await mount();
    // the file changed on disk and the store has not heard of it yet
    client.rev += 1;
    await act(async () => {
      expect(await store.getState().installPack('slack', true)).toBeNull();
    });
    expect(store.getState().rev).toBe(client.rev);
    expect(store.getState().toasts.map((t) => t.text)).toContain(
      'The file changed on disk; reloaded. Add the pack again.',
    );
    expect(client.config.profiles.some((p) => p.id === 'slack')).toBe(false);
  });
});

describe('pack palette groups', () => {
  it('lists each pack as a collapsed group of draggable keys under Actions', async () => {
    await mount();
    const group = screen.getByTestId('palette-pack-slack');
    expect(within(group).queryByTestId('palette-pack:slack/jump')).toBeNull();
    fireEvent.click(within(group).getByRole('button', { name: /Slack/ }));
    const card = within(group).getByTestId('palette-pack:slack/jump');
    expect(card.textContent).toContain('Jump to');
    expect(card.textContent).toContain('⌘K');
    // searching opens matching groups
    fireEvent.change(screen.getByLabelText('Search palette'), { target: { value: 'threads' } });
    expect(screen.getByTestId('palette-pack:slack/threads')).toBeTruthy();
    // widgets tab has no pack groups
    fireEvent.change(screen.getByLabelText('Search palette'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('radio', { name: /Widgets/ }));
    expect(screen.queryByTestId('palette-pack-slack')).toBeNull();
  });
});
