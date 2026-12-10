export const limits = Object.freeze({
  packetBytes: 1024 * 1024,
  frameBytes: 32 * 1024,
  services: 256,
  marks: 128,
  maximumOffset: 4320,
  dateMax: 36524,
  dictionaryEntries: 1024,
  pairDirections: 2,
});
export type FaultKind = 'truncated' | 'invalid' | 'limit' | 'checksum' | 'trailing'
  | 'version' | 'conflict' | 'missing' | 'mismatch' | 'incomplete';

/**
 * 一条示范线路的两个发车方向。
 * out = 去程（由线路一端发往另一端），back = 返程（反向停车次序）。
 * 两个方向各自携带独立的停站表与到离时刻，禁止由另一方时刻反推。
 */
export type Direction = 'out' | 'back';
export const DIRECTION_OUT: Direction = 'out';
export const DIRECTION_BACK: Direction = 'back';
export const DIRECTIONS: readonly Direction[] = [DIRECTION_OUT, DIRECTION_BACK];

const directionAliases: Readonly<Record<string, Direction>> = Object.freeze({
  out: DIRECTION_OUT,
  outbound: DIRECTION_OUT,
  outward: DIRECTION_OUT,
  forward: DIRECTION_OUT,
  forwards: DIRECTION_OUT,
  go: DIRECTION_OUT,
  going: DIRECTION_OUT,
  up: DIRECTION_OUT,
  outer: DIRECTION_OUT,
  '0': DIRECTION_OUT,
  去程: DIRECTION_OUT,
  正向: DIRECTION_OUT,
  上行: DIRECTION_OUT,
  外向: DIRECTION_OUT,
  发车方向: DIRECTION_OUT,
  back: DIRECTION_BACK,
  backward: DIRECTION_BACK,
  backwards: DIRECTION_BACK,
  return: DIRECTION_BACK,
  returning: DIRECTION_BACK,
  reverse: DIRECTION_BACK,
  reversed: DIRECTION_BACK,
  inbound: DIRECTION_BACK,
  inner: DIRECTION_BACK,
  down: DIRECTION_BACK,
  '1': DIRECTION_BACK,
  返程: DIRECTION_BACK,
  回程: DIRECTION_BACK,
  反向: DIRECTION_BACK,
  下行: DIRECTION_BACK,
  内向: DIRECTION_BACK,
});

export function directionCode(direction: Direction): number {
  return direction === DIRECTION_OUT ? 0 : 1;
}

export function directionFromCode(code: number): Direction {
  if (code === 0) {
    return DIRECTION_OUT;
  }
  if (code === 1) {
    return DIRECTION_BACK;
  }
  fail('invalid', '方向字节只能是 0（去程）或 1（返程）');
}

export function directionLabel(direction: Direction): string {
  return direction === DIRECTION_OUT ? '去程' : '返程';
}

/** 把 JSON/命令行中多种写法归一化为规范方向；未提供时返回 undefined（旧记录视为去程）。 */
export function normalizeDirection(value: unknown, label = '方向'): Direction {
  if (typeof value === 'number' && Number.isInteger(value) && (value === 0 || value === 1)) {
    return directionFromCode(value);
  }
  if (typeof value !== 'string') {
    fail('invalid', `${label} 应为 out/back 或 0/1`);
  }
  const key = value.trim().toLowerCase();
  const found = directionAliases[key];
  if (!found) {
    fail('invalid', `${label} 只能是去程 out 或返程 back（收到 ${value.slice(0, 24)}）`);
  }
  return found;
}

/** 读取记录上的方向；旧数据没有方向字段时按去程处理，但不修改原对象。 */
export function serviceDirection(service: { readonly direction?: Direction }): Direction {
  return service.direction ?? DIRECTION_OUT;
}

export class ExhibitFault extends Error {
  constructor(
    readonly kind: FaultKind,
    message: string,
    readonly at?: number,
  ) {
    super(message);
    this.name = 'ExhibitFault';
  }
}

export function fail(kind: FaultKind, message: string, offset?: number): never {
  throw new ExhibitFault(kind, message, offset);
}

export function boundedInt(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail('invalid', `${label} 超出整数范围 ${min} 至 ${max}`);
  }
  return value;
}

export function token(value: unknown, label: string, max = 24): string {
  if (typeof value !== 'string' || !/^[A-Z0-9][A-Z0-9-]*$/.test(value)
      || value.length > max) {
    fail('invalid', `${label} 应为 1 至 ${max} 位大写字母、数字或连字符`);
  }
  return value;
}

export function readable(value: unknown, label: string, max = 96): string {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value
      || /[\p{Cc}\p{Cs}\p{Cf}]/u.test(value) || Buffer.byteLength(value, 'utf8') > max) {
    fail('invalid', `${label} 应为有效的 UTF-8 文本，且不得超过 ${max} 字节`);
  }
  return value;
}

export function day(value: unknown): number {
  return boundedInt(value, 0, limits.dateMax, '演示日');
}

export interface Mark {
  readonly station: string;
  readonly name: string;
  readonly arrival: number | null;
  readonly departure: number | null;
  readonly boards: boolean;
  readonly alights: boolean;
}

export interface Service {
  readonly id: string;
  readonly label: string;
  readonly firstDay: number;
  readonly lastDay: number;
  readonly daysOfWeek: number;
  readonly marks: readonly Mark[];
  /** 发车方向；旧来件省略时按去程处理。两个方向的记录必须各自显式携带。 */
  readonly direction?: Direction;
  /** 固定路线号：同一示范线路两头发车时两个方向共享，不能据此互相替换行程。 */
  readonly route?: string;
}

export interface Edition {
  readonly number: number;
  readonly issuer: string;
  readonly starts: number;
  readonly ends: number;
  readonly services: readonly Service[];
}
