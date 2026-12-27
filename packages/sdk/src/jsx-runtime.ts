/** `@streamy/sdk/jsx-runtime`: classic-free automatic JSX runtime for tile views (spec 4.5). */
import type { TileElement } from '@streamy/types';
import { Fragment, type TileChildren } from './elements.js';

export type { TileChild, TileChildren } from './elements.js';
export { Fragment };

// eslint-disable-next-line @typescript-eslint/no-namespace
export declare namespace JSX {
  type Element = TileElement;
  interface ElementChildrenAttribute {
    children: unknown;
  }
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface IntrinsicElements {}
}

export function jsx(type: (p: never) => TileElement, props: object, key?: string): TileElement {
  void key;
  return (type as (p: object) => TileElement)(props);
}
export const jsxs: typeof jsx = jsx;
export const jsxDEV: typeof jsx = jsx;
export type { TileChildren as Children };
