/**
 * 双向方向能力的统一入口。
 * 方向枚举与归一化在 ./types.js；两方向共用站名字典的紧凑交接格式在 ./pair.js。
 * 该模块同时以 directional 命名暴露成对接口，便于按“双向记录”语义引用。
 */
export {
  DIRECTIONS,
  DIRECTION_OUT,
  DIRECTION_BACK,
  directionCode,
  directionFromCode,
  directionLabel,
  normalizeDirection,
  serviceDirection,
} from './types.js';
export type { Direction } from './types.js';

export {
  encodePair,
  inspectPair,
  surveyPair,
  extractPairDirection,
  editionFromPair,
  isPairBytes,
  formatStopRanges,
} from './pair.js';
export type {
  PairInput,
  PairDirectionInput,
  PairInspection,
  PairDirection,
  PairSurvey,
  PairSurveyDirection,
  PairStopRange,
  PairDirectionExtract,
  VerifiedPairDirection,
  DamagedPairDirection,
} from './pair.js';

import { encodePair, inspectPair, surveyPair, extractPairDirection } from './pair.js';
import type { PairInput, PairInspection, PairSurvey, PairDirectionExtract } from './pair.js';
import type { Direction } from './types.js';

/** 方向成对记录的编码/检查别名（语义等同 encodePair 等）。 */
export const encodeDirectionBundle = (input: PairInput): Buffer => encodePair(input);
export const inspectDirectionBundle = (bytes: Buffer): PairInspection => inspectPair(bytes);
export const surveyDirectionBundle = (bytes: Buffer): PairSurvey => surveyPair(bytes);
export const extractDirection = (bytes: Buffer, direction: Direction): PairDirectionExtract =>
  extractPairDirection(bytes, direction);
