// Spec 3.5 end to end against a real daemon (temp home, --fake-mac, no serial port).
import { drag, expect, homeKeys, test } from './fixtures.js';

test.describe.configure({ mode: 'serial' });

test('loads and shows the starter deck picture', async ({ page }) => {
  await page.goto('/');
  const preview = page.getByTestId('preview');
  await expect(preview).toBeVisible();
  await expect
    .poll(() => preview.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
    .toBe(480);
  await expect(page.getByLabel('Page being edited')).toHaveValue('desk/home');
  await expect(page.getByTestId('save')).toContainText('Saved');
  await page.getByRole('button', { name: 'Pages', exact: true }).click();
  await expect(page.getByTestId('page-desk-home')).toBeVisible();
});

test('selecting a key shows its inspector', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('key-0-0').click();
  const insp = page.getByTestId('key-inspector');
  await expect(insp).toBeVisible();
  await expect(insp).toContainText('Clock');
  await expect(insp.getByTestId('params-form')).toBeVisible();
});

test('changing a label changes the saved YAML and the picture', async ({ page, daemon }) => {
  await page.goto('/');
  const preview = page.getByTestId('preview');
  await expect.poll(() => preview.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(480);
  await page.getByTestId('key-1-0').click();
  const before = await preview.screenshot();
  const srcBefore = await preview.getAttribute('src');
  await page.getByRole('radio', { name: 'Face' }).click();
  await page.getByLabel('Label').fill('Deep work');
  await expect.poll(async () => (await daemon.config()).yaml).toContain('Deep work');
  expect(homeKeys(await daemon.config())[1]?.face?.label).toBe('Deep work');
  await expect.poll(() => preview.getAttribute('src')).not.toBe(srcBefore);
  await expect.poll(async () => Buffer.compare(await preview.screenshot(), before)).not.toBe(0);
  await expect(page.getByTestId('save')).toContainText('Saved');
});

test('dragging a palette action onto an empty cell creates a key; undo removes it', async ({
  page,
  daemon,
}) => {
  await page.goto('/');
  await expect(page.getByTestId('cell-1-2')).toBeVisible();
  const n = homeKeys(await daemon.config()).length;
  await drag(page, '[data-testid="palette-core.media"]', '[data-testid="cell-1-2"]');
  await expect(page.getByTestId('key-inspector')).toContainText('Media');
  await expect.poll(async () => homeKeys(await daemon.config()).length).toBe(n + 1);
  const added = homeKeys(await daemon.config()).find((k) => k.at[0] === 1 && k.at[1] === 2);
  expect(added?.do).toBe('core.media');

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(async () => homeKeys(await daemon.config()).length).toBe(n);
  expect(homeKeys(await daemon.config()).some((k) => k.at[0] === 1 && k.at[1] === 2)).toBe(false);
});

test('the YAML tab rejects an invalid edit with an inline error', async ({ page, daemon }) => {
  await page.goto('/');
  const rev = (await daemon.config()).rev;
  await page.getByRole('button', { name: /Tools/ }).click();
  await page.getByRole('tab', { name: /YAML/ }).click();
  const area = page.getByLabel('streamy.yaml');
  await expect(area).toHaveValue(/version: 1/);
  const text = await area.inputValue();
  await area.fill(text.replace('version: 1', 'version: 7'));
  await page.getByRole('button', { name: 'Apply' }).click();
  const errors = page.getByTestId('yaml-errors');
  await expect(errors).toBeVisible();
  await expect(errors).toContainText('version');
  expect((await daemon.config()).rev).toBe(rev);
  expect((await daemon.config()).yaml).toContain('version: 1');
});

test('resizing a key by its handle changes span in the saved YAML', async ({ page, daemon }) => {
  await page.goto('/');
  await page.getByTestId('key-0-2').click();
  await expect(page.getByTestId('size-badge')).toHaveText('1×1');
  const handle = await page.getByTestId('resize-handle').boundingBox();
  const target = await page.getByTestId('cell-1-2').boundingBox();
  if (!handle || !target) throw new Error('no handle or target');
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 10 });
  await expect(page.getByTestId('size-badge')).toHaveText('2×1');
  await page.mouse.up();
  await expect
    .poll(async () => homeKeys(await daemon.config()).find((k) => k.at[0] === 0 && k.at[1] === 2))
    .toMatchObject({ span: [2, 1] });
  expect((await daemon.config()).yaml).toMatch(/span: \[ ?2, 1 ?\]/);
});
