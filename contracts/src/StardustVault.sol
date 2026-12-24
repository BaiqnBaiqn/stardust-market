// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title StardustVault
/// @notice Holds USDC for buyers on an off-chain order book. The operator records trades, but
///         only against an order the buyer signed. Users can always withdraw without the
///         operator after WITHDRAW_DELAY. Not upgradeable; no owner function moves user funds.
contract StardustVault is Ownable2Step, Pausable, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    uint256 public constant WITHDRAW_DELAY = 1800;
    uint256 public constant MAX_FEE_BPS = 100;

    bytes32 private constant WITHDRAW_TYPEHASH =
        keccak256("Withdraw(address user,uint256 amount,uint256 nonce,uint256 deadline)");

    bytes32 private constant BID_TYPEHASH =
        keccak256("Bid(address buyer,uint256 maxMsd,uint256 priceMicro,uint256 expiry,uint256 nonce)");

    /// @dev A buyer's signed order. priceMicro is USDC micro-units per 1 Stardust (1,000 msd).
    struct Bid {
        address buyer;
        uint256 maxMsd;
        uint256 priceMicro;
        uint256 expiry;
        uint256 nonce;
    }

    /// @dev One fill of a bid, attested by the operator after delivering the Stardust.
    struct Trade {
        bytes32 id;
        Bid bid;
        bytes sig;
        address seller;
        uint256 msd;
        uint256 priceMicro;
        uint256 deadline;
    }

    struct PendingWithdrawal {
        uint256 amount;
        uint256 readyAt;
    }

    IERC20 public immutable usdc;
    address public operator;
    address public feeRecipient;
    uint256 public feeBps = 50;

    uint256 public perUserCap;
    uint256 public totalCap;
    uint256 public hourlySettleCap;

    mapping(address => uint256) public balances;
    uint256 public totalBalances;
    mapping(address => PendingWithdrawal) public pendingWithdrawal;
    mapping(address => mapping(uint256 => bool)) public withdrawNonceUsed;

    uint256 public accruedFees;
    mapping(bytes32 => uint256) public filledMsd; // by bid digest
    mapping(bytes32 => bool) public tradeUsed;
    mapping(uint256 => uint256) public settledInHour; // by block.timestamp / 3600

    event Deposited(address indexed user, uint256 amount);
    event Withdrawn(address indexed user, uint256 amount);
    event WithdrawRequested(address indexed user, uint256 amount, uint256 readyAt);
    event Settled(
        bytes32 indexed id,
        address indexed buyer,
        address indexed seller,
        uint256 msd,
        uint256 cost,
        uint256 fee,
        bool paidDirect
    );
    event BidCancelled(bytes32 indexed digest, address indexed buyer);
    event FeesWithdrawn(address indexed to, uint256 amount);
    event OperatorSet(address operator);
    event FeeRecipientSet(address feeRecipient);
    event FeeBpsSet(uint256 feeBps);
    event CapsSet(uint256 perUserCap, uint256 totalCap, uint256 hourlySettleCap);

    error ZeroAddress();
    error ZeroAmount();
    error CapExceeded();
    error InsufficientBalance();
    error BadSignature();
    error Expired();
    error NonceUsed();
    error NotReady();
    error NoRequest();
    error FeeTooHigh();
    error NotOperator();
    error NotBuyer();
    error TradeUsed();
    error PriceTooHigh();
    error Overfill();
    error HourlyCapExceeded();
    error InexactCost();

    constructor(
        IERC20 usdc_,
        address owner_,
        address operator_,
        address feeRecipient_,
        uint256 perUserCap_,
        uint256 totalCap_,
        uint256 hourlySettleCap_
    ) Ownable(owner_) EIP712("StardustVault", "1") {
        if (address(usdc_) == address(0) || operator_ == address(0) || feeRecipient_ == address(0)) {
            revert ZeroAddress();
        }
        usdc = usdc_;
        operator = operator_;
        feeRecipient = feeRecipient_;
        perUserCap = perUserCap_;
        totalCap = totalCap_;
        hourlySettleCap = hourlySettleCap_;
    }

    // ---------------------------------------------------------------- deposits

    function deposit(uint256 amount) external whenNotPaused nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (balances[msg.sender] + amount > perUserCap || totalBalances + amount > totalCap) {
            revert CapExceeded();
        }
        balances[msg.sender] += amount;
        totalBalances += amount;
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(msg.sender, amount);
    }

    // ------------------------------------------------------------- withdrawals
    // Neither path is pausable: a user can always get their balance out.

    /// @notice Immediate withdrawal, co-signed by the operator so it cannot race a settlement.
    function withdrawWithSig(uint256 amount, uint256 nonce, uint256 deadline, bytes calldata operatorSig)
        external
        nonReentrant
    {
        if (block.timestamp > deadline) revert Expired();
        if (withdrawNonceUsed[msg.sender][nonce]) revert NonceUsed();
        if (ECDSA.recover(withdrawDigest(msg.sender, amount, nonce, deadline), operatorSig) != operator) {
            revert BadSignature();
        }
        withdrawNonceUsed[msg.sender][nonce] = true;
        _payOut(msg.sender, amount);
    }

    /// @notice Starts a withdrawal that needs nobody's cooperation. Does not lock funds:
    ///         settlements may still debit the balance until it is executed.
    function requestWithdraw(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        uint256 readyAt = block.timestamp + WITHDRAW_DELAY;
        pendingWithdrawal[msg.sender] = PendingWithdrawal(amount, readyAt);
        emit WithdrawRequested(msg.sender, amount, readyAt);
    }

    /// @notice Pays the lesser of the requested amount and the current balance.
    function executeWithdraw() external nonReentrant {
        PendingWithdrawal memory p = pendingWithdrawal[msg.sender];
        if (p.amount == 0) revert NoRequest();
        if (block.timestamp < p.readyAt) revert NotReady();
        delete pendingWithdrawal[msg.sender];
        uint256 balance = balances[msg.sender];
        uint256 amount = p.amount < balance ? p.amount : balance;
        if (amount > 0) {
            _payOut(msg.sender, amount);
        } else {
            // Still announce it, so anything mirroring this contract sees the request end.
            emit Withdrawn(msg.sender, 0);
        }
    }

    function withdrawDigest(address user, uint256 amount, uint256 nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(WITHDRAW_TYPEHASH, user, amount, nonce, deadline)));
    }

    function _payOut(address user, uint256 amount) private {
        if (amount > balances[user]) revert InsufficientBalance();
        balances[user] -= amount;
        totalBalances -= amount;
        usdc.safeTransfer(user, amount);
        emit Withdrawn(user, amount);
    }

    // -------------------------------------------------------------- settlement

    /// @notice Records fills. Reverts as a whole if any trade is invalid.
    function settle(Trade[] calldata trades) external whenNotPaused nonReentrant {
        if (msg.sender != operator) revert NotOperator();
        uint256 batchCost;
        for (uint256 i; i < trades.length; ++i) {
            batchCost += _settleOne(trades[i]);
        }
        uint256 hour = block.timestamp / 3600;
        uint256 settled = settledInHour[hour] + batchCost;
        if (settled > hourlySettleCap) revert HourlyCapExceeded();
        settledInHour[hour] = settled;
    }

    function _settleOne(Trade calldata t) private returns (uint256 cost) {
        if (tradeUsed[t.id]) revert TradeUsed();
        if (block.timestamp > t.deadline || block.timestamp > t.bid.expiry) revert Expired();
        if (t.msd == 0) revert ZeroAmount();
        if (t.seller == address(0)) revert ZeroAddress();
        if (t.priceMicro > t.bid.priceMicro) revert PriceTooHigh();

        bytes32 digest = bidDigest(t.bid);
        if (ECDSA.recover(digest, t.sig) != t.bid.buyer) revert BadSignature();

        uint256 filled = filledMsd[digest] + t.msd;
        if (filled > t.bid.maxMsd) revert Overfill();
        filledMsd[digest] = filled;
        tradeUsed[t.id] = true;

        // msd * price / 1000, with no rounding either way: a fill whose cost is not a whole
        // micro-USDC is refused. So a bid is charged exactly sum(msd * price) / 1000 over its
        // fills, never more than its filled Stardust at its signed price, however it is split.
        uint256 value = t.msd * t.priceMicro;
        if (value % 1000 != 0) revert InexactCost();
        cost = value / 1000;
        if (cost > balances[t.bid.buyer]) revert InsufficientBalance();
        uint256 fee = (cost * feeBps) / 10_000;
        uint256 net = cost - fee;

        balances[t.bid.buyer] -= cost;
        totalBalances -= cost;
        accruedFees += fee;

        // Pay the seller straight to their wallet so proceeds never rest here. If the token
        // refuses (e.g. a blocklisted address), credit their balance so the batch still settles.
        bool paidDirect = _tryTransfer(t.seller, net);
        if (!paidDirect) {
            balances[t.seller] += net;
            totalBalances += net;
        }
        emit Settled(t.id, t.bid.buyer, t.seller, t.msd, cost, fee, paidDirect);
    }

    function _tryTransfer(address to, uint256 amount) private returns (bool) {
        (bool ok, bytes memory ret) = address(usdc).call(abi.encodeCall(IERC20.transfer, (to, amount)));
        return ok && (ret.length == 0 || abi.decode(ret, (bool)));
    }

    /// @notice Lets a buyer kill their own bid on-chain, without the operator.
    function cancelBid(Bid calldata bid) external {
        if (msg.sender != bid.buyer) revert NotBuyer();
        bytes32 digest = bidDigest(bid);
        filledMsd[digest] = bid.maxMsd;
        emit BidCancelled(digest, msg.sender);
    }

    function bidDigest(Bid calldata bid) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(BID_TYPEHASH, bid.buyer, bid.maxMsd, bid.priceMicro, bid.expiry, bid.nonce))
        );
    }

    /// @notice Sends accrued fees to the fee recipient. Anyone may call it.
    function withdrawFees() external nonReentrant {
        uint256 amount = accruedFees;
        accruedFees = 0;
        usdc.safeTransfer(feeRecipient, amount);
        emit FeesWithdrawn(feeRecipient, amount);
    }

    // ------------------------------------------------------------------- admin

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function setOperator(address operator_) external onlyOwner {
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorSet(operator_);
    }

    function setFeeRecipient(address feeRecipient_) external onlyOwner {
        if (feeRecipient_ == address(0)) revert ZeroAddress();
        feeRecipient = feeRecipient_;
        emit FeeRecipientSet(feeRecipient_);
    }

    function setFeeBps(uint256 feeBps_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh();
        feeBps = feeBps_;
        emit FeeBpsSet(feeBps_);
    }

    function setCaps(uint256 perUserCap_, uint256 totalCap_, uint256 hourlySettleCap_) external onlyOwner {
        perUserCap = perUserCap_;
        totalCap = totalCap_;
        hourlySettleCap = hourlySettleCap_;
        emit CapsSet(perUserCap_, totalCap_, hourlySettleCap_);
    }
}
