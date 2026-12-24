// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {VaultBase} from "./VaultBase.t.sol";
import {StardustVault} from "../src/StardustVault.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";

contract VaultSettleTest is VaultBase {
    uint256 constant MSD = 1_000_000; // 1,000 Stardust
    uint256 constant PRICE = 30_000; // 0.03 USDC per Stardust

    event Settled(
        bytes32 indexed id,
        address indexed buyer,
        address indexed seller,
        uint256 msd,
        uint256 cost,
        uint256 fee,
        bool paidDirect
    );

    function _bid(uint256 maxMsd, uint256 priceMicro) internal view returns (StardustVault.Bid memory) {
        return StardustVault.Bid({
            buyer: buyer,
            maxMsd: maxMsd,
            priceMicro: priceMicro,
            expiry: block.timestamp + 1 days,
            nonce: 1
        });
    }

    function _trade(bytes32 id, StardustVault.Bid memory bid, uint256 key, uint256 msd, uint256 priceMicro)
        internal
        view
        returns (StardustVault.Trade memory)
    {
        return StardustVault.Trade({
            id: id,
            bid: bid,
            sig: _sign(key, vault.bidDigest(bid)),
            seller: seller,
            msd: msd,
            priceMicro: priceMicro,
            deadline: block.timestamp + 600
        });
    }

    function _one(StardustVault.Trade memory t) internal pure returns (StardustVault.Trade[] memory arr) {
        arr = new StardustVault.Trade[](1);
        arr[0] = t;
    }

    function _settle(StardustVault.Trade memory t) internal {
        vm.prank(operator);
        vault.settle(_one(t));
    }

    function test_settle_movesFundsAndFee() public {
        _fund(buyer, 100e6);
        StardustVault.Trade memory t = _trade("t1", _bid(MSD, PRICE), buyerKey, MSD, PRICE);

        vm.expectEmit(true, true, true, true);
        emit Settled("t1", buyer, seller, MSD, 30e6, 150_000, true);
        _settle(t);

        assertEq(usdc.balanceOf(seller), 29_850_000);
        assertEq(vault.accruedFees(), 150_000);
        assertEq(vault.balances(buyer), 70e6);
        assertEq(vault.balances(seller), 0);
        assertEq(vault.totalBalances(), 70e6);
        assertEq(usdc.balanceOf(address(vault)), 70e6 + 150_000);
    }

    function test_settle_refusesACostThatIsNotAWholeMicro() public {
        _fund(buyer, 100e6);
        StardustVault.Bid memory bid = _bid(MSD, 30_100);

        // 1 msd at 0.0301 USDC is 30.1 micro-USDC: neither side is rounded against, it is refused.
        StardustVault.Trade[] memory arr = _one(_trade("t1", bid, buyerKey, 1, 30_100));
        vm.prank(operator);
        vm.expectRevert(StardustVault.InexactCost.selector);
        vault.settle(arr);
        assertEq(vault.balances(buyer), 100e6);
        assertEq(vault.filledMsd(vault.bidDigest(bid)), 0);

        // 10 msd at the same price is exactly 301.
        _settle(_trade("t2", bid, buyerKey, 10, 30_100));
        assertEq(vault.balances(buyer), 100e6 - 301);
    }

    /// The audit's case: a bid for 1 Stardust at 0.0001 USDC (100 micro in all) settled in
    /// thousandths. Rounding each piece up would have charged 1,000 micro, ten times the bid.
    function test_attack_manySmallFillsCannotChargeMoreThanTheBidSigned() public {
        _fund(buyer, 100e6);
        StardustVault.Bid memory bid = _bid(1000, 100);

        StardustVault.Trade[] memory dust = _one(_trade("dust", bid, buyerKey, 1, 100));
        vm.prank(operator);
        vm.expectRevert(StardustVault.InexactCost.selector);
        vault.settle(dust);

        // The smallest pieces that do settle at this price add up to exactly the signed total.
        StardustVault.Trade[] memory arr = new StardustVault.Trade[](100);
        for (uint256 i; i < 100; ++i) {
            arr[i] = _trade(bytes32(i + 1), bid, buyerKey, 10, 100);
        }
        vm.prank(operator);
        vault.settle(arr);
        assertEq(vault.filledMsd(vault.bidDigest(bid)), 1000);
        assertEq(100e6 - vault.balances(buyer), 100);
    }

    /// However the operator splits and prices a bid, the buyer is charged exactly
    /// sum(msd x price) / 1000, which is never more than (Stardust filled) x (signed price).
    function testFuzz_settle_totalChargedNeverExceedsSignedPrice(uint256 seed, uint256 bidPrice, uint256 maxMsd) public {
        bidPrice = bound(bidPrice, 1, 2_000_000);
        maxMsd = bound(maxMsd, 1, 500_000);
        _fund(buyer, PER_USER_CAP);
        StardustVault.Bid memory bid = _bid(maxMsd, bidPrice);
        bytes32 digest = vault.bidDigest(bid);

        uint256 exactTimes1000;
        for (uint256 i; i < 40; ++i) {
            uint256 left = maxMsd - vault.filledMsd(digest);
            if (left == 0) break;
            seed = uint256(keccak256(abi.encode(seed, i)));
            uint256 msd = 1 + (seed % left) % 2_000;
            uint256 price = 1 + ((seed >> 64) % bidPrice);
            StardustVault.Trade[] memory arr = _one(_trade(bytes32(i + 1), bid, buyerKey, msd, price));
            uint256 before = vault.balances(buyer);
            vm.prank(operator);
            if ((msd * price) % 1000 != 0) {
                vm.expectRevert(StardustVault.InexactCost.selector);
                vault.settle(arr);
                assertEq(vault.balances(buyer), before);
            } else {
                vault.settle(arr);
                assertEq(before - vault.balances(buyer), (msd * price) / 1000);
                exactTimes1000 += msd * price;
            }
        }
        uint256 charged = PER_USER_CAP - vault.balances(buyer);
        assertEq(charged * 1000, exactTimes1000);
        assertLe(charged * 1000, vault.filledMsd(digest) * bidPrice);
    }

    function test_settle_fillsAtBetterPriceThanBid() public {
        _fund(buyer, 100e6);
        StardustVault.Trade memory t = _trade("t1", _bid(MSD, 31_000), buyerKey, MSD, PRICE);
        _settle(t);
        assertEq(vault.balances(buyer), 70e6);
    }

    function test_settle_partialFillsUpToMax() public {
        _fund(buyer, 100e6);
        StardustVault.Bid memory bid = _bid(MSD, PRICE);
        _settle(_trade("t1", bid, buyerKey, 600_000, PRICE));
        _settle(_trade("t2", bid, buyerKey, 400_000, PRICE));
        assertEq(vault.filledMsd(vault.bidDigest(bid)), MSD);

        StardustVault.Trade[] memory third = _one(_trade("t3", bid, buyerKey, 1, PRICE));
        vm.prank(operator);
        vm.expectRevert(StardustVault.Overfill.selector);
        vault.settle(third);
    }

    function test_settle_batchIsAtomic() public {
        _fund(buyer, 100e6);
        StardustVault.Bid memory bid = _bid(MSD, PRICE);
        StardustVault.Trade[] memory arr = new StardustVault.Trade[](2);
        arr[0] = _trade("t1", bid, buyerKey, 600_000, PRICE);
        arr[1] = _trade("t2", bid, buyerKey, 400_001, PRICE);
        vm.prank(operator);
        vm.expectRevert(StardustVault.Overfill.selector);
        vault.settle(arr);
        assertEq(vault.balances(buyer), 100e6);
        assertEq(usdc.balanceOf(seller), 0);
    }

    function test_settle_rejectsPriceAboveBid() public {
        _fund(buyer, 100e6);
        StardustVault.Trade[] memory arr = _one(_trade("t1", _bid(MSD, PRICE), buyerKey, MSD, PRICE + 100));
        vm.prank(operator);
        vm.expectRevert(StardustVault.PriceTooHigh.selector);
        vault.settle(arr);
    }

    function test_settle_rejectsBadSignature() public {
        _fund(buyer, 100e6);
        // Signed by someone other than bid.buyer.
        StardustVault.Trade[] memory arr = _one(_trade("t1", _bid(MSD, PRICE), operatorKey, MSD, PRICE));
        vm.prank(operator);
        vm.expectRevert(StardustVault.BadSignature.selector);
        vault.settle(arr);

        // A valid signature over different terms does not authorise these terms.
        StardustVault.Trade memory t = _trade("t1", _bid(MSD, PRICE), buyerKey, MSD, PRICE);
        t.bid.maxMsd = MSD * 10;
        vm.prank(operator);
        vm.expectRevert(StardustVault.BadSignature.selector);
        vault.settle(_one(t));
    }

    function test_settle_rejectsExpiredBid() public {
        _fund(buyer, 100e6);
        StardustVault.Bid memory bid = _bid(MSD, PRICE);
        bid.expiry = block.timestamp + 60;
        StardustVault.Trade memory t = _trade("t1", bid, buyerKey, MSD, PRICE);
        vm.warp(block.timestamp + 61);
        vm.prank(operator);
        vm.expectRevert(StardustVault.Expired.selector);
        vault.settle(_one(t));
    }

    function test_settle_rejectsPastDeadline() public {
        _fund(buyer, 100e6);
        StardustVault.Trade memory t = _trade("t1", _bid(MSD, PRICE), buyerKey, MSD, PRICE);
        vm.warp(t.deadline + 1);
        vm.prank(operator);
        vm.expectRevert(StardustVault.Expired.selector);
        vault.settle(_one(t));
    }

    function test_settle_rejectsReusedTradeId() public {
        _fund(buyer, 100e6);
        StardustVault.Bid memory bid = _bid(MSD, PRICE);
        _settle(_trade("t1", bid, buyerKey, 100_000, PRICE));
        StardustVault.Trade[] memory again = _one(_trade("t1", bid, buyerKey, 100_000, PRICE));
        vm.prank(operator);
        vm.expectRevert(StardustVault.TradeUsed.selector);
        vault.settle(again);
    }

    function test_settle_rejectsNonOperator() public {
        _fund(buyer, 100e6);
        StardustVault.Trade[] memory arr = _one(_trade("t1", _bid(MSD, PRICE), buyerKey, MSD, PRICE));
        vm.prank(owner);
        vm.expectRevert(StardustVault.NotOperator.selector);
        vault.settle(arr);
    }

    function test_settle_revertsWhenPaused() public {
        _fund(buyer, 100e6);
        StardustVault.Trade[] memory arr = _one(_trade("t1", _bid(MSD, PRICE), buyerKey, MSD, PRICE));
        vm.prank(owner);
        vault.pause();
        vm.prank(operator);
        vm.expectRevert();
        vault.settle(arr);
    }

    function test_settle_rejectsWhenBuyerBalanceShort() public {
        _fund(buyer, 29e6);
        StardustVault.Trade[] memory arr = _one(_trade("t1", _bid(MSD, PRICE), buyerKey, MSD, PRICE));
        vm.prank(operator);
        vm.expectRevert(StardustVault.InsufficientBalance.selector);
        vault.settle(arr);
    }

    function test_settle_creditsSellerWhenTransferFails() public {
        _fund(buyer, 100e6);
        usdc.setBlocked(seller, true);
        StardustVault.Trade memory t = _trade("t1", _bid(MSD, PRICE), buyerKey, MSD, PRICE);

        vm.expectEmit(true, true, true, true);
        emit Settled("t1", buyer, seller, MSD, 30e6, 150_000, false);
        _settle(t);

        assertEq(vault.balances(seller), 29_850_000);
        assertEq(usdc.balanceOf(seller), 0);
        assertEq(vault.totalBalances(), 70e6 + 29_850_000);
    }

    function test_settle_succeedsDuringPendingSlowWithdraw() public {
        _fund(buyer, 100e6);
        StardustVault.Trade memory t = _trade("t1", _bid(MSD, PRICE), buyerKey, MSD, PRICE);
        vm.prank(buyer);
        vault.requestWithdraw(100e6);

        _settle(t);

        vm.warp(block.timestamp + 1800);
        vm.prank(buyer);
        vault.executeWithdraw();
        assertEq(usdc.balanceOf(buyer), 70e6);
        assertEq(vault.balances(buyer), 0);
    }

    function test_settle_respectsHourlyCap() public {
        vm.prank(owner);
        vault.setCaps(PER_USER_CAP, TOTAL_CAP, 50e6);
        _fund(buyer, 100e6);
        StardustVault.Bid memory bid = _bid(MSD * 10, PRICE);
        _settle(_trade("t1", bid, buyerKey, MSD, PRICE)); // 30 USDC

        StardustVault.Trade memory second = _trade("t2", bid, buyerKey, MSD, PRICE); // would total 60
        second.deadline = block.timestamp + 2 hours;
        vm.prank(operator);
        vm.expectRevert(StardustVault.HourlyCapExceeded.selector);
        vault.settle(_one(second));

        vm.warp((block.timestamp / 3600 + 1) * 3600);
        _settle(second);
        assertEq(vault.balances(buyer), 40e6);
    }

    function test_cancelBid_blocksFurtherFills() public {
        _fund(buyer, 100e6);
        StardustVault.Bid memory bid = _bid(MSD, PRICE);

        vm.prank(stranger);
        vm.expectRevert(StardustVault.NotBuyer.selector);
        vault.cancelBid(bid);

        vm.prank(buyer);
        vault.cancelBid(bid);

        StardustVault.Trade[] memory arr = _one(_trade("t1", bid, buyerKey, 1, PRICE));
        vm.prank(operator);
        vm.expectRevert(StardustVault.Overfill.selector);
        vault.settle(arr);
    }

    function test_withdrawFees_paysRecipient() public {
        _fund(buyer, 100e6);
        _settle(_trade("t1", _bid(MSD, PRICE), buyerKey, MSD, PRICE));
        vault.withdrawFees();
        assertEq(usdc.balanceOf(feeRecipient), 150_000);
        assertEq(vault.accruedFees(), 0);
        // User funds are untouched by a fee withdrawal.
        assertEq(usdc.balanceOf(address(vault)), vault.totalBalances());
    }

    /// Pins the EIP-712 digest so the TypeScript side can be checked against the contract.
    function test_bidDigest_fixture() public {
        vm.chainId(8453);
        address fixed_ = 0x1111111111111111111111111111111111111111;
        deployCodeTo(
            "StardustVault.sol:StardustVault",
            abi.encode(usdc, owner, operator, feeRecipient, PER_USER_CAP, TOTAL_CAP, HOURLY_CAP),
            fixed_
        );
        StardustVault.Bid memory bid = StardustVault.Bid({
            buyer: address(1),
            maxMsd: 1_000_000,
            priceMicro: 30_000,
            expiry: 1_800_000_000,
            nonce: 7
        });
        bytes32 digest = StardustVault(fixed_).bidDigest(bid);
        emit log_named_bytes32("bid digest", digest);
        assertEq(digest, BID_DIGEST_FIXTURE);
    }

    bytes32 constant BID_DIGEST_FIXTURE = 0xb655028082e87b8516690f10f283deb715956f8ae9adbdca275d90cc639a19c0;
}
