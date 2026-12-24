// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {StardustVault} from "../src/StardustVault.sol";

/// Deploys StardustVault. All parameters come from the environment; see .env.example.
contract Deploy is Script {
    function run() external returns (StardustVault vault) {
        address usdc = vm.envAddress("USDC");
        address owner = vm.envAddress("OWNER");
        address operator = vm.envAddress("OPERATOR");
        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        uint256 perUserCap = vm.envUint("PER_USER_CAP");
        uint256 totalCap = vm.envUint("TOTAL_CAP");
        uint256 hourlySettleCap = vm.envUint("HOURLY_SETTLE_CAP");

        // The vault can never change its token, so refuse an address that is not a 6-decimal token here.
        require(usdc.code.length > 0, "USDC: no contract at this address on this chain");
        (bool ok, bytes memory out) = usdc.staticcall(abi.encodeWithSignature("decimals()"));
        require(ok && out.length == 32 && abi.decode(out, (uint8)) == 6, "USDC: not a 6-decimal token");

        vm.startBroadcast();
        vault = new StardustVault(IERC20(usdc), owner, operator, feeRecipient, perUserCap, totalCap, hourlySettleCap);
        vm.stopBroadcast();

        console.log("StardustVault:", address(vault));
        console.log("usdc:", usdc);
        console.log("owner:", owner);
        console.log("operator:", operator);
        console.log("feeRecipient:", feeRecipient);
    }
}
