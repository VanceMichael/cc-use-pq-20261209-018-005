import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { cutover, night, oldFirst, oldLast } from '../examples/synthetic.js';
import {
  demoIssuer, demoNewNumber, demoOldNumber, demoNewEdition, demoOldEdition,
  demoPairInput, outOld, backOld, runDirectionalAcceptance,
} from '../examples/directional.js';
import { EditionBook } from '../src/catalog/edition-book.js';
import { compareEditions } from '../src/catalog/transition.js';
import { describeJourney, findJourneys } from '../src/journey/display.js';
import { makeReceipt, verifyReceipt } from '../src/handover/receipt.js';
import { readEdition, readPairInput, readTransition } from '../src/handover/input.js';
import { encodeEdition } from '../src/wire/edition.js';
import { decodeService, encodeService } from '../src/wire/service.js';
import { hexDigest } from '../src/wire/bytes.js';
import {
  encodePair, extractPairDirection, inspectPair, surveyPair, type PairInput,
} from '../src/wire/pair.js';
import {
  ExhibitFault, normalizeDirection, serviceDirection,
  type Direction, type Mark, type Service,
} from '../src/wire/types.js';

const cli = fileURLToPath(new URL('../src/main.js', import.meta.url));

function fault(kind: ExhibitFault['kind'], message?: RegExp) {
  return (error: unknown) => error instanceof ExhibitFault && error.kind === kind
    && (!message || message.test(error.message));
}

function invoke(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf-8' });
}

async function directory(context: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'exhibit-direction-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function shelf(): EditionBook {
  const result = new EditionBook();
  result.publish(encodeEdition(demoOldEdition()));
  result.publish(encodeEdition(demoNewEdition()));
  return result;
}

test('双向示范场景的完整自检（查询、跨夜、换版、紧凑件、损坏、领取）', () => {
  const summary = runDirectionalAcceptance();
  assert.equal(summary.outMidnightLabel, 'D-101');
  assert.equal(summary.outOrigin, oldLast);
  assert.equal(summary.outEdition, demoOldNumber);
  assert.equal(summary.outBoardMinute, 15);
  assert.deepEqual(summary.backBoardStops, [5, 7]);
  assert.deepEqual(summary.backBoardMinutes, [0, 65]);
  assert.deepEqual(summary.outChange, ['renumbered', 'minutes']);
  assert.deepEqual(summary.backChange, ['unchanged']);
  assert.equal(summary.pairSmaller, true);
  assert.equal(summary.damagedBackRange, 'LOOP-BACK:0-9');
  assert.equal(summary.outboundReceiptLabel, 'D-101');
  assert.equal(summary.outboundReceiptDirection, 'out');
});

test('方向词归一化且旧帧没有方向尾时保持原对象形状', () => {
  assert.equal(normalizeDirection('out'), 'out');
  assert.equal(normalizeDirection('OUT'), 'out');
  assert.equal(normalizeDirection('去程'), 'out');
  assert.equal(normalizeDirection('forward'), 'out');
  assert.equal(normalizeDirection(0), 'out');
  assert.equal(normalizeDirection('back'), 'back');
  assert.equal(normalizeDirection('返程'), 'back');
  assert.equal(normalizeDirection('RETURN'), 'back');
  assert.equal(normalizeDirection('reverse'), 'back');
  assert.equal(normalizeDirection(1), 'back');
  assert.throws(() => normalizeDirection('sideways'), fault('invalid', /方向/));
  assert.throws(() => normalizeDirection(2), fault('invalid'));

  const legacy = night('N', 'T6', oldFirst, oldLast);
  const legacyDecoded = decodeService(encodeService(legacy));
  assert.deepEqual(legacyDecoded, legacy);
  assert.equal(Object.hasOwn(legacyDecoded, 'direction'), false);
  assert.equal(serviceDirection(legacyDecoded), 'out');

  const directional: Service = { ...legacy, direction: 'back', route: 'LINE-9' };
  const decoded = decodeService(encodeService(directional));
  assert.deepEqual(decoded, directional);
  assert.equal(serviceDirection(decoded), 'back');
});

test('两个方向在跨午夜查询中各自使用始发日、版次与独立时刻', () => {
  const book = shelf();
  // 去程：cutover 当天 00:00–03:00 窗口，只有 oldLast 始发的跨夜去程命中。
  const outView = findJourneys(book, {
    issuer: demoIssuer, from: 'RIVER', to: 'EAST', direction: 'out',
    earliest: { day: cutover, minute: 0 }, latest: { day: cutover, minute: 180 },
  });
  assert.equal(outView.total, 1);
  const out = outView.entries[0]!;
  assert.equal(out.origin, oldLast);
  assert.equal(out.edition.number, demoOldNumber);
  assert.equal(out.printedLabel, 'D-101');
  assert.equal(out.direction, 'out');
  assert.equal(out.route, 'LOOP');
  assert.equal(out.boarding.stopIndex, 3);
  assert.equal(out.alighting.stopIndex, 8);
  assert.deepEqual(out.boarding.departure, { day: cutover, minute: 15 });
  assert.deepEqual(out.alighting.arrival, { day: cutover, minute: 160 });

  // 返程：同一时间窗使用返程自己的 HALLA 时刻，含第 7 站只上不下的重复站。
  const backView = findJourneys(book, {
    issuer: demoIssuer, from: 'HALLA', to: 'GATE', direction: 'back',
    earliest: { day: cutover, minute: 0 }, latest: { day: cutover, minute: 180 },
  });
  assert.equal(backView.total, 2);
  assert.equal(backView.entries[0]?.boarding.stopIndex, 5);
  assert.equal(backView.entries[0]?.boarding.departure.minute, 0);
  assert.equal(backView.entries[1]?.boarding.stopIndex, 7);
  assert.equal(backView.entries[1]?.boarding.departure.minute, 65);
  assert.ok(backView.entries.every(entry => entry.direction === 'back' && entry.origin === oldLast));

  // 不带方向过滤的宽窗查询同时包含两个方向；look-behind 还会带入更早始发日的跨夜车。
  const wideQuery = {
    issuer: demoIssuer, from: 'HILL', to: 'RIVER',
    earliest: { day: oldLast, minute: 0 }, latest: { day: cutover, minute: 180 },
  };
  const wide = findJourneys(book, wideQuery);
  assert.equal(wide.total, 3);
  assert.deepEqual([...new Set(wide.entries.map(entry => entry.direction))].sort(), ['back', 'out']);
  const back = wide.entries.find(entry => entry.direction === 'back' && entry.origin === oldLast)!;
  const outSameOrigin = wide.entries.find(entry => entry.direction === 'out' && entry.origin === oldLast)!;
  assert.equal(back.boarding.stopIndex, 2);
  assert.equal(back.alighting.stopIndex, 4);
  assert.deepEqual(back.boarding.departure, { day: oldLast, minute: 22 * 60 + 10 });
  assert.deepEqual(back.alighting.arrival, { day: oldLast, minute: 23 * 60 + 20 });
  assert.equal(outSameOrigin.boarding.stopIndex, 5);
  assert.equal(outSameOrigin.alighting.stopIndex, 7);
  assert.deepEqual(outSameOrigin.boarding.departure, { day: cutover, minute: 60 + 15 });
  assert.deepEqual(outSameOrigin.alighting.arrival, { day: cutover, minute: 2 * 60 + 10 });
  // 更早始发日的跨夜去程按其自己的始发日与旧册核对，不会被替换成 oldLast 的车。
  assert.ok(wide.entries.some(entry => entry.direction === 'out' && entry.origin === oldLast - 1));

  assert.equal(findJourneys(book, { ...wideQuery, direction: 'out' }).total, 2);
  assert.equal(findJourneys(book, { ...wideQuery, direction: 'back' }).total, 1);
  assert.equal(findJourneys(book, { ...wideQuery, route: 'LOOP' }).total, 3);
  assert.equal(findJourneys(book, { ...wideQuery, route: 'OTHER' }).total, 0);

  // 新版生效后的跨夜查询改按新始发日与新版册核对。
  const nextNight = findJourneys(book, {
    issuer: demoIssuer, from: 'RIVER', to: 'EAST', direction: 'out',
    earliest: { day: cutover + 1, minute: 0 }, latest: { day: cutover + 1, minute: 180 },
  });
  assert.equal(nextNight.total, 1);
  assert.equal(nextNight.entries[0]?.printedLabel, 'D-301');
  assert.equal(nextNight.entries[0]?.edition.number, demoNewNumber);
  assert.equal(nextNight.entries[0]?.origin, cutover);
  assert.equal(nextNight.entries[0]?.boarding.departure.minute, 25);
});

test('返程时刻是显式独立记录，不能由去程到离时刻反推', () => {
  const out = outOld();
  const back = backOld();
  assert.notEqual(out.marks.length, back.marks.length);
  const outMinutes = out.marks.map(m => [m.arrival, m.departure]);
  const backMinutes = back.marks.map(m => [m.arrival, m.departure]);
  assert.notDeepEqual(outMinutes, backMinutes);
  // 关键差异点：去程 RIVER 首停在偏移 1450/1455；返程 RIVER 在 1400/1405，
  // 且返程 HALLA 第 7 站是只上不下的重复站。
  assert.equal(back.marks[4]?.station, 'RIVER');
  assert.equal(back.marks[4]?.arrival, 1400);
  assert.equal(back.marks[4]?.departure, 1405);
  assert.equal(back.marks[7]?.station, 'HALLA');
  assert.equal(back.marks[7]?.boards, true);
  assert.equal(back.marks[7]?.alights, false);
  const decoded = decodeService(encodeService(back));
  assert.deepEqual(decoded.marks.map(m => [m.arrival, m.departure, m.boards, m.alights]),
    back.marks.map(m => [m.arrival, m.departure, m.boards, m.alights]));
});

test('方向与固定路线不符的领取选择会被拒绝，共享路线号不会互相替换', () => {
  const book = shelf();
  assert.throws(() => describeJourney(book, {
    edition: { issuer: demoIssuer, number: demoOldNumber },
    service: 'LOOP-OUT', origin: oldLast, boardAt: 3, leaveAt: 8, direction: 'back',
  }), fault('mismatch', /属于去程/));
  assert.throws(() => describeJourney(book, {
    edition: { issuer: demoIssuer, number: demoOldNumber },
    service: 'LOOP-BACK', origin: oldLast, boardAt: 5, leaveAt: 9, direction: 'out',
  }), fault('mismatch', /属于返程/));
  assert.throws(() => describeJourney(book, {
    edition: { issuer: demoIssuer, number: demoOldNumber },
    service: 'LOOP-OUT', origin: oldLast, boardAt: 3, leaveAt: 8, route: 'WRONG',
  }), fault('mismatch', /不属于固定路线 WRONG/));
  const ok = describeJourney(book, {
    edition: { issuer: demoIssuer, number: demoOldNumber },
    service: 'LOOP-BACK', origin: oldLast, boardAt: 7, leaveAt: 9, direction: 'back',
  });
  assert.equal(ok.boarding.stopIndex, 7);
  assert.equal(ok.boarding.name, '甲馆展台');
});

test('换版报告分别给出两个方向的变化，方向过滤走同一套身份比较', () => {
  const book = shelf();
  const report = compareEditions(book, {
    previous: { issuer: demoIssuer, number: demoOldNumber },
    next: { issuer: demoIssuer, number: demoNewNumber },
    beforeDay: oldLast, afterDay: cutover,
  });
  const outReport = report.directionReports.find(row => row.direction === 'out');
  const backReport = report.directionReports.find(row => row.direction === 'back');
  assert.ok(outReport && backReport);
  assert.equal(outReport.directionName, '去程');
  assert.equal(backReport.directionName, '返程');
  assert.deepEqual(outReport.rows.map(row => row.id), ['LOOP-OUT']);
  assert.deepEqual(outReport.rows[0]?.changes, ['renumbered', 'minutes']);
  assert.deepEqual(backReport.rows[0]?.changes, ['unchanged']);

  const parsed = readTransition({
    issuer: demoIssuer, previous: demoOldNumber, next: demoNewNumber,
    beforeDay: oldLast, afterDay: cutover, direction: '返程',
  });
  assert.equal(parsed.direction, 'back');
  const filtered = compareEditions(book, parsed);
  assert.equal(filtered.direction, 'back');
  assert.deepEqual(filtered.rows.map(row => row.id), ['LOOP-BACK']);
  assert.equal(filtered.directionReports.length, 1);
});

test('只领一个方向时凭证内嵌该方向来源并可离线复核', () => {
  const outPacket = encodeEdition({ ...demoOldEdition(), services: [outOld()] });
  const book = new EditionBook();
  book.publish(outPacket);
  const request = {
    edition: { issuer: demoIssuer, number: demoOldNumber },
    destination: '单向展台',
    selections: [{ service: 'LOOP-OUT', origin: oldLast, boardAt: 3, leaveAt: 8, direction: 'out' as const }],
  };
  const bytes = makeReceipt(book, request);
  const proof = verifyReceipt(bytes);
  assert.equal(proof.editionFingerprint, hexDigest(outPacket));
  assert.equal(proof.tickets[0]?.direction, 'out');
  assert.equal(proof.tickets[0]?.route, 'LOOP');
  assert.ok(!bytes.includes(Buffer.from('LOOP-BACK')));

  const full = shelf();
  const backBytes = makeReceipt(full, {
    edition: { issuer: demoIssuer, number: demoOldNumber },
    destination: '返程展台',
    selections: [{ service: 'LOOP-BACK', origin: oldLast, boardAt: 5, leaveAt: 9, direction: 'back' }],
  });
  const backProof = verifyReceipt(backBytes);
  assert.equal(backProof.tickets[0]?.direction, 'back');
  assert.equal(backProof.tickets[0]?.printedLabel, 'D-202');
});

function longPair(): { pair: Buffer; outPacket: Buffer; backPacket: Buffer; pairInput: PairInput } {
  const count = 60;
  const defs = Array.from({ length: count }, (_, i) => ({
    code: `ST${String(i).padStart(3, '0')}`,
    name: `第${i + 1}号共用站名展台`,
  }));
  const buildMarks = (order: number[], start: number, step: number): Mark[] => order.map((idx, pos) => {
    const base = start + pos * step;
    const def = defs[idx]!;
    if (pos === 0) {
      return { station: def.code, name: def.name, arrival: null, departure: base, boards: true, alights: false };
    }
    if (pos === order.length - 1) {
      return { station: def.code, name: def.name, arrival: base, departure: null, boards: false, alights: true };
    }
    return { station: def.code, name: def.name, arrival: base, departure: base + 5, boards: true, alights: true };
  });
  const outService: Service = {
    id: 'LONG-OUT', label: 'L001', route: 'LONG', direction: 'out',
    firstDay: 0, lastDay: 100, daysOfWeek: 127,
    marks: buildMarks(defs.map((_, i) => i), 600, 20),
  };
  const backService: Service = {
    id: 'LONG-BACK', label: 'L002', route: 'LONG', direction: 'back',
    firstDay: 0, lastDay: 100, daysOfWeek: 127,
    marks: buildMarks(defs.map((_, i) => count - 1 - i), 700, 22),
  };
  const pairInput: PairInput = {
    number: 91, issuer: 'LONG', starts: 0, ends: 100,
    directions: [
      { direction: 'out', services: [outService] },
      { direction: 'back', services: [backService] },
    ],
  };
  const pair = encodePair(pairInput);
  const outPacket = encodeEdition({ number: 91, issuer: 'LONG', starts: 0, ends: 100, services: [outService] });
  const backPacket = encodeEdition({ number: 91, issuer: 'LONG', starts: 0, ends: 100, services: [backService] });
  return { pair, outPacket, backPacket, pairInput };
}

test('共享站名的双向紧凑件比两份完整来件更小且可完整回放', () => {
  const { pair, outPacket, backPacket, pairInput } = longPair();
  assert.ok(pair.length < outPacket.length + backPacket.length,
    `pair=${pair.length} separate=${outPacket.length + backPacket.length}`);
  const inspection = inspectPair(pair);
  assert.equal(inspection.dictionary.length, 2 * 60 + 1);
  for (const dir of inspection.directions) {
    assert.equal(dir.status, 'verified');
    if (dir.status === 'verified') {
      const expected = pairInput.directions.find(table => table.direction === dir.direction)!.services[0]!;
      assert.deepEqual(dir.services[0], expected);
    }
  }
  const survey = surveyPair(pair);
  assert.equal(survey.readableDirections, 2);
  assert.equal(survey.damagedDirections, 0);
  assert.equal(survey.dictionaryEntries, 121);
});

test('返程段损坏时去程仍可领取，并准确给出返程未验证站次范围', () => {
  const pair = encodePair(demoPairInput());
  const intact = inspectPair(pair);
  const back = intact.directions.find(dir => dir.direction === 'back')!;
  const out = intact.directions.find(dir => dir.direction === 'out')!;
  assert.equal(back.status, 'verified');
  assert.equal(out.status, 'verified');

  const damaged = Buffer.from(pair);
  damaged[back.offset + Math.floor(back.length / 2)] ^= 0x01;
  const report = surveyPair(damaged);
  assert.equal(report.damagedDirections, 1);
  assert.equal(report.readableDirections, 1);
  const backReport = report.directions.find(dir => dir.direction === 'back')!;
  assert.equal(backReport.status, 'damaged');
  assert.equal(backReport.reason, 'checksum');
  assert.deepEqual(backReport.stopRanges, [{ service: 'LOOP-BACK', fromStop: 0, toStop: 9 }]);
  assert.equal(report.untrusted[0]?.start, back.offset);
  assert.equal(report.untrusted[0]?.end, back.offset + back.length);

  const inspection = inspectPair(damaged);
  assert.equal(inspection.directions[0]?.status, 'verified');
  const outExtract = extractPairDirection(damaged, 'out');
  assert.equal(outExtract.direction, 'out');
  const book = new EditionBook();
  book.publish(outExtract.bytes);
  const found = findJourneys(book, {
    issuer: demoIssuer, from: 'RIVER', to: 'EAST', direction: 'out',
    earliest: { day: cutover, minute: 0 }, latest: { day: cutover, minute: 180 },
  });
  assert.equal(found.total, 1);
  const receipt = makeReceipt(book, {
    edition: { issuer: demoIssuer, number: demoOldNumber },
    destination: '损坏演练展台',
    selections: [{ service: 'LOOP-OUT', origin: oldLast, boardAt: 3, leaveAt: 8, direction: 'out' }],
  });
  assert.equal(verifyReceipt(receipt).tickets[0]?.printedLabel, 'D-101');
  assert.throws(() => extractPairDirection(damaged, 'back'),
    fault('incomplete', /返程方向尚未通过核验[\s\S]*LOOP-BACK 第 0–9 站/));

  // 对称地损坏去程时，返程提取与领取同样可用。
  const damagedOut = Buffer.from(pair);
  damagedOut[out.offset + Math.floor(out.length / 2)] ^= 0x02;
  const outReport = surveyPair(damagedOut).directions.find(dir => dir.direction === 'out')!;
  assert.deepEqual(outReport.stopRanges, [{ service: 'LOOP-OUT', fromStop: 0, toStop: 8 }]);
  const backExtract = extractPairDirection(damagedOut, 'back');
  assert.equal(backExtract.edition.services[0]?.id, 'LOOP-BACK');
  assert.throws(() => extractPairDirection(damagedOut, 'out'), fault('incomplete', /去程/));
});

test('XDIR 目录受保护且拒绝截断与尾部多余字节', () => {
  const pair = encodePair(demoPairInput());
  const tamperedDirectory = Buffer.from(pair);
  tamperedDirectory[42] ^= 0x01;
  assert.throws(() => inspectPair(tamperedDirectory), fault('checksum', /目录校验/));
  assert.throws(() => inspectPair(pair.subarray(0, pair.length - 5)), fault('truncated'));
  const tail = Buffer.concat([pair, Buffer.from([9])]);
  assert.throws(() => inspectPair(tail), fault('trailing'));
  const badMagic = Buffer.from(pair);
  badMagic[0] = 0x5a;
  assert.throws(() => inspectPair(badMagic), fault('invalid', /识别标记/));
});

test('directional 统一入口与 pair 接口等价', async () => {
  const directional = await import('../src/wire/directional.js');
  assert.equal(directional.normalizeDirection('去程'), 'out');
  const pair = directional.encodeDirectionBundle(demoPairInput());
  const inspection = directional.inspectDirectionBundle(pair);
  assert.equal(inspection.directions.length, 2);
  const survey = directional.surveyDirectionBundle(pair);
  assert.equal(survey.readableDirections, 2);
  const out = directional.extractDirection(pair, 'out');
  assert.equal(out.direction, 'out');
  const { makePairReceipt } = await import('../src/handover/pair-handover.js');
  const receipt = makePairReceipt(pair, {
    edition: { issuer: demoIssuer, number: demoOldNumber },
    destination: '入口测试展台',
    selections: [{ service: 'LOOP-OUT', origin: oldLast, boardAt: 3, leaveAt: 8, direction: 'out' }],
  });
  assert.equal(verifyReceipt(receipt).tickets[0]?.direction, 'out');
});

test('JSON 入口接受展册级方向与多种双向件写法', () => {
  const neutralMarks: Mark[] = [
    { station: 'A', name: '甲站展台', arrival: null, departure: 100, boards: true, alights: false },
    { station: 'B', name: '乙站展台', arrival: 120, departure: null, boards: false, alights: true },
  ];
  const edition = readEdition({
    number: 5, issuer: 'T', starts: '2026-12-01', ends: '2026-12-31', direction: '返程',
    services: [{
      id: 'R1', label: 'X1', firstDay: 335, lastDay: 365, daysOfWeek: 127, marks: neutralMarks,
    }],
  });
  assert.equal(edition.services[0]?.direction, 'back');
  assert.throws(() => readEdition({
    number: 5, issuer: 'T', starts: 335, ends: 365, direction: 'out',
    services: [{
      id: 'R1', label: 'X1', firstDay: 335, lastDay: 365, daysOfWeek: 127,
      direction: 'back', marks: neutralMarks,
    }],
  }), fault('conflict', /矛盾/));

  const table = { services: [{ id: 'R1', label: 'X1', firstDay: 335, lastDay: 365, daysOfWeek: 127, marks: neutralMarks }] };
  const arrayShape = readPairInput({ issuer: 'T', number: 5, starts: 335, ends: 365, directions: [table, { services: [{ ...table.services[0], id: 'R2' }] }] });
  assert.deepEqual(arrayShape.directions.map(d => d.direction), ['out', 'back']);
  const objectShape = readPairInput({
    issuer: 'T', number: 5, starts: 335, ends: 365,
    directions: { 去程: table, 返程: { services: [{ ...table.services[0], id: 'R2' }] } },
  });
  assert.deepEqual(objectShape.directions.map(d => d.direction), ['out', 'back']);
  const keyedFullEditions = readPairInput({
    issuer: 'T', number: 5, starts: 335, ends: 365,
    outbound: { number: 5, issuer: 'T', starts: 335, ends: 365, services: [table.services[0]] },
    return: { number: 5, issuer: 'T', starts: 335, ends: 365, services: [{ ...table.services[0], id: 'R2' }] },
  });
  assert.deepEqual(keyedFullEditions.directions.map(d => d.direction), ['out', 'back']);
  assert.throws(() => readPairInput({ issuer: 'T', number: 5, starts: 335, ends: 365, out: table }), /必须同时提供/);
});

test('CLI 双向工作流：打包、损坏普查、方向提取、查询、领取与换版', async context => {
  const dir = await directory(context);
  const pairJson = join(dir, 'pair.json');
  const pairPath = join(dir, 'pair.xdir');
  const damagedPath = join(dir, 'damaged.xdir');
  const outXtim = join(dir, 'out.xtim');
  const backXtim = join(dir, 'back.xtim');
  const outQuery = join(dir, 'out-query.json');
  const receiptRequest = join(dir, 'receipt.json');
  const receiptPath = join(dir, 'receipt.xcvr');
  const pairReceiptPath = join(dir, 'pair-receipt.xcvr');
  const oldJson = join(dir, 'old.json');
  const newJson = join(dir, 'new.json');
  const oldBin = join(dir, 'old.bin');
  const newBin = join(dir, 'new.bin');
  const compareJson = join(dir, 'compare.json');

  await writeFile(pairJson, JSON.stringify(demoPairInput()));
  const packed = invoke('pack-pair', pairJson, pairPath);
  assert.equal(packed.status, 0, packed.stderr);
  const packedReport = JSON.parse(packed.stdout);
  assert.equal(packedReport.damagedDirections, 0);
  assert.equal(packedReport.readableDirections, 2);

  const pairBytes = await readFile(pairPath);
  const backLocation = inspectPair(pairBytes).directions.find(dir => dir.direction === 'back')!;
  const damaged = Buffer.from(pairBytes);
  damaged[backLocation.offset + 10] ^= 0x01;
  await writeFile(damagedPath, damaged);

  const surveyed = invoke('survey-pair', damagedPath);
  assert.equal(surveyed.status, 0, surveyed.stderr);
  const surveyJson = JSON.parse(surveyed.stdout);
  assert.equal(surveyJson.damagedDirections, 1);
  assert.deepEqual(
    surveyJson.directions.find((d: { direction: string }) => d.direction === 'back').stopRanges,
    [{ service: 'LOOP-BACK', fromStop: 0, toStop: 9 }],
  );

  const extractBad = invoke('extract-direction', damagedPath, 'back', backXtim);
  assert.equal(extractBad.status, 1);
  assert.equal(JSON.parse(extractBad.stderr).code, 'incomplete');
  assert.match(JSON.parse(extractBad.stderr).message, /未验证站次范围/);
  assert.equal((await rm(backXtim, { force: true })), undefined);

  const extractOut = invoke('extract-direction', damagedPath, 'out', outXtim);
  assert.equal(extractOut.status, 0, extractOut.stderr);
  assert.equal(JSON.parse(extractOut.stdout).direction, 'out');
  assert.equal((await readFile(outXtim)).subarray(0, 4).toString(), 'XTIM');

  await writeFile(outQuery, JSON.stringify({
    issuer: demoIssuer, from: 'RIVER', to: 'EAST', direction: 'out',
    earliest: { day: cutover, minute: 0 }, latest: { day: cutover, minute: 180 },
  }));
  const found = invoke('find', outQuery, outXtim);
  assert.equal(found.status, 0, found.stderr);
  assert.equal(JSON.parse(found.stdout).entries[0].printedLabel, 'D-101');

  // find 也能直接读取完整 XDIR 双向件并按方向过滤。
  const foundPair = invoke('find', outQuery, pairPath);
  assert.equal(foundPair.status, 0, foundPair.stderr);
  assert.equal(JSON.parse(foundPair.stdout).total, 1);
  assert.equal(JSON.parse(foundPair.stdout).entries[0].direction, 'out');

  await writeFile(receiptRequest, JSON.stringify({
    edition: { issuer: demoIssuer, number: demoOldNumber },
    destination: 'CLI 展台',
    selections: [{
      service: 'LOOP-OUT', origin: '2026-12-27', boardAt: 3, leaveAt: 8, direction: 'out',
    }],
  }));
  const made = invoke('make-receipt', receiptRequest, outXtim, receiptPath);
  assert.equal(made.status, 0, made.stderr);
  const verified = invoke('verify-receipt', receiptPath);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).tickets[0].direction, 'out');

  // 直接从“返程已损坏”的 XDIR 为去程出具交接件，仍然成功且可校验。
  const pairMade = invoke('pair-receipt', receiptRequest, damagedPath, pairReceiptPath);
  assert.equal(pairMade.status, 0, pairMade.stderr);
  const pairVerified = invoke('verify-receipt', pairReceiptPath);
  assert.equal(pairVerified.status, 0, pairVerified.stderr);
  assert.equal(JSON.parse(pairVerified.stdout).tickets[0].printedLabel, 'D-101');

  await writeFile(oldJson, JSON.stringify(demoOldEdition()));
  await writeFile(newJson, JSON.stringify(demoNewEdition()));
  assert.equal(invoke('pack', oldJson, oldBin).status, 0);
  assert.equal(invoke('pack', newJson, newBin).status, 0);
  await writeFile(compareJson, JSON.stringify({
    issuer: demoIssuer, previous: demoOldNumber, next: demoNewNumber,
    beforeDay: '2026-12-27', afterDay: '2026-12-28', direction: 'back',
  }));
  const compared = invoke('compare', compareJson, oldBin, newBin);
  assert.equal(compared.status, 0, compared.stderr);
  const compareJsonOut = JSON.parse(compared.stdout);
  assert.equal(compareJsonOut.direction, 'back');
  assert.deepEqual(compareJsonOut.rows.map((row: { id: string }) => row.id), ['LOOP-BACK']);

  const help = invoke('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /pack-pair/);
  assert.match(help.stdout, /extract-direction/);
  assert.match(help.stdout, /out（去程）或 back（返程）/);
});
