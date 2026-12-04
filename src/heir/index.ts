// The heir: how the agent's judgement gets a new version.
//
//   store.ts     versions on disk, and which one is active
//   active.ts    the one loader of the active version and its thresholds
//   version.ts   what a version is, and the validator a candidate must pass
//   record.ts    how the live version's own calls turned out, for the writer
//   writer.ts    the agent drafts a candidate from its own misses and false alarms
//   ghost.ts     the candidate answers beside the live version, in public, moving nothing
//   replays.ts   labelled replays of past incidents, for quiet hours
//   compare.ts   both versions scored over the same cases; the better one is proposed
//   takeover.ts  the switch, once the proposal is in force
export * from './active.js';
export * from './canon.js';
export * from './claude.js';
export * from './compare.js';
export * from './cycle.js';
export * from './genesis.js';
export * from './ghost.js';
export * from './record.js';
export * from './replays.js';
export * from './store.js';
export * from './takeover.js';
export * from './version.js';
export * from './writer.js';
