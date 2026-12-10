import { EditionBook } from '../catalog/edition-book.js';
import { encodeEdition } from '../wire/edition.js';
import { editionFromPair, inspectPair } from '../wire/pair.js';
import { fail } from '../wire/types.js';
import { makeReceipt, type ReceiptRequest } from './receipt.js';

/**
 * 从 XDIR 双向交接件为（一个或多个）方向出具 XCVR 领取件。
 * 只重建请求实际涉及且已核验的方向：返程段损坏时，只要去程已核验，
 * 去程领取件仍可生成；回执内嵌的来源足以离线重放校验。
 */
export function makePairReceipt(pairBytes: Buffer, request: ReceiptRequest): Buffer {
  const inspection = inspectPair(pairBytes);
  const wanted = new Set(request.selections.map(selection => {
    if (selection.direction !== undefined) {
      return selection.direction;
    }
    const owner = inspection.directions.find(dir => dir.status === 'verified'
      && dir.services.some(service => service.id === selection.service));
    if (!owner) {
      fail('missing', `双向交接件中找不到展签选择 ${selection.service} 所属的已核验方向`);
    }
    return owner.direction;
  }));
  const edition = editionFromPair(inspection, [...wanted]);
  const source = encodeEdition(edition);
  const book = new EditionBook();
  book.publish(source);
  return makeReceipt(book, request);
}
