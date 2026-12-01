/**
 * MandatePay SDK — "pay with mandate" for merchants and agents.
 *
 * One file, one dependency (viem). Copy it into any TypeScript project.
 *
 *   merchant                       agent (session key, no gas)               chain
 *   --------                       ---------------------------               -----
 *   createPaymentRequest() ──402──▶ checkPaymentRequest()   (directory, budget, replay)
 *                                   signPaymentIntent()     (EIP-712, off-chain)
 *   decodePaymentHeader() ◀──hdr── encodePaymentHeader()
 *   matchesRequest()
 *   submitIntent()  ─────────────────────────────────────────────────────▶ payWithSig
 *   verifyPayment() ◀──────────────────────────────────────────────────── Paid / PaymentEscalated
 *
 * The merchant relays the signed intent and pays the gas, so the agent never needs tQDAY.
 * All limits (allow-list, per-payment cap, budget, expiry, review threshold, kill switch)
 * are still enforced by MandateVault on-chain; the SDK only checks early so agents refuse
 * bad invoices before signing and merchants never ship goods for an unverified payment.
 */
import {
  defineChain,
  keccak256,
  parseAbi,
  parseEventLogs,
  toHex,
  getAddress,
  isAddressEqual,
  formatUnits,
  BaseError,
  ContractFunctionRevertedError,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";

// ------------------------------------------------------------------ network

export const aevumTestnet = defineChain({
  id: 44005,
  name: "QDay Aevum Testnet",
  nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc-test.qday.info"] } },
  blockExplorers: { default: { name: "QDay Explorer", url: "https://explorer-test.qday.info" } },
});

/** Live deployments on Aevum testnet (chain 44005). */
export const AEVUM = {
  chainId: 44005,
  tUSD8: "0x456569838f1d43009A91ebA4263147Afd7233483" as Address,
  vault: "0xe990d83f74ae1adf11360dd3af69eb8470768f22" as Address,
  directory: "0x81c6f6d3e045aca5092adf9f30b910fc8c06f22e" as Address,
} as const;

// --------------------------------------------------------------------- ABIs

export const vaultAbi = parseAbi([
  "function payWithSig(uint256 id, address merchant, uint256 amount, bytes32 ref, uint256 deadline, bytes signature) returns (uint8 outcome, uint256 pendingId)",
  "function spendableNow(uint256 id) view returns (uint256)",
  "function refUsed(uint256 id, bytes32 ref) view returns (bool)",
  "function merchantAllowed(uint256 id, address merchant) view returns (bool)",
  "function getMandate(uint256 id) view returns ((address owner, address agent, uint64 expiresAt, uint64 period, uint64 periodStart, bool revoked, bool anyMerchant, uint128 perTxCap, uint128 budget, uint128 spent, uint128 reviewAbove, bytes32 label))",
  "function getPending(uint256 pendingId) view returns ((uint256 mandateId, address merchant, uint128 amount, uint64 requestedAt, uint64 expiresAt, uint64 periodStart, uint8 status, bytes32 ref))",
  "event Paid(uint256 indexed mandateId, address indexed merchant, address indexed agent, uint256 amount, bytes32 ref, uint256 pendingId)",
  "event PaymentEscalated(uint256 indexed pendingId, uint256 indexed mandateId, address indexed merchant, uint256 amount, bytes32 ref)",
  "error UnknownMandate()",
  "error MandateRevokedError()",
  "error MandateExpired()",
  "error OwnerIsFrozen()",
  "error MerchantNotAllowed()",
  "error OverPerTxCap()",
  "error OverBudget()",
  "error RefAlreadyUsed()",
  "error InsufficientBalance()",
  "error IntentExpired()",
  "error BadSignature()",
  "error BadParams()",
]);

export const directoryAbi = parseAbi([
  "function confirmPayee(string handle, address account) view returns (bool)",
  "function resolve(string handle) view returns (address)",
]);

// -------------------------------------------------------------------- types

/** What a merchant asks for (e.g. the body of an HTTP 402 response). Amounts are base units (6 decimals). */
export interface PaymentRequest {
  scheme: "mandatepay/1";
  chainId: number;
  vault: Address;
  /** Merchant address the tUSD8 goes to. */
  payTo: Address;
  /** Handle in PayeeDirectory; agents refuse the request if it does not resolve to `payTo`. */
  payee?: string;
  directory?: Address;
  amount: string;
  /** Merchant's invoice id; its keccak256 is the on-chain `ref`, so each invoice can be paid once per mandate. */
  invoice: string;
  description?: string;
  /** Unix seconds after which the merchant will not accept a payment for this request. */
  validUntil: number;
}

/** What the agent sends back: its EIP-712 PaymentIntent and signature. Anyone can relay it. */
export interface SignedIntent {
  mandateId: string;
  merchant: Address;
  amount: string;
  ref: Hex;
  deadline: string;
  signature: Hex;
}

export type TypedSigner = { signTypedData: (args: any) => Promise<Hex> };
type Reader = Pick<PublicClient, "readContract" | "getChainId" | "getBlock">;
type ReceiptReader = Pick<PublicClient, "waitForTransactionReceipt">;

export type Check = { ok: true; escalates: boolean } | { ok: false; reason: string };

export type Verification =
  | { status: "paid"; txHash: Hex; mandateId: bigint; agent: Address }
  | { status: "escalated"; txHash: Hex; mandateId: bigint; pendingId: bigint }
  | { status: "invalid"; txHash: Hex; reason: string };

// ------------------------------------------------------------------ helpers

/** On-chain reference for an invoice id. */
export const invoiceRef = (invoice: string): Hex => keccak256(toHex(invoice));

export const PAYMENT_HEADER = "x-mandate-payment";

export const encodePaymentHeader = (intent: SignedIntent) => Buffer.from(JSON.stringify(intent)).toString("base64");

export function decodePaymentHeader(value: string): SignedIntent {
  const raw = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
  for (const k of ["mandateId", "merchant", "amount", "ref", "deadline", "signature"]) {
    if (typeof raw?.[k] !== "string") throw new Error(`payment header: missing ${k}`);
  }
  return { ...raw, merchant: getAddress(raw.merchant) };
}

const intentTypes = {
  PaymentIntent: [
    { name: "mandateId", type: "uint256" },
    { name: "merchant", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "ref", type: "bytes32" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

// ----------------------------------------------------------------- merchant

export function createPaymentRequest(p: {
  chainId: number;
  vault: Address;
  payTo: Address;
  amount: bigint;
  invoice: string;
  payee?: string;
  directory?: Address;
  description?: string;
  validFor?: number;
  now?: number;
}): PaymentRequest {
  if (p.amount <= 0n) throw new Error("amount must be positive");
  if (!p.invoice) throw new Error("invoice id is required");
  if (p.payee && !p.directory) throw new Error("a payee handle needs the directory address");
  const now = p.now ?? Math.floor(Date.now() / 1000);
  return {
    scheme: "mandatepay/1",
    chainId: p.chainId,
    vault: getAddress(p.vault),
    payTo: getAddress(p.payTo),
    ...(p.payee ? { payee: p.payee, directory: getAddress(p.directory!) } : {}),
    amount: p.amount.toString(),
    invoice: p.invoice,
    ...(p.description ? { description: p.description } : {}),
    validUntil: now + (p.validFor ?? 600),
  };
}

/** Merchant side: does this signed intent pay exactly what we asked for? (Signature itself is checked on-chain.) */
export function matchesRequest(req: PaymentRequest, intent: SignedIntent, now = Math.floor(Date.now() / 1000)): Check {
  if (!isAddressEqual(intent.merchant, req.payTo)) return { ok: false, reason: "intent pays a different merchant" };
  if (BigInt(intent.amount) !== BigInt(req.amount)) return { ok: false, reason: "intent amount differs from the request" };
  if (intent.ref !== invoiceRef(req.invoice)) return { ok: false, reason: "intent is for a different invoice" };
  if (Number(intent.deadline) < now) return { ok: false, reason: "intent deadline has passed" };
  if (now > req.validUntil) return { ok: false, reason: "payment request has expired" };
  return { ok: true, escalates: false };
}

/**
 * Merchant (or any relayer) submits the agent's intent. Simulates first, so a bad intent
 * (revoked mandate, over budget, replayed invoice, bad signature) costs no gas.
 */
export async function submitIntent(
  publicClient: Pick<PublicClient, "simulateContract">,
  wallet: WalletClient,
  vault: Address,
  intent: SignedIntent,
): Promise<Hex> {
  const { request } = await publicClient.simulateContract({
    address: vault,
    abi: vaultAbi,
    functionName: "payWithSig",
    args: [BigInt(intent.mandateId), intent.merchant, BigInt(intent.amount), intent.ref, BigInt(intent.deadline), intent.signature],
    account: wallet.account!,
    chain: wallet.chain,
  });
  return wallet.writeContract(request as any);
}

/**
 * Merchant side: read the receipt and confirm that this transaction paid (or escalated)
 * exactly `amount` to `merchant` for `invoice` through `vault`. Ship only on "paid";
 * on "escalated" wait for the owner (`pendingStatus`).
 */
export async function verifyPayment(
  publicClient: ReceiptReader,
  p: { txHash: Hex; vault: Address; merchant: Address; amount: bigint; invoice: string },
): Promise<Verification> {
  const receipt = await publicClient.waitForTransactionReceipt({ hash: p.txHash });
  if (receipt.status !== "success") return { status: "invalid", txHash: p.txHash, reason: "transaction reverted" };
  const ref = invoiceRef(p.invoice);
  const logs = parseEventLogs({ abi: vaultAbi, logs: receipt.logs }).filter((l) => isAddressEqual(l.address, p.vault));
  for (const l of logs) {
    const a = l.args as any;
    if (!isAddressEqual(a.merchant, p.merchant) || a.ref !== ref) continue;
    if (a.amount !== p.amount) return { status: "invalid", txHash: p.txHash, reason: `paid ${a.amount}, expected ${p.amount}` };
    if (l.eventName === "Paid") return { status: "paid", txHash: p.txHash, mandateId: a.mandateId, agent: a.agent };
    if (l.eventName === "PaymentEscalated") return { status: "escalated", txHash: p.txHash, mandateId: a.mandateId, pendingId: a.pendingId };
  }
  return { status: "invalid", txHash: p.txHash, reason: "no matching payment from this vault in the transaction" };
}

/** Custom error name from a failed simulate/write (e.g. "RefAlreadyUsed", "OverBudget"), or the short message. */
export function revertReason(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (r?.data?.errorName) return r.data.errorName;
    const named = /reverted with custom error '([A-Za-z]+)/.exec(e.message) ?? /(RefAlreadyUsed|BadSignature|OverBudget|OverPerTxCap|MerchantNotAllowed|MandateExpired|MandateRevokedError|OwnerIsFrozen|IntentExpired|InsufficientBalance|UnknownMandate)/.exec(e.message);
    if (named) return named[1];
    return e.shortMessage;
  }
  return String((e as any)?.message ?? e);
}

const PENDING = ["none", "waiting", "approved", "rejected", "expired"] as const;

/** Status of an escalated payment. "approved" means the merchant has been paid. */
export async function pendingStatus(publicClient: Pick<PublicClient, "readContract">, vault: Address, pendingId: bigint) {
  const p = await publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "getPending", args: [pendingId] });
  return PENDING[p.status] ?? "none";
}

// -------------------------------------------------------------------- agent

/**
 * Agent side, before signing anything: is the request on the right chain and vault, does the
 * payee handle resolve to the address being paid, can this mandate pay it right now, and has
 * this invoice already been paid? `trustedDirectory` overrides the directory the merchant names.
 */
export async function checkPaymentRequest(
  publicClient: Reader,
  req: PaymentRequest,
  p: { mandateId: bigint; vault: Address; trustedDirectory?: Address; requirePayee?: boolean },
): Promise<Check> {
  if (req.scheme !== "mandatepay/1") return { ok: false, reason: `unknown scheme ${req.scheme}` };
  if (req.chainId !== (await publicClient.getChainId())) return { ok: false, reason: `request is for chain ${req.chainId}` };
  if (!isAddressEqual(req.vault, p.vault)) return { ok: false, reason: "request names a different vault" };
  const now = Number((await publicClient.getBlock()).timestamp);
  if (now > req.validUntil) return { ok: false, reason: "payment request has expired" };
  const amount = BigInt(req.amount);
  if (amount <= 0n) return { ok: false, reason: "amount must be positive" };

  const directory = p.trustedDirectory ?? req.directory;
  if (req.payee) {
    if (!directory) return { ok: false, reason: "payee handle given without a directory" };
    const ok = await publicClient.readContract({ address: directory, abi: directoryAbi, functionName: "confirmPayee", args: [req.payee, req.payTo] });
    if (!ok) {
      const real = await publicClient.readContract({ address: directory, abi: directoryAbi, functionName: "resolve", args: [req.payee] });
      return { ok: false, reason: `payee "${req.payee}" is ${real}, request pays ${req.payTo}` };
    }
  } else if (p.requirePayee) {
    return { ok: false, reason: "request does not name a payee handle" };
  }

  const read = <T>(functionName: any, args: any[]) => publicClient.readContract({ address: p.vault, abi: vaultAbi, functionName, args } as any) as Promise<T>;
  const m = await read<any>("getMandate", [p.mandateId]);
  if (!m.anyMerchant && !(await read<boolean>("merchantAllowed", [p.mandateId, req.payTo]))) {
    return { ok: false, reason: "merchant is not on this mandate's allow-list" };
  }
  if (await read<boolean>("refUsed", [p.mandateId, invoiceRef(req.invoice)])) return { ok: false, reason: "invoice already paid" };
  const spendable = await read<bigint>("spendableNow", [p.mandateId]);
  if (amount > spendable) return { ok: false, reason: `mandate can pay at most ${formatUnits(spendable, 6)} tUSD8 now` };
  return { ok: true, escalates: amount > m.reviewAbove };
}

/** Agent signs an EIP-712 PaymentIntent for the request. Off-chain, no gas. */
export async function signPaymentIntent(
  signer: TypedSigner,
  req: PaymentRequest,
  p: { mandateId: bigint; deadline?: bigint },
): Promise<SignedIntent> {
  const deadline = p.deadline ?? BigInt(req.validUntil);
  const message = { mandateId: p.mandateId, merchant: req.payTo, amount: BigInt(req.amount), ref: invoiceRef(req.invoice), deadline };
  const signature = await signer.signTypedData({
    domain: { name: "MandateVault", version: "1", chainId: req.chainId, verifyingContract: req.vault },
    types: intentTypes,
    primaryType: "PaymentIntent",
    message,
  });
  return {
    mandateId: p.mandateId.toString(),
    merchant: req.payTo,
    amount: req.amount,
    ref: message.ref,
    deadline: deadline.toString(),
    signature,
  };
}
