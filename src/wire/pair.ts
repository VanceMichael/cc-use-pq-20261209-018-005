import { Reader, Writer, digest, digestSize, hexDigest, sameDigest } from './bytes.js';
import { encodeEdition, type Header } from './edition.js';
import { checkService } from './service.js';
import {
  ExhibitFault, boundedInt, day, directionCode, directionFromCode, directionLabel,
  fail, limits, token, type Direction, type Edition, type FaultKind, type Mark, type Service,
} from './types.js';

/**
 * XDIR：两方向同时交接的紧凑来件。
 *
 * 与两份完整 XTIM 的区别：两个方向的停站表共用一份站点简称/展台名称/路线号
 * 字典，站次记录只保存字典下标与时刻，因此长线路（同名站多、站次多）的
 * 双向交接件可以明显小于两份完整来件之和。
 *
 * 完整性粒度为“方向段”：目录受 SHA-256 保护并登记每个方向段的长度、摘要与
 * 各行程站数；方向段自身再带 SHA-256。返程段损坏不会影响去程段核验，
 * 损坏段可按目录登记的站数准确给出未验证站次范围。
 */

const magic = Buffer.from('XDIR');
const version = 1;
const absent = 0xffff;
const boardBit = 1;
const alightBit = 2;
const markBits = boardBit | alightBit;

export interface PairDirectionInput {
  readonly direction: Direction;
  readonly services: readonly Service[];
}

export interface PairInput {
  readonly number: number;
  readonly issuer: string;
  readonly starts: number;
  readonly ends: number;
  readonly directions: readonly PairDirectionInput[];
}

export interface PairStopRange {
  readonly service: string;
  /** 该方向行程中未验证站次的从零开始下标（含端点）。 */
  readonly fromStop: number;
  readonly toStop: number;
}

interface PairServiceLayout {
  readonly id: string;
  readonly markCount: number;
}

interface PairDirectionLocation {
  readonly direction: Direction;
  readonly index: number;
  readonly offset: number;
  readonly length: number;
  readonly digest: string;
}

export interface VerifiedPairDirection extends PairDirectionLocation {
  readonly status: 'verified';
  readonly services: readonly Service[];
  readonly stopRanges: readonly PairStopRange[];
}

export interface DamagedPairDirection extends PairDirectionLocation {
  readonly status: 'damaged';
  readonly kind: FaultKind;
  readonly detail: string;
  readonly stopRanges: readonly PairStopRange[];
  readonly layouts: readonly PairServiceLayout[];
}

export type PairDirection = VerifiedPairDirection | DamagedPairDirection;

export interface PairInspection {
  readonly header: Header;
  readonly dictionary: readonly string[];
  readonly fingerprint: string;
  readonly totalBytes: number;
  readonly directions: readonly PairDirection[];
}

export interface PairSurveyDirection {
  readonly direction: Direction;
  readonly directionName: string;
  readonly status: 'verified' | 'damaged';
  readonly offset: number;
  readonly length: number;
  readonly digest: string;
  readonly serviceCount: number;
  readonly stopRanges: readonly PairStopRange[];
  readonly reason?: FaultKind;
  readonly detail?: string;
}

export interface PairSurvey {
  readonly issuer: string;
  readonly edition: number;
  readonly source: string;
  readonly totalBytes: number;
  readonly dictionaryEntries: number;
  readonly directions: readonly PairSurveyDirection[];
  readonly readableDirections: number;
  readonly damagedDirections: number;
  readonly untrusted: readonly {
    direction: Direction;
    start: number;
    end: number;
    reason: FaultKind;
    detail: string;
  }[];
}

export interface PairDirectionExtract {
  readonly bytes: Buffer;
  readonly edition: Edition;
  readonly direction: Direction;
  readonly pairFingerprint: string;
  readonly packetFingerprint: string;
}

function validatePairHeader(header: Header): void {
  boundedInt(header.number, 1, 0xffffffff, '版次');
  token(header.issuer, '发布单位');
  day(header.starts);
  day(header.ends);
  if (header.starts > header.ends) {
    fail('invalid', '双向交接件的展册生效区间倒置');
  }
}

class Dictionary {
  private readonly indices = new Map<string, number>();
  readonly values: string[] = [];

  intern(value: string): number {
    const existing = this.indices.get(value);
    if (existing !== undefined) {
      return existing;
    }
    if (this.values.length >= limits.dictionaryEntries) {
      fail('limit', '共用站名字典超过条目上限');
    }
    const index = this.values.length;
    this.indices.set(value, index);
    this.values.push(value);
    return boundedInt(index, 0, 0xfffe, '字典下标');
  }

  resolve(index: number, reader: Reader): string {
    if (!Number.isInteger(index) || index < 0 || index >= this.values.length) {
      fail('invalid', '站名字典下标越界', reader.position - 2);
    }
    return this.values[index]!;
  }
}

function writeCompactMark(writer: Writer, dictionary: Dictionary, mark: Service['marks'][number]): void {
  const stationIndex = dictionary.intern(mark.station);
  const nameIndex = dictionary.intern(mark.name);
  const flags = (mark.boards ? boardBit : 0) | (mark.alights ? alightBit : 0);
  writer.u16(stationIndex)
    .u16(nameIndex)
    .u16(mark.arrival ?? absent)
    .u16(mark.departure ?? absent)
    .u8(flags);
}

function encodeCompactService(writer: Writer, dictionary: Dictionary, service: Service, direction: Direction): void {
  const normalized: Service = { ...service, direction };
  checkService(normalized);
  writer.text(service.id, 24).text(service.label, 18)
    .u16(service.firstDay).u16(service.lastDay).u8(service.daysOfWeek)
    .u8(service.marks.length);
  const routeIndex = service.route === undefined ? absent : dictionary.intern(service.route);
  writer.u16(routeIndex);
  for (const mark of service.marks) {
    writeCompactMark(writer, dictionary, mark);
  }
}

function decodeCompactMark(reader: Reader, dictionary: Dictionary): Service['marks'][number] {
  const stationIndex = reader.u16();
  const nameIndex = reader.u16();
  const arrive = reader.u16();
  const leave = reader.u16();
  const flags = reader.u8();
  if (flags & ~markBits) {
    fail('invalid', '上下车标记包含未定义位', reader.position - 1);
  }
  return {
    station: dictionary.resolve(stationIndex, reader),
    name: dictionary.resolve(nameIndex, reader),
    arrival: arrive === absent ? null : arrive,
    departure: leave === absent ? null : leave,
    boards: Boolean(flags & boardBit),
    alights: Boolean(flags & alightBit),
  };
}

function decodeDirectionSection(
  section: Buffer,
  dictionary: Dictionary,
  direction: Direction,
  base: number,
): Service[] {
  const reader = new Reader(section, base);
  const serviceCount = reader.u16();
  boundedInt(serviceCount, 1, limits.services, '方向段行程数量');
  const services: Service[] = [];
  for (let i = 0; i < serviceCount; i += 1) {
    const id = reader.text('固定行程编号', 24);
    const label = reader.text('展签车号', 18);
    const firstDay = reader.u16();
    const lastDay = reader.u16();
    const daysOfWeek = reader.u8();
    const count = reader.u8();
    boundedInt(count, 2, limits.marks, '站点数');
    const routeIndex = reader.u16();
    const route = routeIndex === absent ? undefined : dictionary.resolve(routeIndex, reader);
    const marks: Mark[] = [];
    for (let j = 0; j < count; j += 1) {
      marks.push(decodeCompactMark(reader, dictionary));
    }
    const service: Service = {
      id, label, firstDay, lastDay, daysOfWeek, marks, direction,
      ...(route === undefined ? {} : { route }),
    };
    checkService(service);
    services.push(service);
  }
  reader.end();
  return services;
}

const maxDirectoryBytes = 4 + 1 + 24 + 2 + 2 + 2
  + limits.dictionaryEntries * (1 + 96)
  + limits.pairDirections * (1 + 4 + digestSize + 2 + limits.services * (1 + 24 + 1));

export function encodePair(input: PairInput): Buffer {
  const header: Header = { number: input.number, issuer: input.issuer, starts: input.starts, ends: input.ends };
  validatePairHeader(header);
  const tables = input.directions;
  boundedInt(tables.length, 1, limits.pairDirections, '交接方向数量');
  const codes = new Set<Direction>();
  for (const table of tables) {
    if (table.direction !== 'out' && table.direction !== 'back') {
      fail('invalid', '交接方向只能是 out 或 back');
    }
    if (codes.has(table.direction)) {
      fail('conflict', `双向交接件中方向 ${table.direction} 重复`);
    }
    codes.add(table.direction);
    boundedInt(table.services.length, 1, limits.services, `${directionLabel(table.direction)}行程数量`);
    for (const service of table.services) {
      if (service.direction !== undefined && service.direction !== table.direction) {
        fail('conflict', `方向表 ${table.direction} 中行程 ${service.id} 的方向标记为 ${service.direction}`);
      }
      checkService({ ...service, direction: table.direction });
    }
  }

  const dictionary = new Dictionary();
  // 先登记各方向的路线号，再登记站点，保证相同字符串只占一个字典项。
  for (const table of tables) {
    for (const service of table.services) {
      if (service.route !== undefined) {
        dictionary.intern(service.route);
      }
    }
  }
  for (const table of tables) {
    for (const service of table.services) {
      for (const mark of service.marks) {
        dictionary.intern(mark.station);
        dictionary.intern(mark.name);
      }
    }
  }

  const sections: Buffer[] = [];
  const layouts: PairServiceLayout[][] = [];
  for (const table of tables) {
    const writer = new Writer(limits.packetBytes);
    writer.u16(table.services.length);
    const tableLayout: PairServiceLayout[] = [];
    for (const service of table.services) {
      encodeCompactService(writer, dictionary, service, table.direction);
      tableLayout.push({ id: service.id, markCount: service.marks.length });
    }
    sections.push(writer.finish());
    layouts.push(tableLayout);
  }

  const directory = new Writer(maxDirectoryBytes);
  directory.u32(header.number)
    .text(header.issuer, 24)
    .u16(header.starts)
    .u16(header.ends)
    .u16(dictionary.values.length);
  for (const entry of dictionary.values) {
    directory.text(entry, 96);
  }
  directory.u16(tables.length);
  tables.forEach((table, index) => {
    const section = sections[index]!;
    directory.u8(directionCode(table.direction))
      .u32(section.length)
      .push(digest(section))
      .u16(layouts[index]!.length);
    for (const layout of layouts[index]!) {
      directory.text(layout.id, 24).u8(layout.markCount);
    }
  });
  const directoryBytes = directory.finish();

  const outer = new Writer(limits.packetBytes);
  outer.push(magic).u8(version).u8(0).u32(directoryBytes.length)
    .push(digest(directoryBytes)).push(directoryBytes);
  for (const section of sections) {
    outer.push(section);
  }
  return outer.finish();
}

export function inspectPair(bytes: Buffer): PairInspection {
  if (bytes.length > limits.packetBytes) {
    fail('limit', '双向交接件大于允许大小');
  }
  const root = new Reader(bytes);
  root.magic(magic);
  root.version(version);
  if (root.u8() !== 0) {
    fail('invalid', '双向交接开头有未定义的标记', root.position - 1);
  }
  const directoryLength = root.u32();
  if (directoryLength > maxDirectoryBytes) {
    fail('limit', '双向交接目录超出大小限制', root.position - 4);
  }
  const expectedDirectoryDigest = root.take(digestSize);
  const directoryStart = root.position;
  const directoryBytes = root.take(directoryLength);
  if (!sameDigest(expectedDirectoryDigest, digest(directoryBytes))) {
    fail('checksum', '双向交接目录校验失败，无法识别方向段位置', directoryStart);
  }
  const directoryReader = new Reader(directoryBytes, directoryStart);
  const header: Header = {
    number: directoryReader.u32(),
    issuer: directoryReader.text('发布单位', 24),
    starts: directoryReader.u16(),
    ends: directoryReader.u16(),
  };
  validatePairHeader(header);
  const dictionaryCount = boundedInt(directoryReader.u16(), 0, limits.dictionaryEntries, '站名字典条目数');
  const dictionaryValues: string[] = [];
  for (let i = 0; i < dictionaryCount; i += 1) {
    dictionaryValues.push(directoryReader.text('共用站名', 96));
  }
  const dictionary = new Dictionary();
  dictionary.values.push(...dictionaryValues);
  const directionCount = boundedInt(directoryReader.u16(), 1, limits.pairDirections, '方向数量');
  interface Entry {
    direction: Direction;
    length: number;
    expected: Buffer;
    layouts: readonly PairServiceLayout[];
  }
  const entries: Entry[] = [];
  for (let i = 0; i < directionCount; i += 1) {
    const direction = directionFromCode(directoryReader.u8());
    const length = boundedInt(directoryReader.u32(), 1, limits.packetBytes, '方向段长度');
    const expected = directoryReader.take(digestSize);
    const serviceCount = boundedInt(directoryReader.u16(), 1, limits.services, '方向段行程数量');
    const layouts: PairServiceLayout[] = [];
    for (let j = 0; j < serviceCount; j += 1) {
      layouts.push({
        id: directoryReader.text('固定行程编号', 24),
        markCount: boundedInt(directoryReader.u8(), 2, limits.marks, '站点数'),
      });
    }
    entries.push({ direction, length, expected, layouts });
  }
  directoryReader.end();

  const declared = entries.reduce((total, entry) => total + entry.length, 0);
  if (root.remaining < declared) {
    fail('truncated', '实际双向交接件不足以容纳目录声明的全部方向段', root.position);
  }
  if (root.remaining > declared) {
    fail('trailing', '目录中没有登记双向交接末尾的额外字节', root.position + declared);
  }

  const directions: PairDirection[] = entries.map((entry, index) => {
    const offset = root.position;
    const section = root.take(entry.length);
    const location: PairDirectionLocation = {
      direction: entry.direction,
      index,
      offset,
      length: entry.length,
      digest: entry.expected.toString('hex'),
    };
    const stopRanges: PairStopRange[] = entry.layouts.map(layout => ({
      service: layout.id,
      fromStop: 0,
      toStop: layout.markCount - 1,
    }));
    if (!sameDigest(digest(section), entry.expected)) {
      return {
        ...location,
        status: 'damaged',
        kind: 'checksum',
        detail: `${directionLabel(entry.direction)}方向段校验失败`,
        stopRanges,
        layouts: entry.layouts,
      };
    }
    try {
      const services = decodeDirectionSection(section, dictionary, entry.direction, offset);
      return { ...location, status: 'verified', services, stopRanges: [] };
    } catch (error) {
      if (!(error instanceof ExhibitFault)) {
        throw error;
      }
      return {
        ...location,
        status: 'damaged',
        kind: error.kind,
        detail: error.message,
        stopRanges,
        layouts: entry.layouts,
      };
    }
  });
  root.end();
  return { header, dictionary: dictionaryValues, fingerprint: hexDigest(bytes), totalBytes: bytes.length, directions };
}

export function surveyPair(bytes: Buffer): PairSurvey {
  const inspection = inspectPair(bytes);
  const directions: PairSurveyDirection[] = inspection.directions.map(dir => {
    if (dir.status === 'verified') {
      return {
        direction: dir.direction,
        directionName: directionLabel(dir.direction),
        status: 'verified',
        offset: dir.offset,
        length: dir.length,
        digest: dir.digest,
        serviceCount: dir.services.length,
        stopRanges: [],
      };
    }
    return {
      direction: dir.direction,
      directionName: directionLabel(dir.direction),
      status: 'damaged',
      offset: dir.offset,
      length: dir.length,
      digest: dir.digest,
      serviceCount: dir.stopRanges.length,
      stopRanges: dir.stopRanges,
      reason: dir.kind,
      detail: dir.detail,
    };
  });
  const untrusted = inspection.directions
    .filter((dir): dir is DamagedPairDirection => dir.status === 'damaged')
    .map(dir => ({
      direction: dir.direction,
      start: dir.offset,
      end: dir.offset + dir.length,
      reason: dir.kind,
      detail: dir.detail,
    }));
  return {
    issuer: inspection.header.issuer,
    edition: inspection.header.number,
    source: inspection.fingerprint,
    totalBytes: inspection.totalBytes,
    dictionaryEntries: inspection.dictionary.length,
    directions,
    readableDirections: directions.filter(dir => dir.status === 'verified').length,
    damagedDirections: untrusted.length,
    untrusted,
  };
}

export function formatStopRanges(ranges: readonly PairStopRange[]): string {
  return ranges
    .map(range => `${range.service} 第 ${range.fromStop}–${range.toStop} 站`)
    .join('、');
}

/** 从双向交接件中取出一个方向，重建为可被既有展册工具使用的完整 XTIM 来件。 */
export function extractPairDirection(bytes: Buffer, wanted: Direction): PairDirectionExtract {
  const inspection = inspectPair(bytes);
  const dir = inspection.directions.find(entry => entry.direction === wanted);
  if (!dir) {
    fail('missing', `双向交接件中没有${directionLabel(wanted)}方向`);
  }
  if (dir.status === 'damaged') {
    fail('incomplete',
      `${directionLabel(wanted)}方向尚未通过核验，未验证站次范围：${formatStopRanges(dir.stopRanges)}`,
      dir.offset);
  }
  const edition: Edition = {
    number: inspection.header.number,
    issuer: inspection.header.issuer,
    starts: inspection.header.starts,
    ends: inspection.header.ends,
    services: dir.services.map(service => ({ ...service, direction: wanted })),
  };
  const packet = encodeEdition(edition);
  return {
    bytes: packet,
    edition,
    direction: wanted,
    pairFingerprint: inspection.fingerprint,
    packetFingerprint: hexDigest(packet),
  };
}

/** 把已核验的方向重建为单一展册（默认全部已核验方向），供查询与领取件复用。 */
export function editionFromPair(inspection: PairInspection, wanted?: readonly Direction[]): Edition {
  const codes = wanted ?? inspection.directions.map(dir => dir.direction);
  const services: Service[] = [];
  for (const code of codes) {
    const dir = inspection.directions.find(entry => entry.direction === code);
    if (!dir) {
      fail('missing', `双向交接件中没有${directionLabel(code)}方向`);
    }
    if (dir.status === 'damaged') {
      fail('incomplete',
        `${directionLabel(code)}方向无法重建展册，未验证站次范围：${formatStopRanges(dir.stopRanges)}`,
        dir.offset);
    }
    for (const service of dir.services) {
      services.push({ ...service, direction: code });
    }
  }
  if (services.length === 0) {
    fail('incomplete', '双向交接件没有可重建的行程记录');
  }
  return {
    number: inspection.header.number,
    issuer: inspection.header.issuer,
    starts: inspection.header.starts,
    ends: inspection.header.ends,
    services,
  };
}

export function isPairBytes(bytes: Buffer): boolean {
  return bytes.length >= magic.length && bytes.subarray(0, magic.length).equals(magic);
}
