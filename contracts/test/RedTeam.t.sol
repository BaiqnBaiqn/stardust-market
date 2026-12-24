// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {StardustVault} from "../src/StardustVault.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";
import {VaultBase} from "./VaultBase.t.sol";

/// Drives the vault with random, interleaved actions from several users and the operator.
contract Handler is Test {
    StardustVault public vault;
    MockUSDC public usdc;
    uint256 operatorKey;
    uint256[] public keys;
    address[] public actors;
    uint256 nonce;
    uint256 public settled;
    uint256 public paidOut;

    constructor(StardustVault vault_, MockUSDC usdc_, uint256 operatorKey_) {
        vault = vault_;
        usdc = usdc_;
        operatorKey = operatorKey_;
        for (uint256 i = 1; i <= 5; i++) {
            keys.push(0xAAAA + i);
            actors.push(vm.addr(0xAAAA + i));
        }
    }

    function actorsLength() external view returns (uint256) {
        return actors.length;
    }

    function _sig(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function deposit(uint256 who, uint256 amount) external {
        address user = actors[who % actors.length];
        amount = bound(amount, 1, 500e6);
        usdc.mint(user, amount);
        vm.startPrank(user);
        usdc.approve(address(vault), amount);
        try vault.deposit(amount) {} catch {}
        vm.stopPrank();
    }

    function fastWithdraw(uint256 who, uint256 amount) external {
        address user = actors[who % actors.length];
        amount = bound(amount, 0, vault.balances(user) + 5e6);
        uint256 deadline = block.timestamp + 600;
        bytes memory sig = _sig(operatorKey, vault.withdrawDigest(user, amount, ++nonce, deadline));
        uint256 before = usdc.balanceOf(user);
        vm.prank(user);
        try vault.withdrawWithSig(amount, nonce, deadline, sig) {} catch {}
        paidOut += usdc.balanceOf(user) - before;
    }

    function requestSlow(uint256 who, uint256 amount) external {
        vm.prank(actors[who % actors.length]);
        try vault.requestWithdraw(bound(amount, 0, 1000e6)) {} catch {}
    }

    function executeSlow(uint256 who, uint256 skip_) external {
        address user = actors[who % actors.length];
        skip(bound(skip_, 0, 3600));
        uint256 before = usdc.balanceOf(user);
        vm.prank(user);
        try vault.executeWithdraw() {} catch {}
        paidOut += usdc.balanceOf(user) - before;
    }

    function settle(uint256 b, uint256 s, uint256 msd, uint256 price, bool blockSeller, bool cancelFirst) external {
        uint256 bi = b % actors.length;
        address seller = actors[s % actors.length];
        StardustVault.Bid memory bid = StardustVault.Bid(actors[bi], bound(msd, 1, 1e9), bound(price, 1, 5e6), block.timestamp + 1 hours, ++nonce);
        bytes memory sig = _sig(keys[bi], vault.bidDigest(bid));
        if (cancelFirst) {
            vm.prank(actors[bi]);
            vault.cancelBid(bid);
        }
        usdc.setBlocked(seller, blockSeller);
        StardustVault.Trade[] memory trades = new StardustVault.Trade[](1);
        trades[0] = StardustVault.Trade(keccak256(abi.encode(nonce)), bid, sig, seller, bound(msd, 1, bid.maxMsd), bid.priceMicro, block.timestamp + 600);
        vm.prank(vault.operator());
        try vault.settle(trades) {
            settled++;
        } catch {}
        usdc.setBlocked(seller, false);
    }

    function withdrawFees() external {
        vault.withdrawFees();
    }
}

contract RedTeamInvariants is VaultBase {
    Handler handler;

    function setUp() public override {
        super.setUp();
        handler = new Handler(vault, usdc, operatorKey);
        targetContract(address(handler));
    }

    /// The vault always holds at least what it owes users plus fees, and its own sum adds up.
    function invariant_solvent() public view {
        uint256 sum;
        for (uint256 i; i < handler.actorsLength(); i++) sum += vault.balances(handler.actors(i));
        assertEq(sum, vault.totalBalances(), "sum of balances");
        assertGe(usdc.balanceOf(address(vault)), vault.totalBalances() + vault.accruedFees(), "solvency");
    }
}

contract RedTeamAttacks is VaultBase {
    uint256 constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    function _bid(uint256 nonce) internal view returns (StardustVault.Bid memory) {
        return StardustVault.Bid(buyer, 1_000_000, 30_000, block.timestamp + 1 days, nonce);
    }

    function _trade(StardustVault.Bid memory bid, bytes memory sig, bytes32 id) internal view returns (StardustVault.Trade[] memory t) {
        t = new StardustVault.Trade[](1);
        t[0] = StardustVault.Trade(id, bid, sig, seller, 1_000_000, 30_000, block.timestamp + 600);
    }

    function test_attack_withdrawWithoutDeposit() public {
        _fund(buyer, 100e6); // someone else's money is in the vault
        vm.startPrank(stranger);
        vm.expectRevert(StardustVault.NoRequest.selector);
        vault.executeWithdraw();
        vault.requestWithdraw(100e6);
        skip(1800);
        vault.executeWithdraw();
        vm.stopPrank();
        assertEq(usdc.balanceOf(stranger), 0);

        // Even with a genuine operator signature for more than they hold.
        bytes memory sig = _withdrawSig(operatorKey, stranger, 100e6, 1, block.timestamp + 600);
        vm.prank(stranger);
        vm.expectRevert(StardustVault.InsufficientBalance.selector);
        vault.withdrawWithSig(100e6, 1, block.timestamp + 600, sig);
        assertEq(usdc.balanceOf(address(vault)), 100e6);
    }

    function test_attack_flippedSignatureCannotReplayAWithdrawal() public {
        _fund(buyer, 100e6);
        uint256 deadline = block.timestamp + 600;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(operatorKey, vault.withdrawDigest(buyer, 40e6, 1, deadline));
        vm.prank(buyer);
        vault.withdrawWithSig(40e6, 1, deadline, abi.encodePacked(r, s, v));
        // The mirror-image signature is mathematically valid for the same message.
        bytes memory flipped = abi.encodePacked(r, bytes32(N - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.prank(buyer);
        vm.expectRevert();
        vault.withdrawWithSig(40e6, 1, deadline, flipped);
        assertEq(usdc.balanceOf(buyer), 40e6);
    }

    function test_attack_bidSignedForAnotherVaultOrChainIsUseless() public {
        _fund(buyer, 100e6);
        StardustVault other = new StardustVault(usdc, owner, operator, feeRecipient, PER_USER_CAP, TOTAL_CAP, HOURLY_CAP);
        StardustVault.Bid memory bid = _bid(1);
        bytes memory sigOther = _sign(buyerKey, other.bidDigest(bid));
        vm.prank(operator);
        vm.expectRevert(StardustVault.BadSignature.selector);
        vault.settle(_trade(bid, sigOther, keccak256("a")));

        bytes memory sig = _sign(buyerKey, vault.bidDigest(bid));
        vm.chainId(1);
        vm.prank(operator);
        vm.expectRevert(StardustVault.BadSignature.selector);
        vault.settle(_trade(bid, sig, keccak256("b")));
    }

    function test_attack_operatorCannotExceedWhatTheBuyerSigned() public {
        _fund(buyer, 100e6);
        StardustVault.Bid memory bid = _bid(1);
        bytes memory sig = _sign(buyerKey, vault.bidDigest(bid));
        StardustVault.Trade[] memory t = _trade(bid, sig, keccak256("a"));

        t[0].priceMicro = 30_001;
        vm.prank(operator);
        vm.expectRevert(StardustVault.PriceTooHigh.selector);
        vault.settle(t);

        t[0].priceMicro = 30_000;
        t[0].msd = 1_000_001;
        vm.prank(operator);
        vm.expectRevert(StardustVault.Overfill.selector);
        vault.settle(t);

        // Altering any signed field breaks the signature.
        t[0].msd = 1_000_000;
        t[0].bid.maxMsd = 2_000_000;
        vm.prank(operator);
        vm.expectRevert(StardustVault.BadSignature.selector);
        vault.settle(t);

        // The same trade, or the same bid under a new trade id, cannot be charged twice.
        t[0].bid.maxMsd = 1_000_000;
        vm.prank(operator);
        vault.settle(t);
        vm.prank(operator);
        vm.expectRevert(StardustVault.TradeUsed.selector);
        vault.settle(t);
        t[0].id = keccak256("again");
        vm.prank(operator);
        vm.expectRevert(StardustVault.Overfill.selector);
        vault.settle(t);
        assertEq(vault.balances(buyer), 70e6);
    }

    function test_attack_ownerCannotTakeUserFundsOrBlockWithdrawals() public {
        _fund(buyer, 100e6);
        vm.startPrank(owner);
        vault.pause();
        vm.expectRevert(StardustVault.FeeTooHigh.selector);
        vault.setFeeBps(101);
        vault.setCaps(0, 0, 0);
        vault.setFeeRecipient(owner);
        vm.stopPrank();
        vault.withdrawFees();
        assertEq(usdc.balanceOf(owner), 0);

        vm.prank(buyer);
        vault.requestWithdraw(100e6);
        skip(1800);
        vm.prank(buyer);
        vault.executeWithdraw();
        assertEq(usdc.balanceOf(buyer), 100e6);
    }

    function test_attack_strangerCannotAdminister() public {
        vm.startPrank(stranger);
        vm.expectRevert();
        vault.pause();
        vm.expectRevert();
        vault.setOperator(stranger);
        vm.expectRevert();
        vault.setFeeRecipient(stranger);
        vm.expectRevert();
        vault.setCaps(1, 1, 1);
        vm.expectRevert();
        vault.transferOwnership(stranger);
        vm.stopPrank();
    }
}
