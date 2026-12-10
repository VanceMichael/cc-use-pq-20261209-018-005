import { compareEditions } from './catalog/transition.js';
import { survey, extractFrame } from './wire/projection.js';
import { EditionBook } from './catalog/edition-book.js';
import { readLocal, writeLocal } from './handover/files.js';
import {
  jsonLimit, parseJson, readEdition, readPairInput, readReceiptRequest, readTransition, readWindow,
} from './handover/input.js';
import { makeReceipt, receiptLimit, verifyReceipt } from './handover/receipt.js';
import { makePairReceipt } from './handover/pair-handover.js';
import { findJourneys } from './journey/display.js';
import { encodeEdition, inspectEdition } from './wire/edition.js';
import {
  editionFromPair, encodePair, extractPairDirection, inspectPair, isPairBytes, surveyPair,
} from './wire/pair.js';
import { ExhibitFault, fail, limits, normalizeDirection } from './wire/types.js';

const help = `铁路展馆的离线展册工具
  pack <展册 JSON> <展册文件>
  inspect <展册文件>
  survey <展册文件>
  extract <展册文件> <行程编号> <输出帧文件>
  compare <换版 JSON> <旧展册文件> <新展册文件>
  find <查询 JSON> <展册文件> [另一展册文件...]
  make-receipt <请求 JSON> <展册文件> <交接件文件>
  verify-receipt <交接件文件>
  pack-pair <双向交接 JSON> <XDIR 文件>
  inspect-pair <XDIR 文件>
  survey-pair <XDIR 文件>
  extract-direction <XDIR 文件> <out|back> <输出 XTIM 文件>
  pair-receipt <请求 JSON> <XDIR 文件> <交接件文件>
方向字段使用 out（去程）或 back（返程）；旧记录省略方向时按去程处理。
日期可写成 YYYY-MM-DD 或自 2026 年 1 月 1 日起的天数。`;

const commandAliases: Readonly<Record<string, string>> = {
  'pack-dir': 'pack-pair',
  'pack-both': 'pack-pair',
  'pack-direction': 'pack-pair',
  'pack-bidirectional': 'pack-pair',
  'pack-two-way': 'pack-pair',
  'pair-pack': 'pack-pair',
  'inspect-dir': 'inspect-pair',
  'pair-inspect': 'inspect-pair',
  'survey-dir': 'survey-pair',
  'pair-survey': 'survey-pair',
  'extract-dir': 'extract-direction',
  'pair-extract': 'extract-direction',
  'dir-receipt': 'pair-receipt',
  'make-pair-receipt': 'pair-receipt',
  'direction-receipt': 'pair-receipt',
};

function expect(args: string[], count: number): void {
  if (args.length !== count) {
    fail('invalid', '命令参数数量不符，使用 --help 查看用法');
  }
}

async function loadBook(paths: string[]): Promise<EditionBook> {
  if (paths.length === 0 || paths.length > 24) {
    fail('invalid', '查询需要 1 至 24 册');
  }
  const book = new EditionBook();
  for (const path of paths) {
    const bytes = await readLocal(path, limits.packetBytes);
    if (isPairBytes(bytes)) {
      // 双向紧凑来件：把已核验的两个方向重建为一册标准 XTIM 后入架。
      const edition = editionFromPair(inspectPair(bytes));
      book.publish(encodeEdition(edition));
    } else {
      book.publish(bytes);
    }
  }
  return book;
}

async function execute(args: string[]): Promise<unknown> {
  const rawCommand = args[0];
  const command = commandAliases[rawCommand ?? ''] ?? rawCommand;
  const inputs = args.slice(1);
  switch (command) {
    case 'pack': {
      expect(inputs, 2);
      const [path, destination] = inputs;
      const value = readEdition(parseJson(await readLocal(path, jsonLimit)));
      const bytes = encodeEdition(value);
      const publication = new EditionBook().publish(bytes);
      await writeLocal(destination, bytes);
      return publication;
    }
    case 'inspect':
      expect(inputs, 1);
      return inspectEdition(await readLocal(inputs[0], limits.packetBytes));
    case 'survey':
      expect(inputs, 1);
      return survey(await readLocal(inputs[0], limits.packetBytes));
    case 'extract': {
      expect(inputs, 3);
      const [path, service, destination] = inputs;
      const { bytes, ...evidence } = extractFrame(await readLocal(path, limits.packetBytes), { service });
      await writeLocal(destination, bytes);
      return evidence;
    }
    case 'compare': {
      expect(inputs, 3);
      const [path, ...editions] = inputs;
      const book = await loadBook(editions);
      const query = readTransition(parseJson(await readLocal(path, jsonLimit)));
      return compareEditions(book, query);
    }
    case 'find': {
      const [query, ...books] = inputs;
      const book = await loadBook(books);
      return findJourneys(book, readWindow(parseJson(await readLocal(query, jsonLimit))));
    }
    case 'make-receipt': {
      expect(inputs, 3);
      const [request, edition, destination] = inputs;
      const book = await loadBook([edition]);
      const bytes = makeReceipt(book, readReceiptRequest(parseJson(await readLocal(request, jsonLimit))));
      const proof = verifyReceipt(bytes);
      await writeLocal(destination, bytes);
      return proof;
    }
    case 'verify-receipt':
      expect(inputs, 1);
      return verifyReceipt(await readLocal(inputs[0], receiptLimit));
    case 'pack-pair': {
      expect(inputs, 2);
      const [path, destination] = inputs;
      const value = readPairInput(parseJson(await readLocal(path, jsonLimit)));
      const bytes = encodePair(value);
      await writeLocal(destination, bytes);
      return surveyPair(bytes);
    }
    case 'inspect-pair':
      expect(inputs, 1);
      return inspectPair(await readLocal(inputs[0], limits.packetBytes));
    case 'survey-pair':
      expect(inputs, 1);
      return surveyPair(await readLocal(inputs[0], limits.packetBytes));
    case 'extract-direction': {
      expect(inputs, 3);
      const [path, directionText, destination] = inputs;
      const direction = normalizeDirection(directionText, '方向');
      const extracted = extractPairDirection(await readLocal(path, limits.packetBytes), direction);
      await writeLocal(destination, extracted.bytes);
      return {
        direction: extracted.direction,
        pairFingerprint: extracted.pairFingerprint,
        packetFingerprint: extracted.packetFingerprint,
        outputBytes: extracted.bytes.length,
        edition: {
          issuer: extracted.edition.issuer,
          number: extracted.edition.number,
          starts: extracted.edition.starts,
          ends: extracted.edition.ends,
          services: extracted.edition.services.map(service => ({ id: service.id, label: service.label })),
        },
      };
    }
    case 'pair-receipt': {
      expect(inputs, 3);
      const [requestPath, pairPath, destination] = inputs;
      const request = readReceiptRequest(parseJson(await readLocal(requestPath, jsonLimit)));
      const pairBytes = await readLocal(pairPath, limits.packetBytes);
      const bytes = makePairReceipt(pairBytes, request);
      const proof = verifyReceipt(bytes);
      await writeLocal(destination, bytes);
      return proof;
    }
    default:
      fail('invalid', '未找到此命令，使用 --help 查看用法');
  }
}

const args = process.argv.slice(2);
if (!args.length || args[0] === '--help' || args[0] === '-h') {
  console.log(help);
} else {
  try {
    console.log(JSON.stringify(await execute(args), null, 2));
  } catch (error) {
    const code = error instanceof ExhibitFault ? error.kind : 'io';
    const at = error instanceof ExhibitFault ? error.at : undefined;
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ code, message, ...(at === undefined ? {} : { at }) }));
    process.exitCode = 1;
  }
}
