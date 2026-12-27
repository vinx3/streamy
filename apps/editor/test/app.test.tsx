// The whole app against the in-memory daemon: selection, inspector, label edit, keyboard.
import { afterEach, describe, expect, it } from '@jest/globals';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App.js';
import { FakeClient } from '../src/api/fake.js';
import { createEditorStore } from '../src/store/store.js';

afterEach(cleanup);

async function mount() {
  const client = new FakeClient();
  const store = createEditorStore(client);
  const utils = render(<App store={store} client={client} />);
  await waitFor(() => expect(store.getState().phase).toBe('ready'));
  return { client, store, ...utils };
}

const savedLabel = (c: FakeClient, i: number): string | undefined =>
  c.config.profiles[0]?.pages[0]?.keys[i]?.face?.label;

describe('editor app', () => {
  it('shows the page tree, palette and page inspector after load', async () => {
    await mount();
    expect(screen.getByTestId('palette-core.hotkey')).toBeTruthy();
    expect(screen.getByTestId('page-inspector')).toBeTruthy();
    expect(screen.getByTestId('save').textContent).toMatch(/Saved/);
    fireEvent.click(screen.getByRole('button', { name: /Pages/ }));
    expect(screen.getByTestId('pages-panel')).toBeTruthy();
    expect(screen.getByTestId('page-desk-home')).toBeTruthy();
  });

  it('selecting a key shows its inspector; editing the label saves it', async () => {
    const { client } = await mount();
    fireEvent.click(screen.getByTestId('key-log'));
    const insp = await screen.findByTestId('key-inspector');
    expect(insp.textContent).toContain('Log time');
    expect(insp.textContent).toContain('Shell command');
    fireEvent.click(screen.getByRole('radio', { name: 'Face' }));
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Stamp' } });
    expect(screen.getByTestId('save').textContent).toMatch(/Unsaved|Saving/);
    await waitFor(() => expect(savedLabel(client, 6)).toBe('Stamp'), { timeout: 2000 });
    await waitFor(() => expect(screen.getByTestId('save').textContent).toMatch(/Saved/));
  });

  it('clicking an empty cell offers "add key here"', async () => {
    const { store } = await mount();
    await act(async () => {
      store.getState().select({ profile: 'desk', page: 'tools', cell: null });
    });
    fireEvent.click(screen.getByTestId('cell-2-2'));
    const cell = await screen.findByTestId('cell-inspector');
    fireEvent.click(within(cell).getByText('Hotkey'));
    expect(store.getState().doc?.profiles[0]?.pages[1]?.keys).toHaveLength(3);
    expect(await screen.findByTestId('key-inspector')).toBeTruthy();
  });

  it('the selected key shows a size badge; the Width stepper sets span', async () => {
    const { client, store } = await mount();
    await act(async () => {
      store.getState().select({ profile: 'desk', page: 'tools', cell: null });
    });
    fireEvent.click(screen.getByTestId('key-spotlight'));
    expect(screen.getByTestId('size-badge').textContent).toBe('1×1');
    fireEvent.click(screen.getByLabelText('More width'));
    expect(screen.getByTestId('size-badge').textContent).toBe('2×1');
    await waitFor(
      () => expect(client.config.profiles[0]?.pages[1]?.keys[0]?.span).toEqual([2, 1]),
      { timeout: 2000 },
    );
    fireEvent.click(screen.getByLabelText('Less width'));
    expect(store.getState().doc?.profiles[0]?.pages[1]?.keys[0]?.span).toBeUndefined();
  });

  it('the key menu duplicates, clears the face and deletes', async () => {
    const { store } = await mount();
    await act(async () => {
      store.getState().select({ profile: 'desk', page: 'tools', cell: null });
    });
    fireEvent.click(screen.getByTestId('key-spotlight'));
    fireEvent.click(screen.getByLabelText('Key menu'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Clear face/ }));
    expect(store.getState().doc?.profiles[0]?.pages[1]?.keys[0]?.face).toBeUndefined();
    fireEvent.click(screen.getByLabelText('Key menu'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Duplicate/ }));
    expect(store.getState().doc?.profiles[0]?.pages[1]?.keys).toHaveLength(3);
    fireEvent.click(screen.getByLabelText('Key menu'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete/ }));
    expect(store.getState().doc?.profiles[0]?.pages[1]?.keys).toHaveLength(2);
  });

  it('a nav key edits as one control: Go to page | Back | Home plus a page picker', async () => {
    const { client } = await mount();
    fireEvent.click(screen.getByTestId('key-more'));
    fireEvent.click(screen.getByRole('radio', { name: 'Content' }));
    expect(screen.getByTestId('nav-control')).toBeTruthy();
    expect(screen.queryByLabelText('Profile')).toBeNull();
    fireEvent.click(screen.getByTestId('page-picker'));
    fireEvent.click(screen.getByTestId('pick-code-main'));
    await waitFor(
      () =>
        expect(client.config.profiles[0]?.pages[0]?.keys[8]?.with).toEqual({
          profile: 'code',
          page: 'main',
        }),
      { timeout: 2000 },
    );
    // the face is custom ("More"), so the title is offered rather than forced
    expect(screen.getByTestId('use-page-face').textContent).toContain('VS Code');
    fireEvent.click(screen.getByRole('radio', { name: 'Back' }));
    await waitFor(
      () => expect(client.config.profiles[0]?.pages[0]?.keys[8]?.with).toEqual({ back: true }),
      { timeout: 2000 },
    );
  });

  it('an empty cell offers "Link to a page", which opens the page picker', async () => {
    const { store } = await mount();
    await act(async () => {
      store.getState().select({ profile: 'desk', page: 'tools', cell: null });
    });
    fireEvent.click(screen.getByTestId('cell-2-2'));
    fireEvent.click(await screen.findByTestId('link-to-page'));
    const keys = store.getState().doc?.profiles[0]?.pages[1]?.keys ?? [];
    expect(keys.at(-1)).toMatchObject({ do: 'core.nav', at: [2, 2] });
    expect(await screen.findByRole('listbox', { name: 'Pages' })).toBeTruthy();
  });

  it('warns when nothing opens a page or there is no way back, with fixes', async () => {
    const { client, store } = await mount();
    await act(async () => {
      client.editOnDisk((c) => {
        c.profiles.push({
          id: 'calendar',
          name: 'Calendar',
          grid: [3, 3],
          pages: [{ id: 'agenda', title: 'Agenda', keys: [] }],
        });
      });
    });
    await waitFor(() => expect(store.getState().doc?.profiles).toHaveLength(3));
    await act(async () => {
      store.getState().select({ profile: 'calendar', page: 'agenda', cell: null });
    });
    expect(screen.getByTestId('notice-unreachable').textContent).toContain('Add a key on Desk');
    fireEvent.click(within(screen.getByTestId('notice-no-way-back')).getByText('Add a Back key'));
    expect(store.getState().doc?.profiles[2]?.pages[0]?.keys[0]).toMatchObject({
      do: 'core.nav',
      with: { back: true },
    });
    expect(screen.queryByTestId('notice-no-way-back')).toBeNull();
  });

  it('the Actions palette starts with a Navigation group linking other profiles', async () => {
    await mount();
    const nav = screen.getByTestId('palette-nav');
    expect(within(nav).getByText('Go to page…')).toBeTruthy();
    expect(within(nav).getByText('Open Code')).toBeTruthy();
  });

  it('keyboard: arrows move the selection, Backspace deletes, Cmd-Z undoes', async () => {
    const { store } = await mount();
    fireEvent.click(screen.getByTestId('key-editor'));
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(store.getState().selection?.cell).toEqual([1, 0]);
    fireEvent.keyDown(window, { key: 'Backspace' });
    expect(store.getState().doc?.profiles[0]?.pages[0]?.keys.map((k) => k.id)).not.toContain(
      'terminal',
    );
    fireEvent.keyDown(window, { key: 'z', metaKey: true });
    expect(store.getState().doc?.profiles[0]?.pages[0]?.keys.map((k) => k.id)).toContain(
      'terminal',
    );
  });

  it('the YAML tab shows the file and rejects an invalid edit inline', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button', { name: /Tools/ }));
    fireEvent.click(screen.getByRole('tab', { name: /YAML/ }));
    const area = screen.getByLabelText('streamy.yaml') as HTMLTextAreaElement;
    expect(area.value).toContain('"profiles"');
    fireEvent.change(area, { target: { value: '{ "broken": ' } });
    fireEvent.click(screen.getByText('Apply'));
    const errs = await screen.findByTestId('yaml-errors');
    expect(errs.textContent).toMatch(/JSON|Unexpected|syntax/i);
  });

  it('the Device section points the swipe up at a page and toggles the home gesture', async () => {
    const { client, store } = await mount();
    const insp = screen.getByTestId('page-inspector');
    const pick = within(insp).getByLabelText('Swipe up from the bottom edge') as HTMLSelectElement;
    expect(pick.value).toBe('');
    const code = [...pick.options].find((o) => o.textContent === 'VS Code');
    expect(code).toBeTruthy();
    fireEvent.change(pick, { target: { value: code?.value } });
    expect(store.getState().doc?.device.gestures?.swipeUp).toEqual({
      profile: 'code',
      page: 'main',
    });
    // the fake deck runs 0.1.0, which cannot report the swipe
    expect(within(insp).getByTestId('swipe-up-firmware').textContent).toContain('0.1.3');
    await waitFor(
      () =>
        expect(client.config.device.gestures?.swipeUp).toEqual({
          profile: 'code',
          page: 'main',
        }),
      { timeout: 2000 },
    );
    fireEvent.click(
      within(insp).getByRole('switch', { name: 'Swipe down from the top edge goes home' }),
    );
    expect(store.getState().doc?.device.gestures?.home).toBe('off');
    fireEvent.change(pick, { target: { value: '' } });
    expect(store.getState().doc?.device.gestures?.swipeUp).toBeUndefined();
    expect(store.getState().doc?.device.gestures?.home).toBe('off');
  });
});
