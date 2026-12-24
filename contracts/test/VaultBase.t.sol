// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {StardustVault} from "../src/StardustVault.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";

abstract contract VaultBase is Test {
    MockUSDC usdc;
    StardustVault vault;

    address owner = makeAddr("owner");
    address feeRecipient = makeAddr("feeRecipient");
    uint256 operatorKey = 0xA11CE;
    address operator = vm.addr(operatorKey);
    uint256 buyerKey = 0xB0B;
    address buyer = vm.addr(buyerKey);
    address seller = makeAddr("seller");
    address stranger = makeAddr("stranger");

    uint256 constant PER_USER_CAP = 2000e6;
    uint256 constant TOTAL_CAP = 50_000e6;
    uint256 constant HOURLY_CAP = 10_000e6;

    function setUp() public virtual {
        vm.warp(1_700_000_000);
        usdc = new MockUSDC();
        vault = new StardustVault(usdc, owner, operator, feeRecipient, PER_USER_CAP, TOTAL_CAP, HOURLY_CAP);
    }

    function _fund(address user, uint256 amount) internal {
        usdc.mint(user, amount);
        vm.startPrank(user);
        usdc.approve(address(vault), amount);
        vault.deposit(amount);
        vm.stopPrank();
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _withdrawSig(uint256 key, address user, uint256 amount, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return _sign(key, vault.withdrawDigest(user, amount, nonce, deadline));
    }
}
