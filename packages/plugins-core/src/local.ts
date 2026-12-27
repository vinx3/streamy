/** Device-local lowering of `core.nav` and `core.brightness` (wire: `act`, section 1.6). */

/** `[1, pageId]` nav, `[2]` back, `[3]` home, `[4, delta]` brightness (delta in raw 0..255). */
export type LocalAction = readonly [1, number] | readonly [2] | readonly [3] | readonly [4, number];

/**
 * Map an action id and its params to a device-local action, or `undefined` when the action
 * cannot run on the device alone (`core.brightness { level }`, a nav to an unknown page).
 * `pageId` resolves a config page id (and the optional `profile` of `core.nav`) to its wire id.
 */
export function lowerLocalAction(
  action: string,
  params: Readonly<Record<string, unknown>>,
  pageId: (page: string, profile?: string) => number | undefined,
): LocalAction | undefined {
  if (action === 'core.nav') {
    if (params['back'] === true) return [2];
    if (params['home'] === true) return [3];
    const page = params['page'];
    if (typeof page === 'string') {
      const profile = params['profile'];
      const id = pageId(page, typeof profile === 'string' ? profile : undefined);
      return id === undefined ? undefined : [1, id];
    }
    return undefined;
  }
  if (action === 'core.brightness') {
    const step = params['step'];
    if (typeof step === 'number') return [4, Math.round(step * 2.55)];
    return undefined;
  }
  return undefined;
}
