// The one place the site's ids live. Data only: the helpers that read it are in sets.js and status.js.
//
// Sets are grouped by network. Mainnet has one set: the live agent, started on 5 Dec 2026. Testnet
// holds the TEST agent's runs, newest first: every one ran with test money, so its calls are never the live agent's
// results. A link whose value is empty is not shown anywhere.
//
// SITE.sets[name] stays a flat lookup with the same fields as before, so status.js and every page that reads it
// keeps working: { label, network, kind ('live' | 'staged'), date, runLabel, agent, owner, topics: { calls, books,
// governance } }. `date` is the run's day (YYYY-MM-DD), `runLabel` the plain words a reader picks the run by.
// SITE.networks lists, per network, its plain label and its set names in the order a reader is offered them.

const ID = /^\d+\.\d+\.\d+$/;

const SETS = {
  mainnet: {
    label: 'Hedera mainnet', network: 'mainnet', kind: 'live', date: '', runLabel: 'The mainnet agent',
    agent: '0.0.10978595', owner: '0.0.10978638', topics: { calls: '0.0.10978620', books: '0.0.10978621', governance: '0.0.10978622' },
  },
  'staged-5dec': {
    label: 'Staged test on testnet, 5 Dec 2026', network: 'testnet', kind: 'staged', date: '2026-12-05', runLabel: 'Staged test, 5 Dec 2026',
    agent: '0.0.11726336', owner: '0.0.11718525', topics: { calls: '0.0.11747398', books: '0.0.11747399', governance: '0.0.11747400' },
  },
  testnet: {
    label: 'Earlier test run on testnet, 5 Dec 2026', network: 'testnet', kind: 'staged', date: '2026-12-05', runLabel: 'Earlier test run, 5 Dec 2026',
    agent: '0.0.11726336', owner: '0.0.11718525', topics: { calls: '0.0.11741006', books: '0.0.11741007', governance: '0.0.11741009' },
  },
  'staged-4dec': {
    label: 'Staged test on testnet, 4 Dec 2026', network: 'testnet', kind: 'staged', date: '2026-12-04', runLabel: 'Staged test, 4 Dec 2026',
    agent: '0.0.11726336', owner: '0.0.11718525', topics: { calls: '0.0.11727145', books: '0.0.11727146', governance: '0.0.11727147' },
  },
};

/** True when a set has every id it needs to be read (agent, owner and the three topics): the same test status.js
 *  makes before it reads. A mainnet set without ids is "not started yet". */
export function setHasIds(set) {
  return !!set && [set.agent, set.owner, set.topics && set.topics.calls, set.topics && set.topics.books, set.topics && set.topics.governance]
    .every((x) => ID.test(String(x || '')));
}

export const SITE = {
  // The set a page shows when the reader has not picked one: mainnet as soon as its ids are filled in, the newest
  // staged test until then. Pages never name a set of their own; they ask currentSet() from sets.js.
  defaultSet: setHasIds(SETS.mainnet) ? 'mainnet' : 'staged-5dec',
  networks: {
    mainnet: { label: 'Mainnet', sets: ['mainnet'] },
    testnet: { label: 'Testnet', sets: ['staged-5dec', 'testnet', 'staged-4dec'] },
  },
  sets: SETS,
  links: { repo: 'https://github.com/mani99brar/stakeout', video: '', shop: 'https://stakeout-rho.vercel.app/x402' },
};
