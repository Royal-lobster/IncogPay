import type {
  RailgunERC20AmountRecipient,
  TransactionGasDetails,
  FeeTokenDetails,
} from "@railgun-community/shared-models";
import { EVMGasType, NETWORK_CONFIG } from "@railgun-community/shared-models";
import {
  balanceForERC20Token,
  gasEstimateForUnprovenUnshield,
  generateUnshieldProof,
  populateProvedUnshield,
  refreshBalances,
  walletForID,
} from "@railgun-community/wallet";
import {
  findBestBroadcaster,
  sendViaBroadcaster,
  calculateBroadcasterFeeERC20Amount,
} from "./broadcaster";
import { ensureProvider } from "./init";
import { getNetworkName, TXID_VERSION } from "./networks";
import type { SendResult } from "./types";

/**
 * Execute a private unshield (send shielded tokens to a public address).
 *
 * Tries to send via a RAILGUN broadcaster (relayer) for full sender privacy.
 * Falls back to self-relay (user's wallet submits tx directly) if no
 * broadcaster is available.
 */
export async function privateSend(
  chainId: number,
  walletId: string,
  encryptionKey: string,
  tokenAddress: string,
  amount: bigint,
  recipientAddress: string,
  onProgress?: (phase: string, pct?: number) => void,
): Promise<SendResult> {
  const networkName = getNetworkName(chainId);
  await ensureProvider(networkName);
  const { chain } = NETWORK_CONFIG[networkName];

  // ── Wait for merkle tree scan to find the balance ──────────────────────
  const MAX_BALANCE_POLLS = 12;
  const BALANCE_POLL_INTERVAL_MS = 8_000;

  let foundBalance = BigInt(0);
  for (let attempt = 1; attempt <= MAX_BALANCE_POLLS; attempt++) {
    onProgress?.(`Syncing balances${attempt > 1 ? ` (${attempt}/${MAX_BALANCE_POLLS})` : ""}...`);
    console.log(`[IncogPay] refreshBalances attempt ${attempt}/${MAX_BALANCE_POLLS}`);

    await refreshBalances(chain, [walletId]).catch((err) => {
      console.warn("[IncogPay] refreshBalances warning:", err);
    });

    try {
      const wallet = walletForID(walletId);
      const spendable = await balanceForERC20Token(
        TXID_VERSION, wallet, networkName, tokenAddress, true,
      );
      const total = await balanceForERC20Token(
        TXID_VERSION, wallet, networkName, tokenAddress, false,
      );
      console.log(`[IncogPay] Balance poll ${attempt} — spendable: ${spendable.toString()}, total: ${total.toString()}, token: ${tokenAddress}, needed: ${amount.toString()}`);
      foundBalance = spendable;
    } catch (err) {
      console.warn("[IncogPay] Balance check failed:", err);
    }

    if (foundBalance >= amount) break;

    if (attempt < MAX_BALANCE_POLLS) {
      onProgress?.(`Waiting for balance to sync (${attempt}/${MAX_BALANCE_POLLS})...`);
      await new Promise((r) => setTimeout(r, BALANCE_POLL_INTERVAL_MS));
    }
  }

  if (foundBalance < amount) {
    throw new Error(
      `Private balance not found after scanning. Spendable: ${foundBalance.toString()}, needed: ${amount.toString()}. ` +
      `The merkle tree may still be syncing — please wait a minute and try again.`,
    );
  }

  const erc20AmountRecipients: RailgunERC20AmountRecipient[] = [
    { tokenAddress, amount, recipientAddress },
  ];

  const { defaultEVMGasType } = NETWORK_CONFIG[networkName];

  // ── Step 1: Try to find a broadcaster for private sending ──────────────
  onProgress?.("Searching for relayer...");
  console.log("[IncogPay] Looking for broadcaster...");

  const broadcaster = await findBestBroadcaster(
    networkName,
    tokenAddress,
    (msg) => onProgress?.(msg),
  );

  if (broadcaster) {
    console.log("[IncogPay] Broadcaster found:", broadcaster.railgunAddress);
    return sendWithBroadcaster(
      networkName,
      walletId,
      encryptionKey,
      erc20AmountRecipients,
      broadcaster,
      defaultEVMGasType,
      chain,
      onProgress,
    );
  }

  // ── Fallback: Self-relay (user's wallet submits tx) ────────────────────
  console.warn("[IncogPay] No broadcaster found — falling back to self-relay");
  onProgress?.("No relayer found — using self-relay...");
  return sendSelfRelay(
    networkName,
    walletId,
    encryptionKey,
    erc20AmountRecipients,
    defaultEVMGasType,
    onProgress,
  );
}

// ── Broadcaster path ──────────────────────────────────────────────────────

async function sendWithBroadcaster(
  networkName: Parameters<typeof ensureProvider>[0],
  walletId: string,
  encryptionKey: string,
  erc20AmountRecipients: RailgunERC20AmountRecipient[],
  broadcaster: NonNullable<Awaited<ReturnType<typeof findBestBroadcaster>>>,
  defaultEVMGasType: EVMGasType,
  chain: { type: number; id: number },
  onProgress?: (phase: string, pct?: number) => void,
): Promise<SendResult> {
  const feeTokenDetails: FeeTokenDetails = {
    tokenAddress: broadcaster.tokenAddress,
    feePerUnitGas: broadcaster.feePerUnitGas,
  };

  // ── Gas estimate (with broadcaster fee) ──────────────────────────────
  onProgress?.("Estimating gas...");

  const dummyGasDetails: TransactionGasDetails =
    defaultEVMGasType === EVMGasType.Type2
      ? {
          evmGasType: EVMGasType.Type2,
          gasEstimate: BigInt(0),
          maxFeePerGas: BigInt(0),
          maxPriorityFeePerGas: BigInt(0),
        }
      : {
          evmGasType: EVMGasType.Type0,
          gasEstimate: BigInt(0),
          gasPrice: BigInt(0),
        };

  const gasEstimate = await gasEstimateForUnprovenUnshield(
    TXID_VERSION,
    networkName,
    walletId,
    encryptionKey,
    erc20AmountRecipients,
    [],
    dummyGasDetails,
    feeTokenDetails,
    false, // sendWithPublicWallet = false for broadcaster
  );
  console.log("[IncogPay] Gas estimate (broadcaster) succeeded:", gasEstimate.gasEstimate.toString());

  // ── Calculate broadcaster fee ────────────────────────────────────────
  const finalGasDetails: TransactionGasDetails =
    defaultEVMGasType === EVMGasType.Type2
      ? {
          evmGasType: EVMGasType.Type2,
          gasEstimate: gasEstimate.gasEstimate,
          maxFeePerGas: gasEstimate.gasEstimate,
          maxPriorityFeePerGas: gasEstimate.gasEstimate,
        }
      : {
          evmGasType: EVMGasType.Type0,
          gasEstimate: gasEstimate.gasEstimate,
          gasPrice: gasEstimate.gasEstimate,
        };

  const broadcasterFeeAmount = calculateBroadcasterFeeERC20Amount(
    feeTokenDetails,
    finalGasDetails,
  );

  const broadcasterFeeRecipient: RailgunERC20AmountRecipient = {
    tokenAddress: broadcasterFeeAmount.tokenAddress,
    amount: broadcasterFeeAmount.amount,
    recipientAddress: broadcaster.railgunAddress,
  };

  const overallBatchMinGasPrice = gasEstimate.gasEstimate;

  // ── Generate ZK proof ────────────────────────────────────────────────
  onProgress?.("Generating proof...", 0);

  const progressCallback = (progress: number, _status: string) => {
    onProgress?.("Generating proof...", Math.round(progress * 100));
  };

  console.log("[IncogPay] Starting proof generation (broadcaster)...", {
    broadcasterFee: broadcasterFeeAmount.amount.toString(),
    overallBatchMinGasPrice: overallBatchMinGasPrice.toString(),
  });

  await generateUnshieldProof(
    TXID_VERSION,
    networkName,
    walletId,
    encryptionKey,
    erc20AmountRecipients,
    [],
    broadcasterFeeRecipient,
    false, // sendWithPublicWallet = false
    overallBatchMinGasPrice,
    progressCallback,
  );
  console.log("[IncogPay] Proof generation complete (broadcaster)");

  // ── Populate proved transaction ──────────────────────────────────────
  onProgress?.("Preparing transaction...");

  const populateResult = await populateProvedUnshield(
    TXID_VERSION,
    networkName,
    walletId,
    erc20AmountRecipients,
    [],
    broadcasterFeeRecipient,
    false, // sendWithPublicWallet = false
    overallBatchMinGasPrice,
    finalGasDetails,
  );
  console.log("[IncogPay] populateProvedUnshield result (broadcaster):", JSON.stringify(populateResult, (_, v) => typeof v === "bigint" ? v.toString() : v));

  if (!populateResult?.transaction) {
    throw new Error(
      `populateProvedUnshield returned no transaction. ` +
      `Result keys: ${populateResult ? Object.keys(populateResult).join(", ") : "undefined"}`,
    );
  }

  // ── Send via Waku broadcaster network ────────────────────────────────
  onProgress?.("Sending via relayer...");

  const txHash = await sendViaBroadcaster(
    TXID_VERSION,
    {
      to: populateResult.transaction.to!,
      data: populateResult.transaction.data!,
    },
    broadcaster.railgunAddress,
    broadcaster.feesID,
    chain,
    populateResult.nullifiers ?? [],
    overallBatchMinGasPrice,
    false, // useRelayAdapt
    populateResult.preTransactionPOIsPerTxidLeafPerList,
  );
  console.log("[IncogPay] Broadcaster tx submitted:", txHash);

  return { txHash };
}

// ── Self-relay fallback ───────────────────────────────────────────────────

async function sendSelfRelay(
  networkName: Parameters<typeof ensureProvider>[0],
  walletId: string,
  encryptionKey: string,
  erc20AmountRecipients: RailgunERC20AmountRecipient[],
  defaultEVMGasType: EVMGasType,
  onProgress?: (phase: string, pct?: number) => void,
): Promise<SendResult> {
  const dummyGasDetails: TransactionGasDetails =
    defaultEVMGasType === EVMGasType.Type2
      ? {
          evmGasType: EVMGasType.Type2,
          gasEstimate: BigInt(0),
          maxFeePerGas: BigInt(0),
          maxPriorityFeePerGas: BigInt(0),
        }
      : {
          evmGasType: EVMGasType.Type0,
          gasEstimate: BigInt(0),
          gasPrice: BigInt(0),
        };

  onProgress?.("Estimating gas (self-relay)...");
  const gasEstimate = await gasEstimateForUnprovenUnshield(
    TXID_VERSION,
    networkName,
    walletId,
    encryptionKey,
    erc20AmountRecipients,
    [],
    dummyGasDetails,
    undefined,
    true, // sendWithPublicWallet = true for self-relay
  );
  console.log("[IncogPay] Gas estimate (self-relay) succeeded");

  const overallBatchMinGasPrice = gasEstimate.gasEstimate ?? BigInt(0);

  onProgress?.("Generating proof...", 0);

  const progressCallback = (progress: number, _status: string) => {
    onProgress?.("Generating proof...", Math.round(progress * 100));
  };

  console.log("[IncogPay] Starting proof generation (self-relay)...");
  await generateUnshieldProof(
    TXID_VERSION,
    networkName,
    walletId,
    encryptionKey,
    erc20AmountRecipients,
    [],
    undefined, // no broadcaster fee
    true, // sendWithPublicWallet = true
    overallBatchMinGasPrice,
    progressCallback,
  );
  console.log("[IncogPay] Proof generation complete (self-relay)");

  onProgress?.("Preparing transaction...");

  const finalGasDetails: TransactionGasDetails =
    defaultEVMGasType === EVMGasType.Type2
      ? {
          evmGasType: EVMGasType.Type2,
          gasEstimate: gasEstimate.gasEstimate,
          maxFeePerGas: overallBatchMinGasPrice,
          maxPriorityFeePerGas: overallBatchMinGasPrice,
        }
      : {
          evmGasType: EVMGasType.Type0,
          gasEstimate: gasEstimate.gasEstimate,
          gasPrice: overallBatchMinGasPrice,
        };

  const populateResult = await populateProvedUnshield(
    TXID_VERSION,
    networkName,
    walletId,
    erc20AmountRecipients,
    [],
    undefined, // no broadcaster fee
    true, // sendWithPublicWallet = true
    overallBatchMinGasPrice,
    finalGasDetails,
  );
  console.log("[IncogPay] populateProvedUnshield result (self-relay):", JSON.stringify(populateResult, (_, v) => typeof v === "bigint" ? v.toString() : v));

  if (!populateResult?.transaction) {
    throw new Error(
      `populateProvedUnshield returned no transaction. ` +
      `Result keys: ${populateResult ? Object.keys(populateResult).join(", ") : "undefined"}`,
    );
  }

  onProgress?.("Sign in wallet...");
  return {
    txHash: "",
    selfRelayTx: {
      to: populateResult.transaction.to!,
      data: populateResult.transaction.data! as `0x${string}`,
      gasLimit: gasEstimate.gasEstimate,
    },
  };
}
