// Packs end to end (docs/packs-spec.md section 6): the gallery adds the Slack pack, which lands
// in the saved YAML with a `when` rule, and the device picture shows its keys.
// `STREAMY_DOC_SHOTS=1` also writes docs/img/editor-packs.png.
import { join } from 'node:path';
import { REPO } from './daemon.js';
import { expect, test } from './fixtures.js';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  // FakeMac reports these as installed; Spotify is left out on purpose.
  const raw = process.env['STREAMY_E2E'];
  if (!raw) throw new Error('STREAMY_E2E missing');
  const info = JSON.parse(raw) as { url: string; token: string };
  const r = await fetch(`${info.url}/api/v1/test/apps`, {
    method: 'POST',
    headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      apps: [
        { bundleId: 'com.tinyspeck.slackmacgap', name: 'Slack' },
        { bundleId: 'com.microsoft.VSCode', name: 'Visual Studio Code' },
        { bundleId: 'com.google.Chrome', name: 'Google Chrome' },
        { bundleId: 'com.apple.Safari', name: 'Safari' },
      ],
    }),
  });
  if (!r.ok) throw new Error(`test/apps: ${r.status}`);
});

test('the Packs gallery lists the packs with their states', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Packs', exact: true }).click();
  const panel = page.getByTestId('packs-panel');
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('pack-slack')).toContainText('follows Slack');
  await expect(page.getByTestId('pack-spotify')).toContainText('not installed');
  await expect(page.getByTestId('pack-add-spotify')).toHaveCount(0);
  // category filter and search
  await panel.getByRole('radio', { name: 'Media' }).click();
  await expect(page.getByTestId('pack-slack')).toHaveCount(0);
  await expect(page.getByTestId('pack-spotify')).toBeVisible();
  await panel.getByRole('radio', { name: 'All' }).click();
  await panel.getByLabel('Search packs').fill('code');
  await expect(page.getByTestId('pack-vscode')).toBeVisible();
  await expect(page.getByTestId('pack-slack')).toHaveCount(0);
  await panel.getByLabel('Search packs').fill('');
  const shot = page.getByTestId('pack-slack').locator('.pack-shot img');
  await expect.poll(() => shot.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(480);
});

test('adding the Slack pack creates a following profile and shows its keys', async ({
  page,
  daemon,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Packs', exact: true }).click();
  const card = page.getByTestId('pack-slack');
  await expect(card.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('pack-add-slack').click();
  await expect
    .poll(async () => (await daemon.config()).config?.profiles.map((p) => p.id))
    .toContain('slack');
  const cfg = await daemon.config();
  expect(cfg.yaml).toMatch(/# from pack slack\n {2}- id: slack\n/);
  expect(cfg.yaml).toContain('when: [ { app: com.tinyspeck.slackmacgap } ]');
  // the editor selects the new profile and the device picture shows its keys
  await expect(page.getByLabel('Page being edited')).toHaveValue('slack/main');
  const preview = page.getByTestId('preview');
  await expect.poll(() => preview.getAttribute('src')).toContain('profile=slack');
  await expect.poll(() => preview.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(480);
  await expect(page.getByTestId('key-jump')).toBeVisible();
  await expect(page.getByTestId('key-huddle-mute')).toBeVisible();
  await expect(card).toContainText('Added');
  if (process.env['STREAMY_DOC_SHOTS'] === '1') {
    await page
      .getByTestId('packs-panel')
      .locator('.pack-list')
      .evaluate((el) => {
        el.closest('.inspector-pane')?.scrollTo(0, 0);
      });
    await page.mouse.move(700, 880);
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(REPO, 'docs/img/editor-packs.png') });
  }
  await card.getByRole('button', { name: /Open/ }).click();
  await expect(page.getByTestId('page-inspector')).toBeVisible();
});

test('a single pack key drags from the palette onto the page', async ({ page, daemon }) => {
  await page.goto('/');
  await page.getByLabel('Page being edited').selectOption('desk/home');
  const group = page.getByTestId('palette-pack-slack');
  await group.getByRole('button', { name: /Slack/ }).click();
  const card = page.getByTestId('palette-pack:slack/jump');
  await expect(card).toBeVisible();
  const before = (await daemon.config()).config?.profiles[0]?.pages[0]?.keys.length ?? 0;
  // replace the key in the first cell with the pack's "Jump to" key
  const a = await card.boundingBox();
  const b = await page
    .getByTestId('cell-0-0')
    .or(page.getByTestId('key-0-0'))
    .first()
    .boundingBox();
  if (!a || !b) throw new Error('no boxes');
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 10, a.y + a.height / 2 + 4, { steps: 4 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 16 });
  await page.waitForTimeout(80);
  await page.mouse.up();
  await expect
    .poll(async () => (await daemon.config()).config?.profiles[0]?.pages[0]?.keys[0]?.do)
    .toBe('core.hotkey');
  const keys = (await daemon.config()).config?.profiles[0]?.pages[0]?.keys ?? [];
  expect(keys.length).toBe(before);
  expect(keys[0]?.face?.label).toBe('Jump to');
});

test('a pack that follows no app gets a key that opens it', async ({ page, daemon }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Packs', exact: true }).click();
  const card = page.getByTestId('pack-google-meet');
  await expect(card.getByRole('switch', { name: /Add a key to open it on/ })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await page.getByTestId('pack-add-google-meet').click();
  const toast = page.locator('.toast').filter({ hasText: /Added Meet/ });
  await expect(toast).toBeVisible();
  const text = (await toast.textContent()) ?? '';
  const cfg = await daemon.config();
  expect(cfg.config?.profiles.map((p) => p.id)).toContain('google-meet');
  if (/A key that opens it/.test(text)) {
    expect(cfg.yaml).toMatch(
      /- \{ id: open-google-meet, at: \[ \d, \d \], do: core\.nav, with: \{ profile: google-meet, page: call \}/,
    );
  } else {
    expect(text).toMatch(/No free cell/);
  }
});
