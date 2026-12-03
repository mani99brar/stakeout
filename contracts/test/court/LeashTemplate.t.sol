// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {LeashDispute} from "../../src/court/LeashDispute.sol";
import {IArbitratorV2, IDisputeTemplateRegistry, IEvidenceModule} from "../../src/court/KlerosInterfaces.sol";
import {MockArbitrator, MockTemplateRegistry, MockEvidenceModule} from "./Mocks.sol";
import {TemplateFixture} from "./TemplateFixture.sol";

/// The contract, given the real template text, registers exactly the template the off-chain code
/// expects for the same case. The expected hash is computed from src/court/dispute-template.json.
contract LeashTemplateTest is Test {
    function test_composesTheSameTemplateAsTheOffChainCode() public {
        bytes memory extraData = abi.encode(uint256(8), uint256(3), uint256(1));
        MockArbitrator arb = new MockArbitrator(extraData, 1);
        MockTemplateRegistry registry = new MockTemplateRegistry();
        MockEvidenceModule evidence = new MockEvidenceModule();
        LeashDispute ld = new LeashDispute(
            IArbitratorV2(address(arb)),
            IDisputeTemplateRegistry(address(registry)),
            IEvidenceModule(address(evidence)),
            extraData,
            address(this),
            1,
            1,
            0,
            TemplateFixture.parts(),
            TemplateFixture.MAPPINGS
        );
        ld.postBond{value: 1}();
        ld.challenge{value: 2}(
            TemplateFixture.SAMPLE_ID, TemplateFixture.SAMPLE_URL, TemplateFixture.SAMPLE_PROMISE, "{}"
        );

        assertEq(keccak256(bytes(registry.lastData())), TemplateFixture.SAMPLE_TEMPLATE_HASH);
        assertEq(registry.lastMappings(), "[]");
        assertEq(ld.templatePart(0), TemplateFixture.PART_0);
        assertEq(ld.templatePart(3), TemplateFixture.PART_3);
    }
}
