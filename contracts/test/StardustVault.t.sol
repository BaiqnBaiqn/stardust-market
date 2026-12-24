// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {VaultBase} from "./VaultBase.t.sol";
import {StardustVault} from "../src/StardustVault.sol";

contract VaultCustodyTest is VaultBase {
    function test_deposit_creditsBalance() public {
        _fund(buyer, 100e6);
        assertEq(vault.balances(buyer), 100e6);
        assertEq(vault.totalBalances(), 100e6);
        assertEq(usdc.balanceOf(address(vault)), 100e6);
    }

    function test_deposit_revertsOverPerUserCap() public {
        usdc.mint(buyer, PER_USER_CAP + 1);
        vm.startPrank(buyer);
        usdc.approve(address(vault), PER_USER_CAP + 1);
        vm.expectRevert(StardustVault.CapExceeded.selector);
        vault.deposit(PER_USER_CAP + 1);
        vault.deposit(PER_USER_CAP);
        vm.stopPrank();
        assertEq(vault.balances(buyer), PER_USER_CAP);
    }

    function test_deposit_revertsOverTotalCap() public {
        vm.prank(owner);
        vault.setCaps(PER_USER_CAP, 150e6, HOURLY_CAP);
        _fund(buyer, 100e6);
        usdc.mint(seller, 51e6);
        vm.startPrank(seller);
        usdc.approve(address(vault), 51e6);
        vm.expectRevert(StardustVault.CapExceeded.selector);
        vault.deposit(51e6);
        vm.stopPrank();
    }

    function test_deposit_revertsWhenPaused() public {
        vm.prank(owner);
        vault.pause();
        usdc.mint(buyer, 1e6);
        vm.startPrank(buyer);
        usdc.approve(address(vault), 1e6);
        vm.expectRevert();
        vault.deposit(1e6);
        vm.stopPrank();
    }

    function test_withdrawWithSig_paysAndConsumesNonce() public {
        _fund(buyer, 100e6);
        uint256 deadline = block.timestamp + 600;
        bytes memory sig = _withdrawSig(operatorKey, buyer, 40e6, 1, deadline);
        vm.prank(buyer);
        vault.withdrawWithSig(40e6, 1, deadline, sig);
        assertEq(usdc.balanceOf(buyer), 40e6);
        assertEq(vault.balances(buyer), 60e6);
        assertEq(vault.totalBalances(), 60e6);

        vm.prank(buyer);
        vm.expectRevert(StardustVault.NonceUsed.selector);
        vault.withdrawWithSig(40e6, 1, deadline, sig);
    }

    function test_withdrawWithSig_rejectsWrongSignerAndExpired() public {
        _fund(buyer, 100e6);
        uint256 deadline = block.timestamp + 600;

        bytes memory bad = _withdrawSig(buyerKey, buyer, 40e6, 1, deadline);
        vm.prank(buyer);
        vm.expectRevert(StardustVault.BadSignature.selector);
        vault.withdrawWithSig(40e6, 1, deadline, bad);

        // A signature issued for someone else cannot be used by the caller.
        bytes memory forOther = _withdrawSig(operatorKey, seller, 40e6, 1, deadline);
        vm.prank(buyer);
        vm.expectRevert(StardustVault.BadSignature.selector);
        vault.withdrawWithSig(40e6, 1, deadline, forOther);

        bytes memory good = _withdrawSig(operatorKey, buyer, 40e6, 1, deadline);
        vm.warp(deadline + 1);
        vm.prank(buyer);
        vm.expectRevert(StardustVault.Expired.selector);
        vault.withdrawWithSig(40e6, 1, deadline, good);
    }

    function test_withdrawWithSig_revertsOverBalance() public {
        _fund(buyer, 10e6);
        uint256 deadline = block.timestamp + 600;
        bytes memory sig = _withdrawSig(operatorKey, buyer, 11e6, 1, deadline);
        vm.prank(buyer);
        vm.expectRevert(StardustVault.InsufficientBalance.selector);
        vault.withdrawWithSig(11e6, 1, deadline, sig);
    }

    function test_slowWithdraw_revertsBeforeDelay() public {
        _fund(buyer, 100e6);
        vm.prank(buyer);
        vault.requestWithdraw(100e6);
        (uint256 amount, uint256 readyAt) = vault.pendingWithdrawal(buyer);
        assertEq(amount, 100e6);
        assertEq(readyAt, block.timestamp + 1800);

        vm.warp(readyAt - 1);
        vm.prank(buyer);
        vm.expectRevert(StardustVault.NotReady.selector);
        vault.executeWithdraw();
    }

    function test_slowWithdraw_paysAfterDelay() public {
        _fund(buyer, 100e6);
        vm.prank(buyer);
        vault.requestWithdraw(100e6);
        (, uint256 readyAt) = vault.pendingWithdrawal(buyer);
        vm.warp(readyAt);
        vm.prank(buyer);
        vault.executeWithdraw();
        assertEq(usdc.balanceOf(buyer), 100e6);
        assertEq(vault.balances(buyer), 0);
        (uint256 amount,) = vault.pendingWithdrawal(buyer);
        assertEq(amount, 0);
    }

    function test_slowWithdraw_paysLesserOfRequestedAndBalance() public {
        _fund(buyer, 100e6);
        vm.prank(buyer);
        vault.requestWithdraw(100e6);
        (, uint256 readyAt) = vault.pendingWithdrawal(buyer);

        uint256 deadline = block.timestamp + 600;
        bytes memory sig = _withdrawSig(operatorKey, buyer, 40e6, 1, deadline);
        vm.prank(buyer);
        vault.withdrawWithSig(40e6, 1, deadline, sig);

        vm.warp(readyAt);
        vm.prank(buyer);
        vault.executeWithdraw();
        assertEq(usdc.balanceOf(buyer), 100e6);
        assertEq(vault.balances(buyer), 0);
    }

    function test_slowWithdraw_emitsWithdrawnEvenWhenNothingIsLeft() public {
        _fund(buyer, 100e6);
        vm.prank(buyer);
        vault.requestWithdraw(100e6);
        (, uint256 readyAt) = vault.pendingWithdrawal(buyer);

        uint256 deadline = block.timestamp + 600;
        bytes memory sig = _withdrawSig(operatorKey, buyer, 100e6, 1, deadline);
        vm.prank(buyer);
        vault.withdrawWithSig(100e6, 1, deadline, sig);

        // The off-chain mirror clears its "withdrawal pending" flag on this event.
        vm.warp(readyAt);
        vm.expectEmit(true, false, false, true, address(vault));
        emit StardustVault.Withdrawn(buyer, 0);
        vm.prank(buyer);
        vault.executeWithdraw();
        (uint256 amount,) = vault.pendingWithdrawal(buyer);
        assertEq(amount, 0);
    }

    function test_executeWithdraw_revertsWithoutRequest() public {
        _fund(buyer, 100e6);
        vm.prank(buyer);
        vm.expectRevert(StardustVault.NoRequest.selector);
        vault.executeWithdraw();
    }

    function test_withdrawals_workWhenPaused() public {
        _fund(buyer, 100e6);
        vm.prank(owner);
        vault.pause();

        uint256 deadline = block.timestamp + 600;
        bytes memory sig = _withdrawSig(operatorKey, buyer, 40e6, 1, deadline);
        vm.prank(buyer);
        vault.withdrawWithSig(40e6, 1, deadline, sig);

        vm.prank(buyer);
        vault.requestWithdraw(60e6);
        vm.warp(block.timestamp + 1800);
        vm.prank(buyer);
        vault.executeWithdraw();
        assertEq(usdc.balanceOf(buyer), 100e6);
    }

    function test_onlyOwner_admin() public {
        vm.startPrank(stranger);
        vm.expectRevert();
        vault.pause();
        vm.expectRevert();
        vault.setOperator(stranger);
        vm.expectRevert();
        vault.setCaps(1, 1, 1);
        vm.expectRevert();
        vault.setFeeBps(10);
        vm.expectRevert();
        vault.setFeeRecipient(stranger);
        vm.stopPrank();

        vm.startPrank(owner);
        vm.expectRevert(StardustVault.FeeTooHigh.selector);
        vault.setFeeBps(101);
        vault.setFeeBps(100);
        vault.setOperator(stranger);
        vm.stopPrank();
        assertEq(vault.feeBps(), 100);
        assertEq(vault.operator(), stranger);
    }
}
