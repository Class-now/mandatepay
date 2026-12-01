/**
 * "Pay with mandate" checkout over HTTP 402, using the SDK in sdk/index.ts.
 *
 *   npx hardhat run scripts/checkout-demo.ts                    # local chain
 *   npx hardhat run scripts/checkout-demo.ts --network aevum    # Aevum testnet (DEPLOYER_KEY = owner, funded vault)
 *
 * A merchant runs a tiny HTTP API. A paid endpoint answers 402 with a PaymentRequest.
 * The agent (a session key with no gas) checks the request, signs a PaymentIntent and retries
 * with the X-Mandate-Payment header. The merchant relays it to MandateVault, pays the gas,
 * verifies the Paid event in the receipt and only then returns the content.
 *
 *   1. merchant claims a handle in PayeeDirectory
 *   2. owner issues a mandate to a fresh session key (per payment 0.3, 0.5 a day, this merchant only)
 *   3. agent buys GET /report for 0.2 tUSD8                       -> 200, paid on-chain
 *   4. someone replays the captured payment header               -> 409, refused in simulation (no gas)
 *   5. a phishing endpoint asks to pay the merchant's handle at another address -> agent never signs
 *   6. GET /dataset costs 0.4, above the mandate's per-payment cap -> agent never signs
 */
import hre from "hardhat";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createWalletClient, http as httpTransport, parseUnits, parseEther, formatUnits, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { clients } from "./chain";
import {
  AEVUM,
  PAYMENT_HEADER,
  createPaymentRequest,
  checkPaymentRequest,
  signPaymentIntent,
  encodePaymentHeader,
  decodePaymentHeader,
  matchesRequest,
  submitIntent,
  verifyPayment,
  invoiceRef,
  revertReason,
  type PaymentRequest,
} from "../sdk";

const usd = (n: string) => parseUnits(n, 6);
const fmt = (n: bigint) => `${formatUnits(n, 6)} tUSD8`;

async function main() {
  const onAevum = hre.network.name === "aevum";
  const { chain, publicClient, wallets, opts } = await clients();
  const [owner] = wallets;
  const chainId = await publicClient.getChainId();
  const link = (h: Hex) => (onAevum ? `https://explorer-test.qday.info/tx/${h}` : h);
  const wait = async (label: string, h: Hex) => {
    const r = await publicClient.waitForTransactionReceipt({ hash: h });
    console.log(`  ${r.status === "success" ? "ok " : "FAIL"} ${label}: ${link(h)}`);
    if (r.status !== "success") throw new Error(`${label} failed`);
  };

  // --- contracts: the live deployments on Aevum, fresh ones locally
  let vault, dir, token;
  if (onAevum) {
    vault = await hre.viem.getContractAt("MandateVault", AEVUM.vault, opts());
    dir = await hre.viem.getContractAt("PayeeDirectory", AEVUM.directory, opts());
    token = await hre.viem.getContractAt("MockUSD8", AEVUM.tUSD8, opts());
  } else {
    token = await hre.viem.deployContract("MockUSD8", [], opts());
    vault = await hre.viem.deployContract("MandateVault", [token.address], opts());
    dir = await hre.viem.deployContract("PayeeDirectory", [], opts());
    await token.write.mint([owner.account.address, usd("5")]);
    await token.write.approve([vault.address, usd("5")]);
    await vault.write.deposit([usd("5")]);
  }
  console.log(`vault ${vault.address}  directory ${dir.address}  owner balance in vault ${fmt(await vault.read.balanceOf([owner.account.address]))}`);

  // 1. merchant (its own key; it relays payments, so it holds a little gas)
  const merchantWallet = onAevum
    ? createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain, transport: httpTransport() })
    : (await hre.viem.getWalletClients())[3];
  const merchant = merchantWallet.account!.address;
  const handle = `demo-bookshop-${Date.now() % 100000}`;
  console.log(`\n1. Merchant ${merchant} claims "${handle}"`);
  if (onAevum) await wait("gas for merchant (0.01 tQDAY)", await owner.sendTransaction({ to: merchant, value: parseEther("0.01") }));
  const dirAsMerchant = await hre.viem.getContractAt("PayeeDirectory", dir.address, { client: { public: publicClient, wallet: merchantWallet as any } });
  await wait("registerMerchant", await dirAsMerchant.write.registerMerchant([handle, "https://github.com/Class-now/mandatepay#merchant-sdk"]));

  // 2. mandate for a fresh session key
  const agent = privateKeyToAccount(generatePrivateKey());
  const now = (await publicClient.getBlock()).timestamp;
  console.log(`\n2. Owner issues a mandate to session key ${agent.address} (0.3 per payment, 0.5 a day, ${handle} only)`);
  await wait(
    "createMandate",
    await vault.write.createMandate([agent.address, usd("0.3"), usd("0.5"), 86400n, now + 7n * 86400n, usd("0.3"), toHex("checkout-agent", { size: 32 }), [merchant]]),
  );
  const mandateId = await vault.read.mandateCount();

  // --- merchant HTTP API
  const prices: Record<string, string> = { "/report": "0.2", "/dataset": "0.4" };
  const issued = new Map<Hex, PaymentRequest>(); // ref -> request
  let invoiceNo = 3000;
  const server = http.createServer(async (rq, rs) => {
    const send = (code: number, body: unknown) => {
      rs.writeHead(code, { "content-type": "application/json" });
      rs.end(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    };
    try {
      const path = rq.url ?? "/";
      const lookAlike = path === "/fake-report"; // a phishing copy of the shop
      const price = prices[lookAlike ? "/report" : path];
      if (!price) return send(404, { error: "not found" });
      const header = rq.headers[PAYMENT_HEADER];
      if (!header) {
        const req = createPaymentRequest({
          chainId, vault: vault.address, payTo: lookAlike ? privateKeyToAccount(generatePrivateKey()).address : merchant,
          payee: handle, directory: dir.address, amount: usd(price), invoice: `INV-${++invoiceNo}-${handle}`,
          description: `GET ${path}`, now: Number((await publicClient.getBlock()).timestamp),
        });
        issued.set(invoiceRef(req.invoice), req);
        return send(402, req);
      }
      const intent = decodePaymentHeader(String(header));
      const req = issued.get(intent.ref);
      if (!req) return send(402, { error: "unknown invoice" });
      const m = matchesRequest(req, intent, Number((await publicClient.getBlock()).timestamp));
      if (!m.ok) return send(402, { error: m.reason });
      let txHash: Hex;
      try {
        txHash = await submitIntent(publicClient, merchantWallet as any, vault.address, intent);
      } catch (e: any) {
        return send(409, { error: revertReason(e) });
      }
      const v = await verifyPayment(publicClient, { txHash, vault: vault.address, merchant, amount: BigInt(req.amount), invoice: req.invoice });
      if (v.status === "paid") return send(200, { content: `premium content for ${path}`, invoice: req.invoice, txHash });
      if (v.status === "escalated") return send(202, { waitingForOwner: v.pendingId, txHash });
      return send(402, { error: v.reason, txHash });
    } catch (e: any) {
      send(500, { error: String(e.message) });
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // --- agent: fetch, and on 402 check -> sign -> retry
  let lastHeader = "";
  const agentFetch = async (path: string) => {
    const first = await fetch(base + path);
    if (first.status !== 402) return first;
    const req = (await first.json()) as PaymentRequest;
    console.log(`  402: ${formatUnits(BigInt(req.amount), 6)} tUSD8 to "${req.payee}" ${req.payTo} (${req.invoice})`);
    const check = await checkPaymentRequest(publicClient, req, { mandateId, vault: vault.address, trustedDirectory: dir.address, requirePayee: true });
    if (!check.ok) {
      console.log(`  agent refuses before signing: ${check.reason}`);
      return null;
    }
    const intent = await signPaymentIntent(agent, req, { mandateId });
    lastHeader = encodePaymentHeader(intent);
    return fetch(base + path, { headers: { [PAYMENT_HEADER]: lastHeader } });
  };
  const show = async (r: Response | null) => {
    if (!r) return;
    const body: any = await r.json();
    console.log(`  ${r.status}: ${JSON.stringify(body)}`);
    if (body.txHash) console.log(`  tx ${link(body.txHash)}`);
  };

  try {
    console.log("\n3. Agent buys GET /report");
    const before = await token.read.balanceOf([merchant]);
    await show(await agentFetch("/report"));
    console.log(`  merchant received ${fmt((await token.read.balanceOf([merchant])) - before)}; agent gas spent: none (balance ${await publicClient.getBalance({ address: agent.address })})`);

    console.log("\n4. Someone replays the captured payment header");
    await show(await fetch(base + "/report", { headers: { [PAYMENT_HEADER]: lastHeader } }));

    console.log("\n5. Phishing copy asks to pay the merchant's handle at a look-alike address");
    await show(await agentFetch("/fake-report"));

    console.log("\n6. Agent tries GET /dataset (0.4, above the 0.3 per-payment cap)");
    await show(await agentFetch("/dataset"));

    console.log(`\nmandate ${mandateId}: spendable now ${fmt(await vault.read.spendableNow([mandateId]))}`);
  } finally {
    server.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
