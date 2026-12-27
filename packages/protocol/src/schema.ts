// Single source of truth for message types, body keys, enums and caps (architecture.md 1.6).
// `scripts/gen.ts` turns this file into `src/gen/*.ts` and `sy_proto_gen.h`.
// Everything here is append-only: a number is never reused or renumbered.

/** Global body key table: [number, short name]. TS (`body.p`) and C (`SY_K_P`) share the names. */
export const KEY_TABLE = [
  [1, 'p'],
  [2, 'k'],
  [3, 'i'],
  [4, 'y'],
  [5, 'r'],
  [6, 'v'],
  [7, 's'],
  [8, 'c'],
  [9, 'a'],
  [10, 'e'],
  [11, 'st'],
  [12, 'rev'],
  [13, 'n'],
  [14, 'f'],
  [15, 'al'],
  [16, 'src'],
  [17, 'g'],
  [18, 'x'],
  [19, 'upMs'],
  [20, 'ms'],
  [21, 'tr'],
  [22, 'pl'],
  [23, 'h'],
  [24, 'tc'],
  [25, 'wd'],
  [26, 'a0'],
  [27, 'a1'],
  [28, 'an'],
  [29, 'rad'],
  [30, 'bw'],
  [31, 'bc'],
  [32, 'wr'],
  [33, 'ml'],
  [34, 'dir'],
  [35, 'd'],
  [36, 'push'],
  [37, 'cap'],
  [38, 'fo'],
  [39, 'fire'],
  [40, 'act'],
  [41, 'off'],
  [42, 'pipe'],
  [43, 'fill'],
  [44, 'ring'],
  [45, 'role'],
  [46, 'title'],
  [47, 'strip'],
  [48, 'tone'],
  [49, 'host'],
  [50, 'epochMs'],
  [51, 'tzMin'],
  [52, 'fw'],
  [53, 'hw'],
  [54, 'proto'],
  [55, 'bootId'],
  [56, 'resetReason'],
  [57, 'bootCount'],
  [58, 'safe'],
  [59, 'w'],
  [60, 'hpx'],
  [61, 'rot'],
  [62, 'caps'],
  [63, 'lim'],
  [64, 'bench'],
  [65, 'store'],
  [66, 'scene'],
  [67, 'wid'],
  [68, 'fonts'],
  [69, 'fmt'],
  [70, 'enc'],
  [71, 'trs'],
  [72, 'fxs'],
  [73, 'evs'],
  [74, 'srcs'],
  [75, 'feat'],
  [76, 'msg'],
  [77, 'pages'],
  [78, 'keys'],
  [79, 'layers'],
  [80, 'txt'],
  [81, 'timers'],
  [82, 'assetStored'],
  [83, 'assetDecoded'],
  [84, 'cacheBytes'],
  [85, 'built'],
  [86, 'fullFrameMs'],
  [87, 'memcpyKBs'],
  [88, 'pxBudget'],
  [89, 'total'],
  [90, 'free'],
  [91, 'count'],
  [92, 'themeRev'],
  [93, 'shown'],
  [94, 'pageRevs'],
  [95, 'timeValid'],
  [96, 'timerState'],
  [97, 'bri'],
  [98, 'fadeMs'],
  [99, 'dimAfterS'],
  [100, 'dimBri'],
  [101, 'sleepAfterS'],
  [102, 'goneMs'],
  [103, 'persist'],
  [104, 'bg'],
  [105, 'stripBg'],
  [106, 'stripFg'],
  [107, 'stripDim'],
  [108, 'ok'],
  [109, 'warn'],
  [110, 'err'],
  [111, 'accent'],
  [112, 'pressDy'],
  [113, 'ghostOpa'],
  [114, 'flashMs'],
  [115, 'holdMs'],
  [116, 'op'],
  [117, 'upS'],
  [118, 'heapInt'],
  [119, 'heapIntMin'],
  [120, 'psram'],
  [121, 'psramMin'],
  [122, 'fpsX10'],
  [123, 'frameMsMax'],
  [124, 'rxFrames'],
  [125, 'rxCrcErr'],
  [126, 'rxOverrun'],
  [127, 'retx'],
  [128, 'swapTimeouts'],
  [129, 'cacheUsed'],
  [130, 'pressLatMs'],
  [131, 'baud'],
  [132, 'isrPctX10'],
  [133, 'len'],
  [134, 'miss'],
  [135, 'pin'],
  [136, 'code'],
  [137, 'ref'],
  [138, 'order'],
  [139, 'home'],
  [140, 'offline'],
  [141, 'lock'],
  [142, 'durMs'],
  [143, 'remMs'],
  [144, 'run'],
  [145, 'done'],
  [146, 'xy'],
  [147, 'edge'],
  [148, 'from'],
  [149, 'to'],
  [150, 'crc'],
  [151, 'yes'],
  [152, 'no'],
  [153, 'reason'],
  [154, 'ins'],
  [155, 'opa'],
  [156, 'need'],
  [157, 'mute'],
  [158, 'pageBytes'],
  [159, 'largest'],
  [160, 'stackFree'],
  [161, 'homeGesture'],
  [162, 'swipeUp'],
] as const;

/**
 * Keys whose map value is keyed by something other than the global key table. The value is
 * decoded as a record keyed by the decimal number (`caps.wid`: layer type -> prop keys).
 */
export const RAW_KEY_MAPS: readonly string[] = ['wid'];

export type MessageDir = 'h2d' | 'd2h' | 'both';

export interface MessageDef {
  readonly code: number;
  readonly name: string;
  readonly dir: MessageDir;
  readonly kind: 'req' | 'ntf' | 'reply' | 'reserved';
}

/** Message catalogue (architecture.md 1.6). `reserved` types decode as unknown. */
export const MESSAGE_TABLE: readonly MessageDef[] = [
  { code: 0x01, name: 'ok', dir: 'both', kind: 'reply' },
  { code: 0x02, name: 'err', dir: 'both', kind: 'reply' },
  { code: 0x10, name: 'sys.hello', dir: 'h2d', kind: 'req' },
  { code: 0x11, name: 'sys.time', dir: 'h2d', kind: 'ntf' },
  { code: 0x12, name: 'sys.host', dir: 'h2d', kind: 'ntf' },
  { code: 0x13, name: 'sys.set', dir: 'h2d', kind: 'req' },
  { code: 0x14, name: 'sys.stats', dir: 'h2d', kind: 'req' },
  { code: 0x15, name: 'sys.cmd', dir: 'h2d', kind: 'req' },
  { code: 0x20, name: 'theme.set', dir: 'h2d', kind: 'req' },
  { code: 0x21, name: 'page.put', dir: 'h2d', kind: 'req' },
  { code: 0x22, name: 'page.patch', dir: 'h2d', kind: 'req' },
  { code: 0x23, name: 'page.show', dir: 'h2d', kind: 'req' },
  { code: 0x24, name: 'page.drop', dir: 'h2d', kind: 'ntf' },
  { code: 0x25, name: 'scene.set', dir: 'h2d', kind: 'req' },
  { code: 0x26, name: 'fx', dir: 'h2d', kind: 'ntf' },
  { code: 0x27, name: 'toast', dir: 'h2d', kind: 'ntf' },
  { code: 0x28, name: 'ask', dir: 'h2d', kind: 'req' },
  { code: 0x29, name: 'timer.set', dir: 'h2d', kind: 'req' },
  { code: 0x30, name: 'asset.query', dir: 'h2d', kind: 'req' },
  { code: 0x31, name: 'asset.begin', dir: 'h2d', kind: 'req' },
  { code: 0x32, name: 'asset.end', dir: 'h2d', kind: 'req' },
  { code: 0x33, name: 'asset.drop', dir: 'h2d', kind: 'ntf' },
  { code: 0x80, name: 'ev.key', dir: 'd2h', kind: 'ntf' },
  { code: 0x81, name: 'ev.swipe', dir: 'd2h', kind: 'ntf' },
  { code: 0x82, name: 'ev.page', dir: 'd2h', kind: 'ntf' },
  { code: 0x83, name: 'ev.timer', dir: 'd2h', kind: 'ntf' },
  { code: 0x84, name: 'ev.state', dir: 'd2h', kind: 'ntf' },
  { code: 0x85, name: 'ev.need', dir: 'd2h', kind: 'ntf' },
  { code: 0x86, name: 'ev.warn', dir: 'd2h', kind: 'ntf' },
  { code: 0x87, name: 'ev.drag', dir: 'd2h', kind: 'reserved' },
];

export interface EnumDef {
  /** Name of the enum in TS (`Fx`, `ErrorCode`, ...). */
  readonly name: string;
  /** Prefix after `SY_` in the C header (`SY_FX_OK`). */
  readonly c: string;
  readonly values: readonly (readonly [string, number])[];
}

export const ENUMS: readonly EnumDef[] = [
  {
    name: 'LayerType',
    c: 'LAYER',
    values: [
      ['key', 1],
      ['img', 2],
      ['txt', 3],
      ['rect', 4],
      ['arc', 5],
      ['bar', 6],
      ['spark', 7],
    ],
  },
  {
    name: 'AssetFmt',
    c: 'FMT',
    values: [
      ['A8', 1],
      ['RGB565', 2],
      ['RGB565A8', 3],
    ],
  },
  {
    name: 'AssetEnc',
    c: 'ENC',
    values: [
      ['raw', 0],
      ['deflate', 1],
    ],
  },
  {
    name: 'Font',
    c: 'FONT',
    values: [
      ['ui16', 0],
      ['ui18', 1],
      ['num32', 2],
      ['num56', 3],
      ['num112', 4],
    ],
  },
  {
    name: 'KeyState',
    c: 'KST',
    values: [
      ['active', 0x01],
      ['disabled', 0x02],
      ['busy', 0x04],
      ['hidden', 0x10],
    ],
  },
  {
    name: 'KeyOffline',
    c: 'OFF',
    values: [
      ['ghost', 0],
      ['keep', 1],
      ['hide', 2],
    ],
  },
  { name: 'LayerState', c: 'LST', values: [['hidden', 0x10]] },
  {
    name: 'Gesture',
    c: 'G',
    values: [
      ['tap', 0x01],
      ['long', 0x02],
      ['double', 0x04],
      ['down', 0x08],
      ['up', 0x10],
    ],
  },
  {
    name: 'KeyEvent',
    c: 'KEV',
    values: [
      ['down', 1],
      ['up', 2],
      ['tap', 3],
      ['long', 4],
      ['double', 5],
      ['cancel', 6],
    ],
  },
  {
    name: 'SwipeDir',
    c: 'SWIPE',
    values: [
      ['left', 1],
      ['right', 2],
      ['up', 3],
      ['down', 4],
    ],
  },
  {
    name: 'PageCause',
    c: 'CAUSE',
    values: [
      ['host', 1],
      ['swipe', 2],
      ['local', 3],
      ['gone', 4],
      ['wake', 5],
      ['boot', 6],
      ['hostState', 7],
    ],
  },
  {
    name: 'Transition',
    c: 'TR',
    values: [
      ['none', 0],
      ['cascade', 1],
    ],
  },
  {
    name: 'TransitionDir',
    c: 'TRDIR',
    values: [
      ['diagonal', 0],
      ['fromLeft', 1],
      ['fromRight', 2],
    ],
  },
  {
    name: 'FxKind',
    c: 'FX',
    values: [
      ['ok', 1],
      ['err', 2],
      ['warn', 3],
      ['busyOn', 4],
      ['busyOff', 5],
      ['pulse', 6],
      ['deny', 7],
    ],
  },
  {
    name: 'ToastKind',
    c: 'TOAST',
    values: [
      ['info', 0],
      ['ok', 1],
      ['warn', 2],
      ['err', 3],
    ],
  },
  {
    name: 'HostState',
    c: 'HOST',
    values: [
      ['live', 1],
      ['busy', 2],
      ['sleep', 3],
      ['lock', 4],
      ['bye', 5],
    ],
  },
  {
    name: 'DeviceMode',
    c: 'MODE',
    values: [
      ['restore', 1],
      ['live', 2],
      ['stale', 3],
      ['gone', 4],
      ['offline', 5],
      ['hostSleep', 6],
      ['hostLock', 7],
      ['safe', 8],
    ],
  },
  {
    name: 'Backlight',
    c: 'BL',
    values: [
      ['on', 0],
      ['dim', 1],
      ['off', 2],
    ],
  },
  {
    name: 'PageRole',
    c: 'ROLE',
    values: [
      ['normal', 0],
      ['offline', 1],
      ['lock', 2],
      ['overlay', 3],
    ],
  },
  {
    name: 'SourceId',
    c: 'SRC',
    values: [
      ['time', 1],
      ['link', 2],
      ['brightness', 3],
      ['timer0', 16],
      ['timer1', 17],
      ['timer2', 18],
      ['timer3', 19],
      ['timer4', 20],
      ['timer5', 21],
      ['timer6', 22],
      ['timer7', 23],
    ],
  },
  {
    name: 'TimerDir',
    c: 'TDIR',
    values: [
      ['down', 0],
      ['up', 1],
    ],
  },
  {
    name: 'LocalActionOp',
    c: 'ACT',
    values: [
      ['nav', 1],
      ['back', 2],
      ['home', 3],
      ['brightness', 4],
      ['timer', 5],
      ['sleep', 6],
    ],
  },
  {
    name: 'TimerOp',
    c: 'TOP',
    values: [
      ['start', 1],
      ['pause', 2],
      ['toggle', 3],
      ['reset', 4],
    ],
  },
  {
    name: 'ErrorCode',
    c: 'ERR',
    values: [
      ['unknownType', 1],
      ['badArg', 2],
      ['range', 3],
      ['noMem', 4],
      ['busy', 5],
      ['hash', 6],
      ['format', 7],
      ['tooBig', 8],
      ['notFound', 9],
      ['timeout', 10],
      ['unsupported', 11],
      ['state', 12],
    ],
  },
  {
    name: 'SysCmdOp',
    c: 'CMD',
    values: [
      ['reboot', 1],
      ['resync', 2],
      ['testPattern', 3],
      ['bench', 4],
      ['fbCrc', 5],
      ['factoryReset', 6],
      ['gc', 7],
      ['logLevel', 8],
      ['crash', 9],
      ['identify', 10],
    ],
  },
  {
    // sys.set `homeGesture`: which touch gesture means "go home" (0.1.2). New gestures get new
    // values; a device skips a value it does not know and keeps its current one.
    name: 'HomeGesture',
    c: 'HOMEG',
    values: [
      ['off', 0],
      ['edgeSwipeDown', 1],
    ],
  },
  {
    name: 'Feature',
    c: 'FEAT',
    values: [
      ['persist', 1],
      ['fbcrc', 2],
      ['bench', 3],
      ['ask', 4],
      ['grab', 5],
      ['ota', 6],
      ['drag', 7],
      ['pack', 8],
    ],
  },
  {
    name: 'WarnKind',
    c: 'WARN',
    values: [
      ['node', 1],
      ['prop', 2],
      ['font', 3],
      ['mem', 4],
      ['limit', 5],
    ],
  },
  {
    name: 'TaskId',
    c: 'TASK',
    values: [
      ['ui', 1],
      ['link', 2],
      ['asset', 3],
      ['store', 4],
      ['main', 5],
    ],
  },
];

/** Link layer constants (architecture.md 1.1 to 1.4), mirrored into the C header. */
export const LINK_CONSTANTS = {
  PROTO_VERSION: 1,
  HEADER_BYTES: 6,
  CRC_BYTES: 4,
  MAX_PAYLOAD: 1024,
  MAX_MESSAGE: 32768,
  MAX_PAGE_BYTES: 12288,
  BOOT_BAUD: 115200,
  MAX_WINDOW: 8,
} as const;

/** Baud ladder, highest first, with the `baudMask` bit of each rung. */
export const BAUD_LADDER = [
  [2000000, 4],
  [1000000, 3],
  [500000, 2],
  [230400, 1],
  [115200, 0],
] as const;

export const FRAME_TYPES = [
  ['data', 0],
  ['ack', 1],
  ['nak', 2],
  ['ping', 3],
  ['pong', 4],
  ['hello', 5],
  ['helloAck', 6],
  ['announce', 7],
  ['baudReq', 8],
  ['baudAck', 9],
  ['baudCommit', 10],
  ['log', 11],
  ['reset', 12],
] as const;

export const FRAME_FLAGS = [
  ['FIRST', 0x01],
  ['LAST', 0x02],
  ['BULK', 0x04],
] as const;

// ---------------------------------------------------------------------------------------------
// Device caps (architecture.md 1.6, DeviceInfo)

export type CodepointRange = readonly [number, number];
export type FontCaps = readonly [id: number, px: number, ranges: readonly CodepointRange[]];

export interface DeviceCaps {
  /** layerType -> supported prop keys (numbers from the key table). */
  readonly wid: Readonly<Record<number, readonly number[]>>;
  readonly fonts: readonly FontCaps[];
  readonly fmt: readonly number[];
  readonly enc: readonly number[];
  readonly trs: readonly number[];
  readonly fxs: readonly number[];
  readonly evs: readonly number[];
  readonly srcs: readonly number[];
  readonly feat: readonly number[];
}

const TEXT_RANGES: readonly CodepointRange[] = [
  [32, 126],
  [160, 255],
  [8211, 8212],
  [8226, 8226],
  [8230, 8230],
];
const NUM_RANGES: readonly CodepointRange[] = [
  [32, 32],
  [37, 37],
  [43, 58],
  [176, 176],
];

/** The caps the v1 firmware reports (DeviceInfo.caps in 1.6). */
export const V1_CAPS: DeviceCaps = {
  wid: {
    1: [5, 154, 22, 43, 29, 44, 42, 11, 17, 39, 40, 41, 23, 13],
    2: [9, 8, 155],
    3: [7, 14, 8, 15, 32, 33, 16],
    4: [8, 155, 29, 30, 31],
    5: [6, 8, 24, 25, 26, 27, 28, 16],
    6: [6, 8, 24, 29, 34, 16],
    7: [35, 36, 37, 8, 38],
  },
  fonts: [
    [0, 16, TEXT_RANGES],
    [1, 18, TEXT_RANGES],
    [2, 32, NUM_RANGES],
    [3, 56, NUM_RANGES],
    [4, 112, [[48, 58]]],
  ],
  fmt: [1, 2, 3],
  enc: [0, 1],
  trs: [0, 1],
  fxs: [1, 2, 3, 4, 5, 6, 7],
  evs: [1, 2, 3, 4, 5, 6],
  srcs: [1, 2, 3, 16, 17, 18, 19, 20, 21, 22, 23],
  feat: [1, 2, 3, 8],
};

/**
 * Frozen baseline (1.6): layer types {key, img, txt, rect}, formats {A8, RGB565}, encoding {raw},
 * transition {none}, fonts 0 and 1. The spec fixes only those five dimensions; the remaining
 * ones (props per layer type, fx, events, sources, features) are the conservative subset here.
 */
export const BASELINE_CAPS: DeviceCaps = {
  wid: {
    1: V1_CAPS.wid[1] ?? [],
    2: V1_CAPS.wid[2] ?? [],
    3: V1_CAPS.wid[3] ?? [],
    4: V1_CAPS.wid[4] ?? [],
  },
  fonts: [
    [0, 16, TEXT_RANGES],
    [1, 18, TEXT_RANGES],
  ],
  fmt: [1, 2],
  enc: [0],
  trs: [0],
  fxs: [1, 2, 3],
  evs: [1, 2, 3, 4, 5, 6],
  srcs: [1, 2, 3],
  feat: [],
};
