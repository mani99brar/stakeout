# The website

The site at https://stakeout-rho.vercel.app, as published: static files with no build step and no server of
its own.

| Folder | Page |
| --- | --- |
| `index.html`, `css/`, `js/`, `img/` | Home |
| `how/` | How it works |
| `live/` | Live: what the agent holds and does right now |
| `agent/` | Agent: who it is, what it may do with the money, how its leash grows, what makes it leave, its owner's switch and the court, with its record and trials |
| `shop/` | Shop: the x402 calls the agent sells |
| `governed/` | Leash: the testnet demo of the leash held on-chain by a governed account |
| `shared/` | The top bar, the Mainnet/Testnet switch, the ids, and the data layer every page reads through |

## Where the data comes from

Every page reads Hedera's public mirror node straight from the reader's browser: the agent's three topics,
its account and its pools. Nothing is stored or computed on a server, and no key is involved.
The Leash page (and its card on Live's test view) reads the governed account from Arbitrum Sepolia's public
RPC the same way, read-only, with its recorded facts in `governed/record.json`.

- `shared/config.js` holds the ids: the mainnet agent, and the test agent's staged runs on testnet. Mainnet is
  the set a page shows first.
- `shared/data/` reads and checks the records and turns them into the plain data the pages show.
- `shared/trials.js` holds the staged tests and the replay, written by hand from each test's score sheet.
  None of them is a live result, and every page that shows them says so.

## Looking at it on your own machine

    python3 -m http.server 8080 --directory site

Then open port 8080 in a browser. The pages read the same public records as the published site.

## The shop's address

`vercel.json` gives the agent's shop a stable address on the site: `/x402` is the mainnet shop and
`/x402-testnet` is the test agent's shop. Each rule forwards to the relay in front of that shop. The relay
addresses are temporary: a relay that restarts gets a new address, and the rules must then be pointed at it
and the site published again.
