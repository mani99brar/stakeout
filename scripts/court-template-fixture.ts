// Rewrites the Solidity test fixture from src/court/dispute-template.json. Run it after changing the
// template: tsx scripts/court-template-fixture.ts. It touches one local file and no network.
import { writeFileSync } from 'node:fs';
import { FIXTURE_PATH, renderSolidityFixture } from '../src/court/fixture.js';

writeFileSync(new URL(`../${FIXTURE_PATH}`, import.meta.url), renderSolidityFixture());
console.log(`wrote ${FIXTURE_PATH}`);
