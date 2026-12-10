import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { cutover, oldLast } from './synthetic.js';
import { EditionBook } from '../src/catalog/edition-book.js';
import { compareEditions } from '../src/catalog/transition.js';
import { describeJourney, findJourneys } from '../src/journey/display.js';
import { makeReceipt, verifyReceipt } from '../src/handover/receipt.js';
import { encodeEdition } from '../src/wire/edition.js';
import {
  encodePair, extractPairDirection, inspectPair, surveyPair, type PairInput,
} from '../src/wire/pair.js';
import type { Edition, Mark, Service } from '../src/wire/types.js';

/**
 * 双向示范线路 DEMO/LOOP 的合成场景。
 * 两个方向拥有各自显式编写的到离时刻与停站次序——返程表不是去程表反转：
 * 站数不同、时刻不同、同一站名的重复位置与上下车权限也不同。
 */
export const demoIssuer = 'DEMO';
export const demoOldNumber = 71;
export const demoNewNumber = 72;
export const demoOldStart = oldLast - 7;
export const demoNewEnd = cutover + 6;
export const demoRoute = 'LOOP';

export function stop(
  station: string,
  name: string,
  arrival: number | null,
  departure: number | null,
  access?: { readonly boards?: boolean; readonly alights?: boolean },
): Mark {
  return {
    station,
    name,
    arrival,
    departure,
    boards: access?.boards ?? departure !== null,
    alights: access?.alights ?? arrival !== null,
  };
}

/** 去程：正门展台 GATE → 东厢展台 EAST；RIVER 在第 3、7 站经过两次。 */
export function outOld(): Service {
  return {
    id: 'LOOP-OUT', label: 'D-101', route: demoRoute, direction: 'out',
    firstDay: demoOldStart, lastDay: oldLast, daysOfWeek: 127,
    marks: [
      stop('GATE', '正门展台', null, 1380),
      stop('SPINE', '主轴展台', 1400, 1405),
      stop('HALLA', '甲馆展台', 1425, 1430),
      stop('RIVER', '河边展台', 1450, 1455),
      stop('YARD', '松场展台', 1480, 1485),
      stop('HILL', '山架展台', 1510, 1515),
      stop('PLAZA', '广场展台', 1540, 1545),
      stop('RIVER', '河边展台', 1570, 1575, { boards: false, alights: true }),
      stop('EAST', '东厢展台', 1600, null),
    ],
  };
}

/** 返程：东厢展台 EAST → 正门展台 GATE；HALLA/PLAZA 各经过两次，第 7 站只许上车。 */
export function backOld(): Service {
  return {
    id: 'LOOP-BACK', label: 'D-202', route: demoRoute, direction: 'back',
    firstDay: demoOldStart, lastDay: oldLast, daysOfWeek: 127,
    marks: [
      stop('EAST', '东厢展台', null, 1260),
      stop('PLAZA', '广场展台', 1290, 1295),
      stop('HILL', '山架展台', 1325, 1330),
      stop('YARD', '松场展台', 1360, 1365),
      stop('RIVER', '河边展台', 1400, 1405),
      stop('HALLA', '甲馆展台', 1435, 1440),
      stop('SPINE', '主轴展台', 1470, 1475),
      stop('HALLA', '甲馆展台', 1500, 1505, { boards: true, alights: false }),
      stop('PLAZA', '广场展台', 1530, 1535),
      stop('GATE', '正门展台', 1565, null),
    ],
  };
}

/** 新版去程：车号改挂 D-301，全部时刻后移 10 分钟。 */
export function outNew(): Service {
  const old = outOld();
  const shift = (value: number | null): number | null => (value === null ? null : value + 10);
  return {
    ...old,
    label: 'D-301',
    firstDay: cutover,
    lastDay: demoNewEnd,
    marks: old.marks.map(mark => ({
      ...mark,
      arrival: shift(mark.arrival),
      departure: shift(mark.departure),
    })),
  };
}

/** 新版返程：车号与停站时刻均不变，换版时应报告 unchanged。 */
export function backNew(): Service {
  return { ...backOld(), firstDay: cutover, lastDay: demoNewEnd };
}

export function demoOldEdition(): Edition {
  return {
    issuer: demoIssuer, number: demoOldNumber, starts: demoOldStart, ends: oldLast,
    services: [outOld(), backOld()],
  };
}

export function demoNewEdition(): Edition {
  return {
    issuer: demoIssuer, number: demoNewNumber, starts: cutover, ends: demoNewEnd,
    services: [outNew(), backNew()],
  };
}

export function demoPairInput(): PairInput {
  const edition = demoOldEdition();
  return {
    issuer: edition.issuer, number: edition.number, starts: edition.starts, ends: edition.ends,
    directions: [
      { direction: 'out', services: [outOld()] },
      { direction: 'back', services: [backOld()] },
    ],
  };
}

export interface DirectionalSummary {
  outMidnightLabel: string;
  outOrigin: number;
  outEdition: number;
  outBoardMinute: number;
  backLabels: string[];
  backBoardStops: number[];
  backBoardMinutes: number[];
  outChange: string[];
  backChange: string[];
  pairBytes: number;
  separateBytes: number;
  pairSmaller: boolean;
  damagedBackRange: string;
  outboundReceiptLabel: string;
  outboundReceiptDirection: string;
}

export function runDirectionalAcceptance(): DirectionalSummary {
  const shelf = new EditionBook();
  const oldPacket = encodeEdition(demoOldEdition());
  const newPacket = encodeEdition(demoNewEdition());
  shelf.publish(oldPacket);
  shelf.publish(newPacket);

  // 靠近午夜的去程查询：始发日为旧册最后一天 oldLast，按旧册 71 与 D-101 核对。
  const outView = findJourneys(shelf, {
    issuer: demoIssuer, from: 'RIVER', to: 'EAST', direction: 'out',
    earliest: { day: cutover, minute: 0 }, latest: { day: cutover, minute: 180 },
  });
  assert.equal(outView.total, 1);
  const outTicket = outView.entries[0]!;
  assert.equal(outTicket.origin, oldLast);
  assert.equal(outTicket.edition.number, demoOldNumber);
  assert.equal(outTicket.printedLabel, 'D-101');
  assert.equal(outTicket.direction, 'out');
  assert.equal(outTicket.route, demoRoute);
  assert.deepEqual(outTicket.boarding.departure, { day: cutover, minute: 15 });
  assert.deepEqual(outTicket.alighting.arrival, { day: cutover, minute: 160 });

  // 同一时间窗查返程：使用返程自己的时刻表，含第 7 站“只上不下”的重复 HALLA。
  const backView = findJourneys(shelf, {
    issuer: demoIssuer, from: 'HALLA', to: 'GATE', direction: 'back',
    earliest: { day: cutover, minute: 0 }, latest: { day: cutover, minute: 180 },
  });
  assert.equal(backView.total, 2);
  assert.deepEqual(backView.entries.map(item => item.printedLabel), ['D-202', 'D-202']);
  assert.deepEqual(backView.entries.map(item => item.direction), ['back', 'back']);
  assert.deepEqual(backView.entries.map(item => item.boarding.stopIndex), [5, 7]);
  assert.deepEqual(backView.entries.map(item => item.boarding.departure.minute), [0, 65]);

  // 共享路线号也不能把方向互相替换：显式按返程领取去程行程必须被拒。
  assert.throws(
    () => describeJourney(shelf, {
      edition: { issuer: demoIssuer, number: demoOldNumber },
      service: 'LOOP-OUT', origin: oldLast, boardAt: 3, leaveAt: 8, direction: 'back',
    }),
    /属于去程/,
  );
  // 返程查询 RIVER→GATE 在该窗口没有可上车的返程站（返程 RIVER 发车在 23:25）。
  const backRiver = findJourneys(shelf, {
    issuer: demoIssuer, from: 'RIVER', to: 'GATE', direction: 'back',
    earliest: { day: cutover, minute: 0 }, latest: { day: cutover, minute: 180 },
  });
  assert.equal(backRiver.total, 0);

  // 换版报告按方向给出结论：去程变了（车号+时刻），返程未变。
  const change = compareEditions(shelf, {
    previous: { issuer: demoIssuer, number: demoOldNumber },
    next: { issuer: demoIssuer, number: demoNewNumber },
    beforeDay: oldLast, afterDay: cutover,
  });
  const outRow = change.directionReports.find(report => report.direction === 'out')!.rows
    .find(row => row.id === 'LOOP-OUT')!;
  const backRow = change.directionReports.find(report => report.direction === 'back')!.rows
    .find(row => row.id === 'LOOP-BACK')!;
  assert.deepEqual(outRow.changes, ['renumbered', 'minutes']);
  assert.deepEqual(backRow.changes, ['unchanged']);
  const backOnly = compareEditions(shelf, {
    previous: { issuer: demoIssuer, number: demoOldNumber },
    next: { issuer: demoIssuer, number: demoNewNumber },
    beforeDay: oldLast, afterDay: cutover, direction: 'back',
  });
  assert.equal(backOnly.direction, 'back');
  assert.equal(backOnly.rows.length, 1);
  assert.equal(backOnly.rows[0]!.id, 'LOOP-BACK');

  // 两方向同时交接的紧凑件：共享字典后小于两份完整来件之和。
  const pair = encodePair(demoPairInput());
  const outOnlyPacket = encodeEdition({ ...demoOldEdition(), services: [outOld()] });
  const backOnlyPacket = encodeEdition({ ...demoOldEdition(), services: [backOld()] });
  const separateBytes = outOnlyPacket.length + backOnlyPacket.length;
  assert.ok(pair.length < separateBytes, `XDIR ${pair.length} 应小于两份 XTIM 之和 ${separateBytes}`);
  const intactSurvey = surveyPair(pair);
  assert.equal(intactSurvey.readableDirections, 2);
  assert.equal(intactSurvey.damagedDirections, 0);

  // 损坏返程段中部一个字节：去程仍可提取并出具可离线校验的领取件。
  const damaged = Buffer.from(pair);
  const before = inspectPair(damaged);
  const backLocation = before.directions.find(dir => dir.direction === 'back')!;
  assert.equal(backLocation.status, 'verified');
  damaged[backLocation.offset + Math.floor(backLocation.length / 2)] ^= 0x01;
  const damagedSurvey = surveyPair(damaged);
  assert.equal(damagedSurvey.damagedDirections, 1);
  const damagedBack = damagedSurvey.directions.find(dir => dir.direction === 'back')!;
  assert.equal(damagedBack.status, 'damaged');
  assert.deepEqual(damagedBack.stopRanges, [{ service: 'LOOP-BACK', fromStop: 0, toStop: 9 }]);
  assert.equal(damagedSurvey.untrusted[0]!.direction, 'back');
  assert.equal(damagedSurvey.untrusted[0]!.start, backLocation.offset);

  const outExtract = extractPairDirection(damaged, 'out');
  const outShelf = new EditionBook();
  outShelf.publish(outExtract.bytes);
  const receipt = makeReceipt(outShelf, {
    edition: { issuer: demoIssuer, number: demoOldNumber },
    destination: '清晨展台',
    selections: [{ service: 'LOOP-OUT', origin: oldLast, boardAt: 3, leaveAt: 8, direction: 'out' }],
  });
  const proof = verifyReceipt(receipt);
  assert.equal(proof.tickets.length, 1);
  assert.equal(proof.tickets[0]!.printedLabel, 'D-101');
  assert.equal(proof.tickets[0]!.direction, 'out');
  assert.throws(() => extractPairDirection(damaged, 'back'), /未验证站次范围/);

  return {
    outMidnightLabel: outTicket.printedLabel,
    outOrigin: outTicket.origin,
    outEdition: outTicket.edition.number,
    outBoardMinute: outTicket.boarding.departure.minute,
    backLabels: backView.entries.map(item => item.printedLabel),
    backBoardStops: backView.entries.map(item => item.boarding.stopIndex),
    backBoardMinutes: backView.entries.map(item => item.boarding.departure.minute),
    outChange: outRow.changes,
    backChange: backRow.changes,
    pairBytes: pair.length,
    separateBytes,
    pairSmaller: pair.length < separateBytes,
    damagedBackRange: damagedBack.stopRanges.map(range => `${range.service}:${range.fromStop}-${range.toStop}`).join(','),
    outboundReceiptLabel: proof.tickets[0]!.printedLabel,
    outboundReceiptDirection: proof.tickets[0]!.direction,
  };
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) {
  try {
    const summary = runDirectionalAcceptance();
    console.log(JSON.stringify(summary, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  }
}
