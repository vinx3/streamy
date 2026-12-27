import { test as base, expect, type Page } from '@playwright/test';
import type { DaemonInfo } from './daemon.js';

interface KeyJson {
  at: [number, number];
  span?: [number, number];
  do?: string;
  tile?: string;
  face?: { label?: string; icon?: string };
  with?: Record<string, unknown>;
}
interface ConfigJson {
  rev: number;
  yaml: string;
  config: { profiles: { id: string; pages: { id: string; keys: KeyJson[] }[] }[] } | null;
}

export interface Daemon extends DaemonInfo {
  config(): Promise<ConfigJson>;
  /** Replace the whole file (a throwaway daemon: used to put things back after a test). */
  putYaml(yaml: string): Promise<number>;
}

function daemonInfo(): DaemonInfo {
  const raw = process.env['STREAMY_E2E'];
  if (!raw) throw new Error('STREAMY_E2E missing: run through playwright.config.ts');
  return JSON.parse(raw) as DaemonInfo;
}

export const test = base.extend<{ daemon: Daemon }>({
  // Playwright fixtures must destructure their dependencies; these have none.
  // eslint-disable-next-line no-empty-pattern
  baseURL: async ({}, use) => {
    await use(daemonInfo().url);
  },
  // eslint-disable-next-line no-empty-pattern
  daemon: async ({}, use) => {
    const info = daemonInfo();
    await use({
      ...info,
      async config() {
        const r = await fetch(`${info.url}/api/v1/config`, {
          headers: { authorization: `Bearer ${info.token}` },
        });
        return (await r.json()) as ConfigJson;
      },
      async putYaml(yaml) {
        const now = (await (
          await fetch(`${info.url}/api/v1/config`, {
            headers: { authorization: `Bearer ${info.token}` },
          })
        ).json()) as ConfigJson;
        const r = await fetch(`${info.url}/api/v1/config/yaml`, {
          method: 'PUT',
          headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ baseRev: now.rev, yaml }),
        });
        return r.status;
      },
    });
  },
});

export { expect };

/** Drag with real pointer moves, so dnd-kit's distance activation kicks in. */
export async function drag(page: Page, from: string, to: string): Promise<void> {
  // Palette cards may sit below the fold of their scrolling pane.
  await page.locator(from).scrollIntoViewIfNeeded();
  const a = await page.locator(from).boundingBox();
  const b = await page.locator(to).boundingBox();
  if (!a || !b) throw new Error(`no box for ${a ? to : from}`);
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 10, a.y + a.height / 2 + 4, { steps: 4 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 16 });
  await page.waitForTimeout(80);
  await page.mouse.up();
}

export const homeKeys = (c: ConfigJson): KeyJson[] => c.config?.profiles[0]?.pages[0]?.keys ?? [];
