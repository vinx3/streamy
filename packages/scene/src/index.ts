// @streamy/scene: tile lowering, page compilation, diff -> patches (pure TS, browser-safe).
export { gridGeometry, STRIP_H } from './geometry.js';
export {
  compilePage,
  emptyRuns,
  bindAssets,
  pageAssetIds,
  faceHash,
  pageRev,
  PLATE_BUDGET,
} from './compile.js';
export type { CompileInput, CompileOutput, DevicePage } from './compile.js';
export {
  lowerToCaps,
  lowerKey,
  faceTile,
  textOf,
  resolvePlate,
  VALUE_PX,
  VALUE_LH,
} from './lower.js';
export type { InkRef, LoweredKey, LowerContext, PlatePlan } from './lower.js';
export { diffPage, pagePutMessage, pageUpdateMessage } from './diff.js';
export type { PageMessage } from './diff.js';
export { requestKey, placeholderId, hexOf } from './assets.js';
export type { AssetRef, AssetRequest } from './assets.js';
export { estimateWidth, fontCovers, strftimeAlphabet } from './text.js';
export type { Measure } from './text.js';
export { DEFAULT_THEME, INK_ON_SOLID } from './theme.js';
export type {
  BackdropRef,
  GlassLook,
  GridGeometry,
  InkRequest,
  KeyModel,
  PageModel,
  PlateRequest,
  Rect,
} from '../../render/src/model.js';
