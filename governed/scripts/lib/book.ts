// The leash book's interface, and its compiled code read from the Foundry build (run `forge build` first).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, parseAbi, parseAbiParameters, type Hex } from 'viem';
import { VENUES_HASH, type LeashValues } from './values.js';

export const BOOK_ABI = parseAbi([
  'struct Leash { uint64 maxTotalCents; uint64 maxGradeACents; uint64 maxGradeBCents; uint64 maxGradeCCents; uint64 maxMovingCents; uint16 securityFloor; uint16 lossStopBps; bytes32 venuesHash; }',
  'constructor(address account_, Leash first, bytes32 judgement_)',
  'function account() view returns (address)',
  'function leash() view returns (Leash)',
  'function leashVersion() view returns (uint64)',
  'function leashSince() view returns (uint64)',
  'function judgement() view returns (bytes32)',
  'function judgementVersion() view returns (uint64)',
  'function judgementSince() view returns (uint64)',
  'function cut(uint64 maxTotalCents, uint64 maxGradeACents, uint64 maxGradeBCents, uint64 maxGradeCCents, uint64 maxMovingCents, uint16 securityFloor, uint16 lossStopBps)',
  'function raise(uint64 maxTotalCents, uint64 maxGradeACents, uint64 maxGradeBCents, uint64 maxGradeCCents, uint64 maxMovingCents, uint16 securityFloor, uint16 lossStopBps, bytes32 venuesHash)',
  'function handover(bytes32 next)',
  'event LeashChanged(uint64 indexed version, bool raised, Leash leash)',
  'event JudgementChanged(uint64 indexed version, bytes32 previous, bytes32 next)',
  'error OnlyAccount()',
  'error NoAccount()',
  'error NoJudgement()',
  'error NotALeash(bytes32 field)',
  'error RaisesALimit(bytes32 field)',
  'error NothingChanged()',
]);

export function bookBytecode(): Hex {
  const path = fileURLToPath(new URL('../../out/LeashBook.sol/LeashBook.json', import.meta.url));
  const artifact = JSON.parse(readFileSync(path, 'utf8')) as { bytecode: { object: Hex } };
  return artifact.bytecode.object;
}

export const leashStruct = (l: LeashValues) => ({ ...l, venuesHash: VENUES_HASH });

/** The arguments of `cut`, ABI-encoded without the selector, as the account wants them. */
export function cutParams(l: LeashValues): Hex {
  return encodeAbiParameters(parseAbiParameters('uint64, uint64, uint64, uint64, uint64, uint16, uint16'), [
    l.maxTotalCents,
    l.maxGradeACents,
    l.maxGradeBCents,
    l.maxGradeCCents,
    l.maxMovingCents,
    l.securityFloor,
    l.lossStopBps,
  ]);
}

/** The arguments of `raise`, ABI-encoded without the selector. */
export function raiseParams(l: LeashValues, venuesHash: Hex = VENUES_HASH): Hex {
  return encodeAbiParameters(parseAbiParameters('uint64, uint64, uint64, uint64, uint64, uint16, uint16, bytes32'), [
    l.maxTotalCents,
    l.maxGradeACents,
    l.maxGradeBCents,
    l.maxGradeCCents,
    l.maxMovingCents,
    l.securityFloor,
    l.lossStopBps,
    venuesHash,
  ]);
}

/** The argument of `handover`, ABI-encoded without the selector. */
export const handoverParams = (version: Hex): Hex => encodeAbiParameters(parseAbiParameters('bytes32'), [version]);
