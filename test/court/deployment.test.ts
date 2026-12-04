import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/court/cli.js';
import { COURT } from '../../src/court/config.js';
import { LOG_OPTIONS, logNamingProblems, publicLogFromArgs, readDeploymentRecord, resolveDeployment } from '../../src/court/deployment.js';
import { REHEARSAL_LOG } from '../../src/court/fixture.js';
import { loadTemplateText, splitTemplate, type PublicLog } from '../../src/court/template.js';
import { LOG } from './helpers.js';

const CONTRACT = '0x52908400098527886E0F7030069857D2E4169EE7';
const OPTIONS = ['contract', 'deployment', ...LOG_OPTIONS];
const logArgs = (log: PublicLog): string[] => [
  ...['--hedera-network', log.network, '--governance-topic', log.governanceTopic, '--calls-topic', log.callsTopic, '--books-topic', log.booksTopic],
  ...['--agent-account', log.agent, '--owner-account', log.owner, '--arbitrator-account', log.arbitrator],
];
const recordFile = (content: unknown): string => {
  const path = join(mkdtempSync(join(tmpdir(), 'court-deployment-')), 'record.json');
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};

describe("naming the agent's public log on the command line", () => {
  it('takes all seven names', () => {
    expect(publicLogFromArgs(parseArgs(logArgs(REHEARSAL_LOG), [], OPTIONS))).toEqual(REHEARSAL_LOG);
    expect(publicLogFromArgs(parseArgs([], [], OPTIONS))).toBeUndefined();
  });

  it('refuses some names without the others, and a name that is not a Hedera id', () => {
    expect(() => publicLogFromArgs(parseArgs(logArgs(REHEARSAL_LOG).slice(0, 6), [], OPTIONS))).toThrow(/missing: --books-topic --agent-account --owner-account --arbitrator-account/);
    expect(() => publicLogFromArgs(parseArgs(logArgs({ ...REHEARSAL_LOG, network: 'previewnet' as never }), [], OPTIONS))).toThrow(/mainnet or testnet/);
    expect(() => publicLogFromArgs(parseArgs(logArgs({ ...REHEARSAL_LOG, owner: '0xabc' }), [], OPTIONS))).toThrow(/owner account/);
  });
});

describe('the deployment record', () => {
  it('gives the contract and the public log the deploy script wrote', () => {
    const path = recordFile({ chainId: 421614, leashDispute: CONTRACT.toLowerCase(), publicLog: REHEARSAL_LOG, deployedAt: '2026-12-04T00:00:00.000Z' });
    expect(readDeploymentRecord(path)).toEqual({ leashDispute: CONTRACT, publicLog: REHEARSAL_LOG });
    expect(resolveDeployment(parseArgs(['--deployment', path], [], OPTIONS), {})).toEqual({ log: REHEARSAL_LOG, contract: CONTRACT });
  });

  it('is overridden by options and by the environment', () => {
    const path = recordFile({ leashDispute: CONTRACT, publicLog: REHEARSAL_LOG });
    const other = '0x00000000000000000000000000000000000000AA';
    expect(resolveDeployment(parseArgs(['--deployment', path, ...logArgs(LOG)], [], OPTIONS), { STAKEOUT_LEASH_DISPUTE: other })).toEqual({ log: LOG, contract: other });
    expect(resolveDeployment(parseArgs(['--deployment', path, '--contract', CONTRACT], [], OPTIONS), { STAKEOUT_LEASH_DISPUTE: other }).contract).toBe(CONTRACT);
  });

  it('is refused when it is missing, not JSON, or from before the log had seven names', () => {
    expect(readDeploymentRecord(join(tmpdir(), 'no-such-court-record.json'))).toBeUndefined();
    expect(() => resolveDeployment(parseArgs(['--deployment', join(tmpdir(), 'no-such-court-record.json')], [], OPTIONS), {})).toThrow(/no deployment record/);
    expect(() => readDeploymentRecord(recordFile('not json'))).toThrow(/is not JSON/);
    expect(() => readDeploymentRecord(recordFile({ leashDispute: CONTRACT, publicLog: 'topic 0.0.1 on Hedera mainnet, written by account 0.0.2' }))).toThrow(/not written by this version/);
    expect(() => readDeploymentRecord(recordFile({ leashDispute: CONTRACT, publicLog: { ...REHEARSAL_LOG, booksTopic: 'x' } }))).toThrow(/books topic/);
  });
});

describe('checking that a contract names the log a request was read from', () => {
  const parts = splitTemplate(loadTemplateText(), COURT.policyUri, REHEARSAL_LOG);

  it('finds nothing wrong when the names match', () => {
    expect(logNamingProblems(parts, REHEARSAL_LOG)).toEqual([]);
  });

  it('names each thing that differs', () => {
    const differ = (change: Partial<PublicLog>): string => logNamingProblems(parts, { ...REHEARSAL_LOG, ...change }).join('\n');
    expect(differ({ governanceTopic: '0.0.777' })).toContain('not on governance topic 0.0.777');
    expect(differ({ network: 'mainnet' })).toMatch(/not on HashScan for Hedera mainnet/);
    expect(differ({ agent: '0.0.777' })).toContain('agent account 0.0.777');
    expect(differ({ owner: '0.0.777' })).toContain('owner account 0.0.777');
    expect(differ({ arbitrator: '0.0.777' })).toContain('arbitrator account 0.0.777');
    expect(differ({ callsTopic: '0.0.777' })).toContain('calls topic 0.0.777');
    expect(differ({ booksTopic: '0.0.777' })).toContain('books topic 0.0.777');
    // An id that only starts like the right one is not the right one.
    expect(differ({ agent: '0.0.1171776' })).toContain('agent account 0.0.1171776');
  });
});
