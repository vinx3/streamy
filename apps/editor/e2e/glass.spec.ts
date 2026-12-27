// Backgrounds and glass (docs/glass-spec.md 4, 5) against a real daemon (temp home, --fake-mac,
// no serial port). `STREAMY_DOC_SHOTS=1` also writes docs/img/editor-glass.png.
import { join } from 'node:path';
import { REPO } from './daemon.js';
import { expect, test } from './fixtures.js';

test.describe.configure({ mode: 'serial' });

test('a built-in background and glass cards change the saved YAML and the picture', async ({
  page,
  daemon,
}) => {
  await page.goto('/');
  await page.getByLabel('Page being edited').selectOption('desk/home');
  const preview = page.getByTestId('preview');
  await expect.poll(() => preview.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(480);
  const before = await preview.screenshot();
  const bg = page.getByTestId('background-section');
  await expect(bg).toBeVisible();
  await bg.getByRole('radio', { name: 'Dusk' }).click();
  await page.getByTestId('cards-section').getByRole('radio', { name: 'Glass' }).click();
  await expect.poll(async () => (await daemon.config()).yaml).toContain('builtin:dusk');
  const yaml = (await daemon.config()).yaml;
  expect(yaml).toMatch(/background:\s+(\{ ?)?image: builtin:dusk/);
  expect(yaml).toContain('cards: glass');
  await expect.poll(async () => Buffer.compare(await preview.screenshot(), before)).not.toBe(0);
  // the page now carries its background: the cost line under the device says what it costs
  await expect(page.getByTestId('page-cost')).toContainText(/Dusk background · \d+ KB/);
  await expect(page.getByTestId('save')).toContainText('Saved');

  if (process.env['STREAMY_DOC_SHOTS'] === '1') {
    await bg.evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await page.mouse.move(700, 880);
    await page.waitForTimeout(600);
    await page.screenshot({ path: join(REPO, 'docs/img/editor-glass.png') });
  }

  // back to the starter look for the specs that follow
  await page.getByTestId('cards-section').getByRole('radio', { name: 'Solid' }).click();
  await bg.getByRole('radio', { name: 'No background' }).click();
  await expect.poll(async () => (await daemon.config()).yaml).not.toContain('builtin:dusk');
  expect((await daemon.config()).yaml).not.toContain('cards:');
});
