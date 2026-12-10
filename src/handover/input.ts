import type { Transition } from '../catalog/transition.js';
import { readDate } from '../catalog/calendar.js';
import type { Window } from '../journey/display.js';
import {
  boundedInt, day, fail, limits, normalizeDirection, readable, token,
  type Direction, type Edition, type Mark, type Service,
} from '../wire/types.js';
import type { ReceiptRequest } from './receipt.js';
import type { PairInput } from '../wire/pair.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const jsonLimit = 2 * limits.packetBytes;

export function parseJson(bytes: Buffer): unknown {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    fail('invalid', '输入文件不是 UTF-8 JSON');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    fail('invalid', '输入文件中的 JSON 无法解析');
  }
}

function object(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('invalid', '需要提供 JSON 对象');
  }
  const result = value as Record<string, unknown>;
  for (const k of required) {
    if (!Object.hasOwn(result, k)) {
      fail('invalid', `缺少字段 ${k}`);
    }
  }
  const allowed = new Set([...required, ...optional]);
  for (const name of Object.keys(result)) {
    if (!allowed.has(name)) {
      fail('invalid', `输入包含未定义字段 ${name.slice(0, 64)}`);
    }
  }
  return result;
}

function rows(value: unknown, label: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value)) {
    fail('invalid', `${label} 需要是数组`);
  }
  boundedInt(value.length, min, max, label);
  return value;
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    fail('invalid', `${label} 需要是布尔值`);
  }
  return value;
}

function nullableMinute(value: unknown): number | null {
  return value === null ? null : boundedInt(value, 0, limits.maximumOffset, '车站分钟');
}

function date(value: unknown): number {
  return typeof value === 'string' ? readDate(value) : day(value);
}

function mark(value: unknown): Mark {
  const item = object(value, ['station', 'name', 'arrival', 'departure', 'boards', 'alights']);
  return {
    station: token(item.station, '站点简称'),
    name: readable(item.name, '站点展台名称'),
    arrival: nullableMinute(item.arrival),
    departure: nullableMinute(item.departure),
    boards: boolean(item.boards, '可上车'),
    alights: boolean(item.alights, '可下车'),
  };
}

function service(value: unknown): Service {
  const item = object(value,
    ['id', 'label', 'firstDay', 'lastDay', 'daysOfWeek', 'marks'],
    ['direction', 'dir', 'route', '方向', '路线']);
  const rawDirection = item.direction ?? item.dir ?? item['方向'];
  const direction = rawDirection === undefined
    ? undefined
    : normalizeDirection(rawDirection, '行程方向');
  const rawRoute = item.route ?? item['路线'];
  const route = rawRoute === undefined ? undefined : token(rawRoute, '固定路线号');
  return {
    id: token(item.id, '固定行程编号'),
    label: token(item.label, '展签车号', 18),
    firstDay: date(item.firstDay),
    lastDay: date(item.lastDay),
    daysOfWeek: boundedInt(item.daysOfWeek, 1, 127, '营业日掩码'),
    marks: rows(item.marks, '停站记录', 2, limits.marks).map(mark),
    ...(direction === undefined ? {} : { direction }),
    ...(route === undefined ? {} : { route }),
  };
}

export function readEdition(value: unknown): Edition {
  const item = object(value, ['number', 'issuer', 'starts', 'ends', 'services'],
    ['direction', 'dir', '方向']);
  const rawDirection = item.direction ?? item.dir ?? item['方向'];
  const editionDirection = rawDirection === undefined
    ? undefined
    : normalizeDirection(rawDirection, '展册方向');
  const services = rows(item.services, '行程列表', 1, limits.services).map(service);
  return {
    number: boundedInt(item.number, 1, 0xffffffff, '版次'),
    issuer: token(item.issuer, '发布单位'),
    starts: date(item.starts),
    ends: date(item.ends),
    services: editionDirection === undefined
      ? services
      : services.map(svc => {
          if (svc.direction !== undefined && svc.direction !== editionDirection) {
            fail('conflict', `行程 ${svc.id} 的方向与展册声明方向 ${editionDirection} 矛盾`);
          }
          return svc.direction === undefined ? { ...svc, direction: editionDirection } : svc;
        }),
  };
}

function clock(value: unknown): { day: number; minute: number } {
  const item = object(value, ['day', 'minute']);
  return { day: date(item.day), minute: boundedInt(item.minute, 0, 1439, '本地分钟') };
}

export function readWindow(value: unknown): Window {
  const item = object(value, ['issuer', 'from', 'to', 'earliest', 'latest'],
    ['label', 'limit', 'direction', 'dir', 'route', '方向', '路线']);
  const rawDirection = item.direction ?? item.dir ?? item['方向'];
  const direction = rawDirection === undefined
    ? undefined
    : normalizeDirection(rawDirection, '查询方向');
  const rawRoute = item.route ?? item['路线'];
  const route = rawRoute === undefined ? undefined : token(rawRoute, '固定路线号');
  return {
    issuer: token(item.issuer, '发布单位'),
    from: token(item.from, '上车站'),
    to: token(item.to, '下车站'),
    earliest: clock(item.earliest),
    latest: clock(item.latest),
    ...(item.label === undefined ? {} : { label: token(item.label, '展签车号', 18) }),
    ...(item.limit === undefined ? {} : { limit: boundedInt(item.limit, 1, 200, '返回数量') }),
    ...(direction === undefined ? {} : { direction }),
    ...(route === undefined ? {} : { route }),
  };
}

export function readReceiptRequest(value: unknown): ReceiptRequest {
  const item = object(value, ['edition', 'destination', 'selections']);
  const raw = object(item.edition, ['issuer', 'number']);
  const selections = rows(item.selections, '展签', 1, 32).map(selection => {
    const row = object(selection, ['service', 'origin', 'boardAt', 'leaveAt'],
      ['direction', 'dir', 'route', '方向', '路线']);
    const rawDirection = row.direction ?? row.dir ?? row['方向'];
    const direction = rawDirection === undefined
      ? undefined
      : normalizeDirection(rawDirection, '领用方向');
    const rawRoute = row.route ?? row['路线'];
    const route = rawRoute === undefined ? undefined : token(rawRoute, '固定路线号');
    return {
      service: token(row.service, '固定行程编号'),
      origin: date(row.origin),
      boardAt: boundedInt(row.boardAt, 0, limits.marks - 1, '上车站序号'),
      leaveAt: boundedInt(row.leaveAt, 0, limits.marks - 1, '下车站序号'),
      ...(direction === undefined ? {} : { direction }),
      ...(route === undefined ? {} : { route }),
    };
  });
  return {
    edition: { issuer: token(raw.issuer, '发布单位'), number: boundedInt(raw.number, 1, 0xffffffff, '版次') },
    destination: readable(item.destination, '领用展台'),
    selections,
  };
}

export function readTransition(value: unknown): Transition {
  const item = object(value, ['issuer', 'previous', 'next', 'beforeDay', 'afterDay'],
    ['direction', 'dir', 'route', '方向']);
  const issuer = token(item.issuer, '发布单位');
  const rawDirection = item.direction ?? item.dir ?? item['方向'];
  const direction = rawDirection === undefined
    ? undefined
    : normalizeDirection(rawDirection, '换版比较方向');
  return {
    previous: { issuer, number: boundedInt(item.previous, 1, 0xffffffff, '旧版') },
    next: { issuer, number: boundedInt(item.next, 1, 0xffffffff, '新版') },
    beforeDay: date(item.beforeDay),
    afterDay: date(item.afterDay),
    ...(direction === undefined ? {} : { direction }),
  };
}

/**
 * 两方向同时交接的紧凑来件 JSON。接受多种写法：
 * - { ...展册头, out: { services }, back: { services } }（键也可用 outbound/return/forward/reverse/去程/返程）
 * - { ...展册头, directions: [{ direction: 'out', services }, { direction: 'back', services }] }
 * - { ...展册头, directions: { out: { services }, back: { services } } }
 * 每个方向表也可以是带展册头的完整 Edition 对象。
 */
export function readPairInput(value: unknown): PairInput {
  const item = object(value, ['issuer', 'number', 'starts', 'ends'], ['directions', 'out', 'back',
    'outbound', 'return', 'forward', 'reverse', 'go', 'backward', 'up', 'down', '去程', '返程']);
  const header = {
    number: boundedInt(item.number, 1, 0xffffffff, '版次'),
    issuer: token(item.issuer, '发布单位'),
    starts: date(item.starts),
    ends: date(item.ends),
  };
  if (header.starts > header.ends) {
    fail('invalid', '展册的生效区间倒置');
  }
  let tables: PairInput['directions'];
  if (item.directions !== undefined) {
    if (Array.isArray(item.directions)) {
      const list = rows(item.directions, '方向表', limits.pairDirections, limits.pairDirections);
      // 数组按 [去程, 返程] 的位置给缺省方向；显式方向可以乱序，最后按规范排序。
      tables = list.map((entry, index) => readDirectionTable(entry, index === 0 ? 'out' : 'back'));
    } else if (item.directions !== null && typeof item.directions === 'object') {
      const record = item.directions as Record<string, unknown>;
      tables = Object.entries(record).map(([key, entry]) =>
        readDirectionTable(entry, normalizeDirection(key, '方向表键')));
    } else {
      fail('invalid', 'directions 应为方向表数组或对象');
    }
    const codes = tables.map(table => table.direction).sort();
    if (codes.length !== 2 || codes[0] !== 'back' || codes[1] !== 'out') {
      fail('invalid', '双向交接件必须恰好包含去程 out 与返程 back 两张表');
    }
    tables = [tables.find(table => table.direction === 'out')!, tables.find(table => table.direction === 'back')!];
  } else {
    const outValue = item.out ?? item.outbound ?? item.forward ?? item.go ?? item.up ?? item['去程'];
    const backValue = item.back ?? item.return ?? item.reverse ?? item.backward ?? item.down ?? item['返程'];
    if (outValue === undefined || backValue === undefined) {
      fail('invalid', '双向交接件必须同时提供 out（去程）与 back（返程）停站表');
    }
    tables = [readDirectionTable(outValue, 'out', true), readDirectionTable(backValue, 'back', true)];
  }
  for (const table of tables) {
    for (const svc of table.services) {
      const resolved = svc.direction ?? table.direction;
      if (resolved !== table.direction) {
        fail('conflict', `方向表 ${table.direction} 中行程 ${svc.id} 标记为 ${resolved}`);
      }
    }
  }
  return { ...header, directions: tables };
}

function readDirectionTable(
  value: unknown,
  fallback: Direction = 'out',
  strict = false,
): PairInput['directions'][number] {
  // 允许方向表本身就是一份完整展册（带 number/issuer/starts/ends 头）。
  const item = object(value, ['services'],
    ['direction', 'dir', '方向', 'number', 'issuer', 'starts', 'ends']);
  const rawDirection = item.direction ?? item.dir ?? item['方向'];
  const direction = rawDirection === undefined
    ? fallback
    : normalizeDirection(rawDirection, '交接方向');
  if (strict && direction !== fallback) {
    fail('invalid', `方向表位置与声明方向不符：应为 ${fallback}，实际 ${direction}`);
  }
  return { direction, services: rows(item.services, '方向停站表', 1, limits.services).map(service) };
}
