// Linking pages (editor discoverability): a page dragged from the Pages panel onto the device
// becomes a core.nav key that names the target's profile and page.
import { drag, expect, homeKeys, test } from './fixtures.js';

test.describe.configure({ mode: 'serial' });

test('dragging a page of another profile from the Pages panel creates a nav key', async ({
  page,
  daemon,
}) => {
  const before = await daemon.config();
  try {
    await page.goto('/');
    await page.getByRole('button', { name: 'Pages', exact: true }).click();
    // A second profile, made through the UI: "New profile" adds `profile` with page `main`.
    await page.getByRole('button', { name: 'New profile' }).click();
    await expect
      .poll(async () => (await daemon.config()).config?.profiles.length)
      .toBe((before.config?.profiles.length ?? 0) + 1);
    await page.getByLabel('Page being edited').selectOption('desk/home');
    await expect(page.getByTestId('pages-panel')).toBeVisible();

    const keys = homeKeys(await daemon.config());
    const free = [0, 1, 2]
      .flatMap((r) => [0, 1, 2].map((c) => [c, r] as const))
      .find(
        ([c, r]) =>
          !keys.some(
            (k) =>
              c >= k.at[0] &&
              c < k.at[0] + (k.span?.[0] ?? 1) &&
              r >= k.at[1] &&
              r < k.at[1] + (k.span?.[1] ?? 1),
          ),
      );
    if (!free) throw new Error('desk/home has no free cell');
    await drag(
      page,
      '[data-testid="page-link-profile-main"]',
      `[data-testid="cell-${free[0]}-${free[1]}"]`,
    );

    await expect
      .poll(async () =>
        homeKeys(await daemon.config()).find((k) => k.at[0] === free[0] && k.at[1] === free[1]),
      )
      .toMatchObject({ do: 'core.nav', with: { profile: 'profile', page: 'main' } });
    const yaml = (await daemon.config()).yaml;
    expect(yaml).toContain('do: core.nav');
    expect(yaml).toMatch(/profile: profile/);
    // The new key is selected and edits through the one nav control.
    await expect(page.getByTestId('nav-control')).toBeVisible();
    await expect(page.getByTestId('page-picker')).toContainText('New profile');
  } finally {
    expect(await daemon.putYaml(before.yaml)).toBe(200);
  }
});
