import { absolute, clock, minutesPerDay, onServiceDay, operates, type Clock } from '../catalog/calendar.js';
import { EditionBook, type EditionKey, type IndexedService } from '../catalog/edition-book.js';
import {
  boundedInt, day, directionCode, directionLabel, normalizeDirection, fail, limits, token,
  serviceDirection, type Direction, type Mark, type Service,
} from '../wire/types.js';

export interface Window {
  readonly issuer: string;
  readonly from: string;
  readonly to: string;
  readonly earliest: Clock;
  readonly latest: Clock;
  readonly label?: string;
  readonly limit?: number;
  /** 只查一个方向；省略时返回册内全部方向。 */
  readonly direction?: Direction;
  /** 按固定路线号过滤（两方向共享同一路线号时不会互相替换）。 */
  readonly route?: string;
}

export interface SelectedJourney {
  readonly stableService: string;
  readonly printedLabel: string;
  readonly origin: number;
  readonly direction: Direction;
  readonly directionCode: number;
  readonly directionName: string;
  readonly route: string;
  readonly edition: EditionKey;
  readonly editionFingerprint: string;
  readonly source: { readonly index: number; readonly offset: number; readonly length: number; readonly digest: string };
  readonly boarding: Visit<'departure'>;
  readonly alighting: Visit<'arrival'>;
  readonly durationMinutes: number;
}

type Visit<T extends string> = {
  readonly station: string;
  readonly name: string;
  readonly stopIndex: number;
} & Record<T, Clock>;

export interface WindowResult {
  readonly total: number;
  readonly entries: readonly SelectedJourney[];
  readonly editionNumbers: readonly number[];
}

export function running(service: Service, origin: number): boolean {
  return origin >= service.firstDay && origin <= service.lastDay
    && operates(service.daysOfWeek, origin);
}

function locate(visit: Mark, stopIndex: number): { station: string; name: string; stopIndex: number } {
  return { station: visit.station, name: visit.name, stopIndex };
}

function result(row: IndexedService, origin: number, left: number, right: number): SelectedJourney {
  const { frame, edition, editionFingerprint } = row;
  const { service } = frame;
  const board = service.marks[left];
  const alight = service.marks[right];
  if (board.departure === null || alight.arrival === null || !board.boards || !alight.alights) {
    fail('invalid', '该行程站点不能办理上车或下车');
  }
  const direction = serviceDirection(service);
  return {
    stableService: service.id,
    printedLabel: service.label,
    origin,
    direction,
    directionCode: directionCode(direction),
    directionName: directionLabel(direction),
    route: service.route ?? service.id,
    edition: { issuer: edition.issuer, number: edition.number },
    editionFingerprint,
    source: { index: frame.index, offset: frame.offset, length: frame.length, digest: frame.digest },
    boarding: { ...locate(board, left), departure: onServiceDay(origin, board.departure) },
    alighting: { ...locate(alight, right), arrival: onServiceDay(origin, alight.arrival) },
    durationMinutes: alight.arrival - board.departure,
  };
}

const maximumWindow = 3 * minutesPerDay;
const maximumResults = 200;
const lookBehind = Math.ceil(limits.maximumOffset / minutesPerDay);

interface NormalizedWindow {
  readonly issuer: string;
  readonly from: string;
  readonly to: string;
  readonly earliest: Clock;
  readonly latest: Clock;
  readonly label?: string;
  readonly limit: number;
  readonly direction?: Direction;
  readonly route?: string;
}

export function checkedWindow(raw: Window): NormalizedWindow {
  const issuer = token(raw.issuer, '发布单位');
  const from = token(raw.from, '上车站');
  const to = token(raw.to, '下车站');
  if (from === to) {
    fail('invalid', '上车和下车站不可相同');
  }
  const earliest = clock(raw.earliest);
  const latest = clock(raw.latest);
  const elapsed = absolute(latest) - absolute(earliest);
  if (elapsed < 0 || elapsed > maximumWindow) {
    fail('invalid', '展台查询时间窗倒置或超过三日');
  }
  const limit = raw.limit === undefined ? 40 : boundedInt(raw.limit, 1, maximumResults, '返回数量');
  const label = raw.label === undefined ? {} : { label: token(raw.label, '展签车号', 18) };
  const direction = raw.direction === undefined ? {} : { direction: normalizeDirection(raw.direction, '查询方向') };
  const route = raw.route === undefined ? {} : { route: token(raw.route, '固定路线号') };
  return { issuer, from, to, earliest, latest, limit, ...label, ...direction, ...route };
}

function lowerOrder(left: SelectedJourney, right: SelectedJourney): number {
  return absolute(left.boarding.departure) - absolute(right.boarding.departure)
    || absolute(left.alighting.arrival) - absolute(right.alighting.arrival)
    || left.stableService.localeCompare(right.stableService)
    || left.boarding.stopIndex - right.boarding.stopIndex
    || left.direction.localeCompare(right.direction)
    || left.edition.number - right.edition.number;
}

class OrderedJourneys {
  readonly items: SelectedJourney[] = [];
  total = 0;

  constructor(private readonly maximum: number) {}

  add(item: SelectedJourney): void {
    this.total += 1;
    let first = 0;
    let last = this.items.length;
    while (first < last) {
      const middle = first + Math.floor((last - first) / 2);
      if (lowerOrder(item, this.items[middle]) < 0) {
        last = middle;
      } else {
        first = middle + 1;
      }
    }
    if (first < this.maximum) {
      this.items.splice(first, 0, item);
      if (this.items.length > this.maximum) {
        this.items.pop();
      }
    }
  }
}

function fromService(
  indexed: IndexedService,
  origin: number,
  window: NormalizedWindow,
  selected: OrderedJourneys,
): void {
  const { service } = indexed.frame;
  if (!running(service, origin)) {
    return;
  }
  if (window.direction !== undefined && serviceDirection(service) !== window.direction) {
    return;
  }
  if (window.route !== undefined && service.route !== window.route) {
    return;
  }
  const min = absolute(window.earliest) - origin * minutesPerDay;
  const max = absolute(window.latest) - origin * minutesPerDay;
  let destination = -1;
  for (let index = service.marks.length - 1; index >= 0; index -= 1) {
    const mark = service.marks[index];
    if (mark.alights && mark.station === window.to) {
      destination = index;
    }
    if (destination > index && mark.boards && mark.station === window.from
        && mark.departure !== null && mark.departure >= min && mark.departure <= max) {
      selected.add(result(indexed, origin, index, destination));
    }
  }
}

export function findJourneys(book: EditionBook, input: Window): WindowResult {
  const window = checkedWindow(input);
  const ranked = new OrderedJourneys(window.limit);
  const editionNumbers = new Set<number>();
  for (let origin = Math.max(0, window.earliest.day - lookBehind); origin <= window.latest.day; origin += 1) {
    const edition = book.forDay(window.issuer, origin);
    if (!edition) {
      continue;
    }
    editionNumbers.add(edition.key.number);
    const candidates = window.label === undefined
      ? book.all(edition.key, window.direction)
      : book.forLabel(edition.key, window.label, window.direction);
    for (const indexed of candidates) {
      fromService(indexed, origin, window, ranked);
    }
  }
  return { entries: ranked.items, total: ranked.total, editionNumbers: [...editionNumbers].sort((a, b) => a - b) };
}

export interface JourneySelection {
  readonly edition: EditionKey;
  readonly service: string;
  readonly origin: number;
  readonly boardAt: number;
  readonly leaveAt: number;
  /** 显式方向可防止共享路线号的两个方向被互相替换。 */
  readonly direction?: Direction;
  readonly route?: string;
}

export function describeJourney(book: EditionBook, selection: JourneySelection): SelectedJourney {
  const origin = day(selection.origin);
  const indexed = book.forService(selection.edition, selection.service);
  if (!indexed || !running(indexed.frame.service, origin)) {
    fail('missing', '指定冻结版次在该日没有这趟行程');
  }
  const actualDirection = serviceDirection(indexed.frame.service);
  if (selection.direction !== undefined && selection.direction !== actualDirection) {
    fail('mismatch',
      `行程 ${selection.service} 属于${directionLabel(actualDirection)}，不能按${directionLabel(selection.direction)}领取`);
  }
  // 领取凭证里的路线号取“显式 route，否则固定行程 ID”的解析值，重放时按同一规则核对。
  const actualRoute = indexed.frame.service.route ?? indexed.frame.service.id;
  if (selection.route !== undefined && selection.route !== actualRoute) {
    fail('mismatch', `行程 ${selection.service} 不属于固定路线 ${selection.route}`);
  }
  const end = indexed.frame.service.marks.length - 1;
  const left = boundedInt(selection.boardAt, 0, end, '上车站位置');
  const right = boundedInt(selection.leaveAt, 0, end, '下车站位置');
  if (left >= right) {
    fail('invalid', '下车站应在上车站之后');
  }
  return result(indexed, origin, left, right);
}
