// @streamy/core: the daemon and the CLI (spec 4.2, 4.3, 4.8).
export { startDaemon, VERSION } from './daemon.js';
export type { Daemon, DaemonOptions } from './daemon.js';
export {
  Deck,
  DeckLookupError,
  KeyPreviewError,
  HostDeviceTimer,
  expand,
  resolveTheme,
  themeBody,
} from './deck.js';
export type { VerifyResult, VerifyRect } from './deck.js';
export {
  DeviceSession,
  DeviceError,
  LinkDownError,
  parseCaps,
  parseDeviceInfo,
} from './session.js';
export type { DeviceInfo, DeviceScene, SessionEvents, UploadBlob } from './session.js';
export { EndpointLink, SerialLink } from './link/endpoint-link.js';
export { openSerialDuplex, pickPort, portOptions } from './link/serial.js';
export type { PortLike, PortFactory, PortInfo } from './link/serial.js';
export type { DeviceLink, LinkHandlers, OpenLinkOptions } from './link/types.js';
export { PluginHost, VarStore, bundlePlugin, importPlugin } from './plugins.js';
export { ActionRunner, FX, TOAST } from './actions.js';
export { LogSink } from './log.js';
export { developerStarter } from './starter.js';
export { main } from './cli.js';
export { startApi, defaultEditorDir } from './api.js';
export { buildCatalog, paramsJsonSchema } from './catalog.js';
export type { Catalog, CatalogEntry } from './catalog.js';
export { PackService, installedFromPacks, checkAgainstHost } from './packs.js';
export type { PackInfo, CatalogPack } from './packs.js';
