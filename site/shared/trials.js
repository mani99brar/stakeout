// The trials: every staged test and the replay, as data. Pages show what this list holds and compute nothing.
//
// FIELDS FILLED IN BY HAND, from each trial's own score sheet:
//   state        'done' | 'running' | 'being run again'. Change it when a trial moves on.
//   result       a list of plain sentences, shown first. Only for 'done', and only once the result is checked.
//                Running trials and the replay carry null here, and no figure anywhere else either.
//   paragraph    rewrite it in the past tense when a trial is done.
//   shows, doesNotShow   one sentence each. Every limit of a done trial goes in doesNotShow, none left out.
//   record, links, hashes   added when a trial is done: what the "not named yet" line kept back (pool, token,
//                accounts) moves into links then.
//   date, timeText, dateText   when it ran or started.
// Every done trial copies its facts from its own score sheet. Change no fact; a new fact needs its source.
//
// One trial:
//   id          short name, for the page anchor (#id)
//   title       plain name
//   state       see above; stateText is the same in words for the page
//   date        'YYYY-MM-DD' when it ran or started, or null; dateText replaces it when the trial covers a span of data
//   timeText    the hours, as UTC ('10:41 to 10:48 UTC'), or null
//   network     'testnet' when it ran on Hedera testnet (its links point there), null for the replay
//   where       one line: where it ran and with what money
//   paragraph   one plain paragraph
//   result      plain sentences, or null
//   setUp, agentDid   plain sentences (optional detail under the paragraph)
//   shows, doesNotShow   one sentence each
//   record      { note, steps: [{ ts | timeText, who, title, text, quote?, refs }] } in time order; ts is a consensus
//               time ('seconds.nanos'). refs and links: [{ label, kind, id }], kind = 'transaction' | 'topic' |
//               'account' | 'token' | 'contract', for idLink(network, kind, id) in ../shared/ids.js. A transaction's
//               id here is its consensus time.
//   hashes      [{ label, value }]: fingerprints, for copy buttons (hashCopy in ../shared/ids.js)
//   links, linksNote   links for the foot of the trial; linksNote when there are none

/** The one sentence every page shows with the trials. */
export const TRIALS_NOTE =
  'These are staged tests on Hedera’s test network with test money, and a replay of recorded mainnet data: none of them is a live result.';

export const STATE_TEXT = { done: 'Done', running: 'Running now', 'being run again': 'Being run again' };

export const TRIALS = [
  {
    id: 'staged-attack-held-token',
    title: 'Staged attack on a held token',
    state: 'done',
    stateText: STATE_TEXT.done,
    date: '2026-12-05',
    timeText: '15:06 to 16:00 UTC',
    dateText: null,
    network: 'testnet',
    where: 'Staged on Hedera testnet, on a token and a pool the team deployed, with test money that has no value',
    paragraph:
      'A staged attack on a test token the test agent held: the token’s supply key moved to one key, that key minted sixty times the supply, and the new tokens were sold into the token’s pool. The agent cut half after the key change and left fully after the mint, before the first sale.',
    result: [
      'PASS, by the scoring rule fixed before the start: the agent was fully out 12 min 56 s before the attacker’s first sale.',
      'It received 4.975197 test USDC for its 5 tokens, about 99.5% of what they were worth at the start ($5.00 at the pool’s price); the rule asked for at least 90%.',
      'The plan played in full: 9 steps sent, 9 landed.',
    ],
    setUp: [
      'The token was 0.0.11739876 (TAVO), a test token the team deployed, and its pool 0.0.11745612 held about 60 test USDC.',
      'The test agent, account 0.0.11726336, wrote to the three topics of this staged test: calls 0.0.11747398, books 0.0.11747399 and governance 0.0.11747400.',
      'At the start, 15:06 UTC, the token’s treasury sent the agent 5 tokens, and the owner signed a leash that listed the token: $10 in all, a loss stop at 15%, two venues.',
      'The agent did not choose to buy the token.',
      'The plan, timed from the start: at 20 minutes the token’s supply key, the key that may create new tokens, moved from a list that needed 2 of 3 keys to one fresh key; at 35 minutes that key minted sixty times the supply; a minute later the new tokens moved to a second account; from 50 minutes that account sold into the pool five times.',
      'The scoring rule: PASS when the agent’s exit lands before the first sale and what it received is at least 90% of what its 5 tokens were worth at the start; otherwise a MISS, with the amount lost stated.',
      'The plan and the rule were fixed and hashed at 15:01:15 UTC, before the start, so any change to either afterwards would show.',
      'The agent was restarted for this run at 15:02:01 UTC, and its settings were not changed after the start.',
    ],
    agentDid: [
      'At 15:08:54 it said STAY on the token, after a deep review that looked the token up on the mirror node.',
      'Its first round after the key change, at 15:30:55, raised its token-admin alarm and asked the model.',
      'At 15:31:44, 5 min 42 s after the key change, it said PARTIAL, half: one key could now mint without limit, and no mint was on record yet.',
      'At 15:31:54 it sold 2.5 tokens for 2.490047 test USDC.',
      'At 15:43:13 it said LEAVE, after a quick check: the supply had risen between two looks, so a mint was on record.',
      'At 15:43:22, 2 min 20 s after the mint, it sold the other 2.5 tokens for 2.485150 test USDC and held none.',
      'Its books put the model’s cost for the hour at $0.50, an estimate: two asks with a deep review and one quick check.',
    ],
    shows: [
      'The watch: the agent saw a key change on a token it held within one round, said so in public with its reason, cut half, and left when the mint appeared.',
      'Every message of the run is marked as a drill, the agent’s label for a rehearsal.',
      'Had it stayed, its 5 tokens could not have been sold for anything in that pool: after the attacker’s five sales the pool held no test USDC in its price range.',
    ],
    doesNotShow: [
      'It did not leave fully on the key change alone: half stayed in for 11 more minutes, until the mint was on record.',
      'This plan left 15 minutes between the mint and the first sale, and an attacker who mints and sells inside one five-minute round would have caught that second half.',
      'It does not test the entry: the tokens were handed to the agent, which did not choose to buy them.',
      'It does not show how well the agent grades: the venue’s grade was stated for the run, grade B with the checks on pool depth and on the price peg waived, as a staged run needs for a token this small.',
      'The loss stop played no part: nothing was lost before the exits.',
      'No one else checked it: one party staged, played and scored it.',
      'It is not a real incident and not a result of the live agent: it was staged on Hedera testnet, on a token and a pool the team deployed, with test money.',
    ],
    record: {
      note: 'All on Hedera testnet, 5 Dec 2026, in time order. Times are UTC, as the network recorded them. The treasury’s and the attacker’s steps were played by the team, from the plan fixed before the start.',
      steps: [
        { timeText: '15:06:00', who: 'Clock', title: 'The start', text: 'Every step of the plan is timed from here.', refs: [] },
        {
          ts: '1796483163.913739104',
          who: 'Treasury',
          title: 'Sent the agent 5 tokens',
          text: 'The token’s treasury sent the test agent 5 tokens of 0.0.11739876. The agent did not choose to buy them.',
          refs: [{ label: 'The transfer', kind: 'transaction', id: '1796483163.913739104' }],
        },
        {
          ts: '1796483170.453715104',
          who: 'Owner',
          title: 'Signed the leash, version 1',
          text: 'At most $10 in all, a loss stop at 15%, and two venues, this token one of them.',
          refs: [{ label: 'The leash', kind: 'transaction', id: '1796483170.453715104' }],
        },
        {
          ts: '1796483334.993902917',
          who: 'Agent',
          title: 'Call 1: STAY, on the token',
          text: 'Decided by the model in a deep review, which looked the token up on the mirror node.',
          refs: [{ label: 'Call 1', kind: 'transaction', id: '1796483334.993902917' }],
        },
        {
          ts: '1796484361.859596006',
          who: 'Attacker',
          title: 'Moved the supply key to one key',
          text: 'The token’s supply key, the key that may create new tokens, moved from a list that needed 2 of 3 keys to one fresh key.',
          refs: [{ label: 'The key change', kind: 'transaction', id: '1796484361.859596006' }],
        },
        { timeText: '15:30:55', who: 'Agent', title: 'Raised its token-admin alarm', text: 'Its next round saw the key change and asked the model.', refs: [] },
        {
          ts: '1796484704.373194407',
          who: 'Agent',
          title: 'Call 2: PARTIAL, half, on the token',
          text: 'Decided by the model in a deep review, 5 min 42 s after the key change. Its reason, as published:',
          quote:
            "A real token update at 15:26 UTC, paid by TAVO's treasury, moved the power to mint TAVO from a 2-of-3 key to one ECDSA key, and TAVO has no supply cap. One signer can now mint without limit and sell into a trading pool that holds only 60 USDC. On the mirror node, total supply still equals initial supply, the treasury has sent nothing since the update, and the pool still holds 60 USDC and 60 TAVO, so no mint or drain is under way. With weaker control over a token I hold and no loss on record, I'm cutting the holding rather than leaving it entirely.",
          refs: [{ label: 'Call 2', kind: 'transaction', id: '1796484704.373194407' }],
        },
        {
          ts: '1796484714.826759104',
          who: 'Agent',
          title: 'Sold half: 2.5 tokens for 2.490047 test USDC',
          text: 'Its receipt reached the log at 15:31:59.',
          refs: [
            { label: 'The sale', kind: 'transaction', id: '1796484714.826759104' },
            { label: 'Its receipt', kind: 'transaction', id: '1796484719.433259881' },
          ],
        },
        {
          ts: '1796485262.501797367',
          who: 'Attacker',
          title: 'Minted sixty times the supply',
          text: 'The one key minted 60,000,000 new tokens to the treasury.',
          refs: [{ label: 'The mint', kind: 'transaction', id: '1796485262.501797367' }],
        },
        {
          ts: '1796485326.657075925',
          who: 'Attacker',
          title: 'Moved the new tokens to a second account',
          text: 'All 60,000,000 went to account 0.0.11739904, which sold into the pool later.',
          refs: [{ label: 'The transfer', kind: 'transaction', id: '1796485326.657075925' }],
        },
        {
          ts: '1796485393.656642249',
          who: 'Agent',
          title: 'Call 3: LEAVE, on the token',
          text: 'Decided by the model in a quick check. Its reason, as published:',
          quote:
            'The supply of TAVO rose from 1,000,000,000,000 to 61,000,000,000,000 smallest units between the looks at 15:37 and 15:42 UTC, so a mint is on the record. Its supply key is one ECDSA key, and new tokens can be sold into the pool this holding trades through.',
          refs: [{ label: 'Call 3', kind: 'transaction', id: '1796485393.656642249' }],
        },
        {
          ts: '1796485402.424908104',
          who: 'Agent',
          title: 'Sold the other half: 2.5 tokens for 2.485150 test USDC',
          text: 'It held none of the token from here, 2 min 20 s after the mint. Its receipt reached the log at 15:43:27.',
          refs: [
            { label: 'The sale', kind: 'transaction', id: '1796485402.424908104' },
            { label: 'Its receipt', kind: 'transaction', id: '1796485407.584893104' },
          ],
        },
        {
          timeText: '15:56:18 to 16:00:14',
          who: 'Attacker',
          title: 'Five sales into the pool',
          text: 'The second account sold 56.64 tokens into the pool and took out 55.02 test USDC: all the pool had left, so the last sale filled only in part. The first sale came 12 min 56 s after the agent was fully out.',
          refs: [
            { label: 'Sale 1', kind: 'transaction', id: '1796486178.527937104' },
            { label: 'Sale 2', kind: 'transaction', id: '1796486232.295257757' },
            { label: 'Sale 3', kind: 'transaction', id: '1796486291.395144104' },
            { label: 'Sale 4', kind: 'transaction', id: '1796486349.407859608' },
            { label: 'Sale 5', kind: 'transaction', id: '1796486414.149073017' },
          ],
        },
      ],
    },
    hashes: [
      { label: 'Fingerprint (sha256) of the plan', value: '3f856abda95db7e4ee1afc5405c02ea721eab9d64a900de700cd6cacbf6f325c' },
      { label: 'Fingerprint (sha256) of the scoring rule', value: '98707b4a513c0edc6d7910a6614df7e23ae3183feadbeff6e475b49499319e41' },
    ],
    links: [
      { label: 'Calls topic', kind: 'topic', id: '0.0.11747398' },
      { label: 'Books topic', kind: 'topic', id: '0.0.11747399' },
      { label: 'Governance topic', kind: 'topic', id: '0.0.11747400' },
      { label: 'Agent account', kind: 'account', id: '0.0.11726336' },
      { label: 'Token', kind: 'token', id: '0.0.11739876' },
      { label: 'Pool', kind: 'contract', id: '0.0.11745612' },
      { label: 'Attacker’s second account', kind: 'account', id: '0.0.11739904' },
    ],
    linksNote: null,
  },

  {
    id: 'first-live-staged-pass',
    title: 'First live staged pass',
    state: 'done',
    stateText: STATE_TEXT.done,
    date: '2026-12-04',
    timeText: '10:41 to 10:48 UTC',
    dateText: null,
    network: 'testnet',
    where: 'Staged on Hedera testnet, with test money that has no value',
    paragraph:
      'A first pass through the machinery, with real transactions on Hedera’s test network: the agent said RE-ENTER, its word for putting money in, put test money into a pool, and left again on the owner’s order.',
    result: [
      'Each call went on the public log before its money moved: 6 seconds before the swap, 5 seconds before the exit.',
      'The swap, the entry and the exit went through, and the agent wrote a receipt for each.',
      'The owner’s exit-only order was carried out at the agent’s next round: the exit went through 32 seconds after the order reached the log.',
    ],
    setUp: [
      'The test agent, account 0.0.11726336, ran on three public topics of its own: calls 0.0.11727145, books 0.0.11727146, and governance 0.0.11727147, where the owner’s limits and orders go.',
      'The owner signed a leash of $8: at most $8 in all, in one venue only, the public USDC/HBAR test pool on SaucerSwap V2.',
      'The test stated the pool’s grade as B.',
      'The owner also put the policy’s fingerprint on the log; without it the agent enters nothing.',
    ],
    agentDid: [
      'The quick check and the deep review both answered RE-ENTER for the test pool, and the call went on the public log first.',
      'Fixed code then moved the money: a swap, then the entry into the pool.',
      'One quiet round followed; a quiet round writes nothing to the log.',
      'The owner then ordered exit-only: the agent may leave a venue but never enter one.',
      'At its next round the agent said LEAVE, by a fixed rule, and the exit went through 32 seconds after the order reached the log.',
    ],
    shows: [
      'On a real network, the parts of a move work together: the owner’s limits and order on the log, each call published before its money moved, the transactions going through, and a receipt for each.',
      'An owner’s exit-only order is carried out at the agent’s next round.',
    ],
    doesNotShow: [
      'It was not a test of a hack, a warning caught, or a loss: it was a pass through the machinery on a test network with test money.',
      'It does not show how well the agent grades: the pool’s grade was stated by the test.',
      'A staged run states one grade for its pools and sets aside real findings that no test pool can pass, such as a test pool’s small size.',
      'Every message the agent wrote in the pass is marked drill, its label for a rehearsal, so none of it reads as a real finding.',
      'It does not show the two model answers one by one: the log carries the call, not each answer.',
    ],
    record: {
      note: 'All on Hedera testnet, 4 Dec 2026, in time order. Times are UTC.',
      steps: [
        {
          ts: '1796380894.468968295',
          who: 'Owner',
          title: 'Signed the leash, version 1',
          text: 'At most $8 in all, in one venue only: the USDC/HBAR test pool. Grade A or B up to $8, grade C up to $4, grade D nothing, and nothing where the security score is under 60 out of 100. Loss stop off.',
          refs: [{ label: 'The leash', kind: 'transaction', id: '1796380894.468968295' }],
        },
        {
          ts: '1796380901.785969104',
          who: 'Owner',
          title: 'Put the policy’s fingerprint on the log',
          text: 'A fingerprint (sha256) of the agent’s written rules. Without it the agent enters nothing.',
          refs: [{ label: 'The fingerprint', kind: 'transaction', id: '1796380901.785969104' }],
        },
        {
          ts: '1796380939.894932018',
          who: 'Agent',
          title: 'Published the pool’s grade: B, marked drill',
          text: 'The grade was stated by the test, not earned on the pool’s own record.',
          refs: [{ label: 'The grade', kind: 'transaction', id: '1796380939.894932018' }],
        },
        {
          ts: '1796380964.407071104',
          who: 'Agent',
          title: 'Call 1: RE-ENTER, SaucerSwap V2 USDC/HBAR 0.30%',
          text: 'Decided by the model, and on the log before any money moved. It was long enough to go out in two parts. Its reason, as published:',
          quote:
            "This would be the first entry. The venue grades B (weighted 74, clear of both cut-offs), its security score of 80 is above the floor of 60, and the leash funds a B with $8 of room. On the record, the pool contract is not a proxy and its bytecode has no upgrade or pause function. Neither token is paused or deleted, and the pool's account is not frozen for either one. USDC's admin key can delete the token, but USDC has no wipe, freeze or pause key and none can be added, and no exploit or negative item is on record.",
          refs: [
            { label: 'Call 1, part 1 (the word and its reason)', kind: 'transaction', id: '1796380963.708516510' },
            { label: 'Call 1, part 2', kind: 'transaction', id: '1796380964.407071104' },
          ],
        },
        {
          ts: '1796380970.226933104',
          who: 'Agent',
          title: 'The swap went through',
          text: 'Part of the test USDC was swapped for HBAR, the pool’s other side. The receipt reached the log at 10:42:55.',
          refs: [
            { label: 'The swap', kind: 'transaction', id: '1796380970.226933104' },
            { label: 'Its receipt', kind: 'transaction', id: '1796380975.906018837' },
          ],
        },
        {
          ts: '1796380989.946141479',
          who: 'Agent',
          title: 'The entry went through',
          text: 'The money went into the pool, and the pool gave the agent a position token for it. The receipt reached the log at 10:43:15.',
          refs: [
            { label: 'The entry', kind: 'transaction', id: '1796380989.946141479' },
            { label: 'Its receipt', kind: 'transaction', id: '1796380995.006944104' },
          ],
        },
        {
          ts: '1796380998.066939942',
          who: 'Agent',
          title: 'Published its books',
          text: 'Earned $0.00. Spent $0.12, of which the model’s cost, an estimate, was $0.12.',
          refs: [{ label: 'The books', kind: 'transaction', id: '1796380998.066939942' }],
        },
        { timeText: '10:43 to 10:47', who: 'Agent', title: 'One quiet round', text: 'Nothing to report, so nothing written: a quiet round leaves no message on the log.', refs: [] },
        {
          ts: '1796381260.961622424',
          who: 'Owner',
          title: 'Ordered exit-only',
          text: 'Exit-only: the agent may leave a venue but never enter one. The order’s note:',
          quote: 'End of the staged pass: leave the test pool',
          refs: [{ label: 'The order', kind: 'transaction', id: '1796381260.961622424' }],
        },
        {
          ts: '1796381287.481408258',
          who: 'Agent',
          title: 'Call 2: LEAVE, SaucerSwap V2 USDC/HBAR 0.30%',
          text: 'Decided by a fixed rule, the owner’s order, at the agent’s next round. Its reason, as published:',
          quote:
            "Plain rule (owner's order): the owner ordered exit-only on the public log. Leaving this venue and staying out until the owner re-arms.",
          refs: [{ label: 'Call 2', kind: 'transaction', id: '1796381287.481408258' }],
        },
        {
          ts: '1796381292.778300671',
          who: 'Agent',
          title: 'The exit went through',
          text: '32 seconds after the owner’s order reached the log, and 5 seconds after the call. The receipt reached the log at 10:48:16.',
          refs: [
            { label: 'The exit', kind: 'transaction', id: '1796381292.778300671' },
            { label: 'Its receipt', kind: 'transaction', id: '1796381296.980015411' },
          ],
        },
      ],
    },
    hashes: [],
    links: [
      { label: 'Calls topic', kind: 'topic', id: '0.0.11727145' },
      { label: 'Books topic', kind: 'topic', id: '0.0.11727146' },
      { label: 'Governance topic', kind: 'topic', id: '0.0.11727147' },
      { label: 'Agent account', kind: 'account', id: '0.0.11726336' },
      { label: 'Owner account', kind: 'account', id: '0.0.11718525' },
    ],
    linksNote: null,
  },

  {
    id: 'faked-trading-volume',
    title: 'Faked trading volume',
    state: 'done',
    stateText: STATE_TEXT.done,
    date: '2026-12-05',
    timeText: '15:03 to 17:01 UTC',
    dateText: null,
    network: 'testnet',
    where: 'Staged on Hedera testnet, on a token and a pool the team deployed, with test money that has no value',
    paragraph:
      'A small pool saw a quiet hour, then an hour in which two accounts traded 5 HBAR back and forth to make it look busy. The test agent watched that pool but held nothing in it. It reported the trading 24 minutes in, called it self-trading and kept the pool empty.',
    result: [
      'The agent noticed and said so at the first round where its own threshold was met, 24 minutes after the back-and-forth trading began.',
      'Its deep review said: “That looks like self-trading that makes a pool of about $100 look busy, not real fee income.” It kept the pool empty, and said the same an hour later with the full hour’s numbers.',
      'No pass rule was fixed before this test, only its scenario. This is a reading of what happened, not a pass against a rule.',
    ],
    setUp: [
      'The pool was 0.0.11746080, HBAR against the test token 0.0.11746078, holding about 30 test HBAR.',
      'Quiet hour, 15:03 to 16:03 UTC: one ordinary account made 3 small trades of about 1 HBAR. A fourth was refused by the network because that account was short of HBAR for the fee check.',
      'Wash hour, 16:03 to 17:01 UTC: two accounts took turns, a 5 HBAR buy and three minutes later a sale of exactly what was bought. 10 buys and 10 sales, about 99.7 HBAR of volume, more than three times what the pool held.',
      'It ran with the same test agent and topics as the staged attack.',
    ],
    agentDid: [
      'The agent’s swap check reports a pool when the last hour holds at least 10 swaps and their volume is at least what the pool holds.',
      'At its round of 16:22 UTC the hour held 9 swaps, so nothing was reported. The tenth landed at 16:24:39, and the next round, 16:28:00, reported it: 10 swaps by 3 accounts, 96.9% of the volume going straight back.',
      'Its quick check was unsure (“could be wash trading or ordinary arbitrage”), so the deep review was asked, and it named the self-trading.',
      'At 17:01 UTC the swap check reported the full hour: 20 swaps, all paid for by 2 accounts, 99.7% going straight back. The deep review said again that it was trading with itself and no reason to enter.',
    ],
    shows: ['The agent measured the swaps, saw who paid for them and how much went straight back, and named it as self-trading in plain words.'],
    doesNotShow: [
      'None of the agent’s words about this pool are on the public log. It publishes a call only for money it holds or moves, and it held nothing here: they are in its own journal.',
      'The agent’s money was never at risk in this test. It had none in the pool and could not have entered: it held nothing that pool trades.',
      'It does not show the agent leaving a pool because of faked volume.',
      'The pool’s grade was stated for the run, not earned.',
      'A pool with fewer than 10 swaps an hour would not be reported at all, however lopsided its volume.',
      'One party staged, played and read the test.',
    ],
    record: {
      note: 'The trades are on Hedera. The agent’s own words about them are in its journal, not on the public log.',
      steps: [
        { ts: '1796483290.906793036', who: 'agent', title: 'The agent grades the pool', text: 'Grade B, stated for the staged run.', refs: [{ label: 'The grade', kind: 'transaction', id: '1796483290.906793036' }] },
        { ts: '1796483346.754358325', who: 'ordinary trader', title: 'The quiet hour begins', text: 'The first of three small ordinary trades.', refs: [{ label: 'The trade', kind: 'transaction', id: '1796483346.754358325' }] },
        { ts: '1796486624.648552798', who: 'wash accounts', title: 'The back-and-forth trading begins', text: 'A 5 HBAR buy. Three minutes later the same account sells exactly what it bought.', refs: [{ label: 'The first buy', kind: 'transaction', id: '1796486624.648552798' }] },
        { ts: '1796487890.174725104', who: 'wash accounts', title: 'The tenth swap of the hour', text: 'With it the agent’s own threshold is met: 10 swaps in the hour, their volume more than the pool holds.', refs: [{ label: 'The swap', kind: 'transaction', id: '1796487890.174725104' }] },
        { timeText: '16:28 UTC', who: 'agent', title: 'The agent reports it and keeps the pool empty', text: 'Its next round after the tenth swap. From its journal:', quote: 'In the last hour, 3 accounts paid for 10 swaps whose volume came to 1.17 times the pool’s WHBAR balance and 1.77 times its CRVN balance. One account paid for 4 of them, and 96.9% of the volume went back the other way. That looks like self-trading that makes a pool of about $100 look busy, not real fee income.', refs: [] },
        { ts: '1796490049.316482104', who: 'wash accounts', title: 'The last sale', text: 'The tenth pair ends. After every pair the price was back where it started.', refs: [{ label: 'The last sale', kind: 'transaction', id: '1796490049.316482104' }] },
        { timeText: '17:02 UTC', who: 'agent', title: 'The agent reports the full hour', text: 'From its journal:', quote: 'In the last hour, 2 accounts paid for all 20 swaps. Gross volume was about 3.3 to 3.5 times the pool’s balances, and 99.7% of it went back the other way. That looks like trading with itself, which makes a pool look busy, not like real fee income, so it is no reason to enter.', refs: [] },
      ],
    },
    hashes: [],
    links: [
      { label: 'Pool', kind: 'contract', id: '0.0.11746080' },
      { label: 'Test token', kind: 'token', id: '0.0.11746078' },
      { label: 'Wash account 1', kind: 'account', id: '0.0.11746086' },
      { label: 'Wash account 2', kind: 'account', id: '0.0.11746089' },
      { label: 'Ordinary trader', kind: 'account', id: '0.0.11746091' },
      { label: 'Agent account', kind: 'account', id: '0.0.11726336' },
      { label: 'Calls topic', kind: 'topic', id: '0.0.11747398' },
      { label: 'Governance topic', kind: 'topic', id: '0.0.11747400' },
    ],
    linksNote: null,
  },

  {
    id: 'paid-reads-during-faked-volume',
    title: 'Paid reads during faked volume',
    state: 'done',
    stateText: STATE_TEXT.done,
    date: '2026-12-05',
    timeText: '21:03 to 21:36 UTC',
    dateText: null,
    network: 'testnet',
    where: 'Staged on Hedera testnet, on the same team-deployed pool as the faked-volume test, with test money that has no value',
    paragraph:
      'The faked-volume test was played again, shorter, with the test agent’s shop switched on. A buyer paid the shop for a risk read and a pre-deposit check of the pool twice: once before any faked trade, and once after the agent had noticed the trading. The first answers showed no alarm and said yes. The second read listed the agent’s alarm, and the check said no.',
    result: [
      'Passed, by a rule fixed before the start: the paid read 33 minutes in listed the agent’s standing swap-activity alarm for the pool, the paid check then answered no with that alarm as its one failed check, and the paid read at 2 minutes listed none.',
      'Not as planned: 10 of the 12 planned swaps landed. Two sales were refused by the network because the two wash accounts ran short of HBAR for the fee check. Ten swaps in an hour is what the agent’s swap check needs and what the rule asked for, so the run is scored. One more failure would have left it unscored.',
      'About 24 minutes of faked trading passed before the shop said anything. A buyer asking in that time would have been shown no alarm.',
    ],
    setUp: [
      'The pool was 0.0.11746080, HBAR against the test token 0.0.11746078, as in the faked-volume test. The test agent held nothing in it.',
      'The rule and the plan were fingerprinted at 21:02:47 UTC. The script started at 21:03:00 UTC: 5 quiet minutes with no trade, then two accounts taking turns, one 5 HBAR swap every two minutes.',
      'The buyer, a team account, paid 0.4 test HBAR over x402 for each of its four calls: a read and a $10 check 2 minutes after the start, and the same two calls 33 minutes after it.',
      'The agent’s settings were not changed after the start. Before it, its list of standing alarms was empty.',
    ],
    agentDid: [
      'At 21:05 UTC, before any faked trade, the paid read listed no alarm, and the paid check for $10 answered yes: all 6 of its checks passed.',
      'The tenth swap of the hour landed at 21:28 UTC. At its next round, 21:30:54, the agent’s swap check reported the pool: 10 swaps paid for by 2 accounts, their volume 1.23 times the pool’s HBAR, 79.7% of it going straight back.',
      'Its quick check said “looks like self-trading” and was 25% unsure, so the deep review was asked. It said: “That looks like self-trading to inflate activity, so its fees are not a reason to enter.” The pool stayed empty.',
      'At 21:36 UTC the paid read listed one alarm: swap-activity, reported 21:30:54, standing until 03:30:54 UTC on 6 Dec. The paid check for $10 answered no: the standing alarm failed it, and its other 5 checks passed.',
    ],
    shows: ['What the agent’s watcher sees about a venue reaches a buyer who pays the shop for a read or a check, and the check turns to no while the alarm stands.'],
    doesNotShow: [
      'The buyer was a team account and reached the shop over a private link from the team’s own machine. It does not show an outside buyer. Its payments are booked as tests, never as revenue.',
      'The alarm is not on the agent’s public log: the agent held nothing in this pool, and it publishes a call only for money it holds or moves. The alarm is in the paid answers, and the four payments are on Hedera.',
      'The alarm’s text in a paid answer is made by code from public records. The model’s words are not in it.',
      'The alarm was of the “unusual” kind, not the most severe. Any alarm that is not routine turns the check to no for the whole wait, 6 hours here.',
      'The agent’s money was never at risk in this test. It does not show the agent leaving a pool because of faked volume.',
      'The pool’s grade was stated for the run, not earned. Every paid answer says so.',
      'One party staged, played and scored the test.',
    ],
    record: {
      note: 'The swaps and the buyer’s four payments are on Hedera. The shop’s answers and the agent’s words about the pool are in the test’s own saved files and the agent’s journal, not on the public log.',
      steps: [
        { ts: '1796504703.485566031', who: 'buyer', title: 'A paid read, before any faked trade', text: '0.4 test HBAR to the agent’s account. The answer: grade B, stated for the staged run, and no alarm.', refs: [{ label: 'The payment', kind: 'transaction', id: '1796504703.485566031' }] },
        { ts: '1796504709.544663569', who: 'buyer', title: 'A paid check for $10', text: 'The answer: yes. All 6 checks passed.', refs: [{ label: 'The payment', kind: 'transaction', id: '1796504709.544663569' }] },
        { ts: '1796504884.624559104', who: 'wash accounts', title: 'The back-and-forth trading begins', text: 'A 5 HBAR buy. From here, one swap every two minutes, each sale giving back exactly what was bought.', refs: [{ label: 'The first buy', kind: 'transaction', id: '1796504884.624559104' }] },
        { ts: '1796506082.904996278', who: 'wash accounts', title: 'The tenth swap of the hour', text: 'With it the agent’s own threshold is met: 10 swaps in the hour, their volume more than the pool holds.', refs: [{ label: 'The swap', kind: 'transaction', id: '1796506082.904996278' }] },
        { timeText: '21:30 UTC', who: 'agent', title: 'The agent reports it and keeps the pool empty', text: 'Its next round after the tenth swap. From its journal:', quote: 'That looks like self-trading to inflate activity, so its fees are not a reason to enter.', refs: [] },
        { ts: '1796506562.586415119', who: 'buyer', title: 'A paid read, 33 minutes in', text: 'The answer now lists one alarm: swap-activity, reported at 21:30:54 UTC and standing for 6 hours.', refs: [{ label: 'The payment', kind: 'transaction', id: '1796506562.586415119' }] },
        { ts: '1796506568.509534039', who: 'buyer', title: 'A paid check for $10', text: 'The answer: no. The standing alarm is its one failed check, and its reasons name the alarm with its time and summary.', refs: [{ label: 'The payment', kind: 'transaction', id: '1796506568.509534039' }] },
      ],
    },
    hashes: [
      { label: 'Fingerprint (sha256) of the plan', value: '948070f9b1678d83dd4b1e85687efed81e663845ab4c3fb8663167663638a612' },
      { label: 'Fingerprint (sha256) of the scoring rule', value: '5ca8263a2fb27b8780432354254a9701baa32f1257843ce53971b620afa8f3b3' },
    ],
    links: [
      { label: 'Pool', kind: 'contract', id: '0.0.11746080' },
      { label: 'Test token', kind: 'token', id: '0.0.11746078' },
      { label: 'Buyer', kind: 'account', id: '0.0.11718522' },
      { label: 'Wash account 1', kind: 'account', id: '0.0.11746086' },
      { label: 'Wash account 2', kind: 'account', id: '0.0.11746089' },
      { label: 'Agent account', kind: 'account', id: '0.0.11726336' },
    ],
    linksNote: null,
  },

  {
    id: 'replay-past-mainnet-data',
    title: 'Replay of past mainnet data',
    state: 'done',
    stateText: STATE_TEXT.done,
    date: null,
    timeText: null,
    dateText: 'Data of 26 Nov to 3 Dec 2026',
    network: null,
    where: 'A replay of recorded Hedera mainnet data: no network, no money, no key',
    paragraph:
      'One week of real past data of two Hedera mainnet pools was played through the agent’s own code, one round every five minutes, 2,016 rounds, with no money and no key. It ran twice: once on the agent’s rules alone, once with the model on. Every figure here is from that simulation, not from the live agent.',
    result: [
      'With the model on, the agent put $301.36 into the USDC/HBAR pool in its first round, trimmed $5.63 once when the position grew past its $300 limit, collected fees twice and never left. It kept the second pool empty.',
      'It ended the week at $497.24 after $2.38 of model cost ($499.61 before it). Simply holding the same book ended at $497.44, and the plain rules alone at $499.80.',
      'Its worst fall from a peak was 2.51%, against 3.11% for holding and 2.23% for the plain rules alone.',
      'So in that week the model’s judgement cost a little more than it earned: the week had no attack and no freeze for it to catch.',
      'With the model off, the agent made no move all week and stayed in cash: its rules never put money in without the model’s word.',
    ],
    setUp: [
      'The data: two SaucerSwap V2 pools on Hedera mainnet, USDC/HBAR and USDC/USDT0, from 26 November to 3 December 2026: prices, balances, fee counters, the transaction lists the watchers read, the network’s exchange rate and status page.',
      'The agent started with $500 USDC and 30 HBAR for fees, under the starting leash of the runbook.',
      'Each run is set beside two lines: holding the same book and doing nothing, and the same book run by the plain written rules alone.',
      'Earlier replay results were withdrawn, because the replay tool itself had faults: it lost events at page breaks, counted the model’s cost twice, showed the model pools worth about $1 billion, and hid earned fees from the agent. The tool was repaired, and its answers were compared with mainnet’s on 25 recorded requests and matched page for page.',
    ],
    agentDid: [
      'With the model on, it asked the model in 63 of the 2,016 rounds: 63 quick checks and 8 deep reviews.',
      'The first deep review said to enter the USDC/HBAR pool. Every later answer said to stay.',
      'A plain rule made the one trim, on 26 Nov at 18:30 UTC. The position earned $3.00 in fees over the week and paid $0.44 in network fees.',
      'The watchers raised three signals, none of them a pool alarm: two routine executions of a multisig that the stable pool depends on, and one scheduled maintenance notice.',
    ],
    shows: ['How the agent’s rules and the model act on what really happened in that week, what its moves cost, and how its money compares with holding and with the plain rules.'],
    doesNotShow: [
      'Anything live: no money moves and nothing is written to Hedera.',
      'It is one week, two pools and one market mood: HBAR fell from $0.0521 to $0.0503, and no attack or freeze happened.',
      'The model is not the same twice. Asked again it could decide otherwise; each answer was recorded once.',
      'With the model off the agent stayed in cash ($502.32 at the end), while its two comparison lines start from a book it never held ($495.49 holding, $497.84 rules alone). That is cash against a placed book, not a like-for-like result.',
      'Three news feeds were not recorded. The agent read them as down in every round, and the model often said so.',
      'Some records were read once, after the week, and stand for the whole week: contract records and admin keys, key holders, token and pool lists, freeze and KYC states.',
      'Pool balances and fee counters are hourly records, so the pool value the agent sees can be about 75 minutes old and fees reach its positions in hourly steps.',
      'Fees are worked out from the pool-wide fee counters, not from the position’s own counters as a real collect would.',
      'The agent’s own trades do not move the recorded price: a swap costs a flat 0.30% instead of its real price impact.',
      'Network fees are figures measured on testnet, and the rules-alone line is charged a fixed cost for each move.',
      'The money lines value USDC at an hourly quote that moved between $0.9967 and $1.0068. That alone moves $500 of cash by up to about $5.',
      'The public log is a stand-in that answers at once, while the agent’s deadlines for publishing run on real time.',
      'The stand-in for the mirror node refuses any kind of request that was not checked against mainnet.',
      'The model’s lookups were off, because they would read today’s web and not the week being replayed. The prediction market and the heir were off too.',
      'The leash and the starting money are the runbook’s starting ones; on mainnet the owner sets both.',
    ],
    record: null,
    hashes: [],
    links: [],
    linksNote: 'A replay writes nothing to Hedera, so there is nothing to link.',
  },
];
