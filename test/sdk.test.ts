import { expect } from "chai";
import hre from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import { parseUnits, toHex, getAddress, type Address } from "viem";
import { formatAbiItem } from "viem/utils";
import {
  createPaymentRequest,
  checkPaymentRequest,
  signPaymentIntent,
  matchesRequest,
  submitIntent,
  verifyPayment,
  pendingStatus,
  encodePaymentHeader,
  decodePaymentHeader,
  invoiceRef,
  vaultAbi,
  directoryAbi,
  revertReason,
} from "../sdk";

const usd = (n: string) => parseUnits(n, 6);
const DAY = 86400n;

async function fixture() {
  const [owner, agent, merchant, impostor, other] = await hre.viem.getWalletClients();
  const publicClient = await hre.viem.getPublicClient();
  const token = await hre.viem.deployContract("MockUSD8");
  const vault = await hre.viem.deployContract("MandateVault", [token.address]);
  const dir = await hre.viem.deployContract("PayeeDirectory");
  await token.write.mint([owner.account.address, usd("100")]);
  await token.write.approve([vault.address, usd("100")]);
  await vault.write.deposit([usd("50")]);
  const now = BigInt(await time.latest());
  // perTx 5, budget 8/day, review above 3, 7 days, allow-list [merchant]
  await vault.write.createMandate([
    agent.account.address, usd("5"), usd("8"), DAY, now + 7n * DAY, usd("3"),
    toHex("shopping-bot", { size: 32 }), [merchant.account.address],
  ]);
  const dirAsMerchant = await hre.viem.getContractAt("PayeeDirectory", dir.address, { client: { wallet: merchant } });
  await dirAsMerchant.write.registerMerchant(["coffee-shop", ""]);
  const chainId = await publicClient.getChainId();
  const request = (amount: string, invoice: string, payTo: Address = merchant.account.address, payee = "coffee-shop") =>
    createPaymentRequest({ chainId, vault: vault.address, payTo, amount: usd(amount), invoice, payee, directory: dir.address, now: Number(now) + 1 });
  return { owner, agent, merchant, impostor, other, publicClient, token, vault, dir, request };
}

describe("SDK (pay with mandate)", () => {
  it("hand-written ABIs match the compiled contracts", async () => {
    for (const [name, abi] of [["MandateVault", vaultAbi], ["PayeeDirectory", directoryAbi]] as const) {
      const compiled = (await hre.artifacts.readArtifact(name)).abi as any[];
      const sel = (item: any) => `${item.type} ${formatAbiItem(item)}`;
      const have = new Set(compiled.filter((i) => ["function", "event", "error"].includes(i.type)).map(sel));
      for (const item of abi as readonly any[]) expect(have.has(sel(item)), `${name}.${item.name}`).to.equal(true);
    }
  });

  it("full flow: request → agent check → sign → header → merchant relays → verified paid", async () => {
    const { agent, merchant, publicClient, token, vault, request } = await loadFixture(fixture);
    const req = request("2", "INV-1");
    const check = await checkPaymentRequest(publicClient, req, { mandateId: 1n, vault: vault.address, requirePayee: true });
    expect(check).to.deep.equal({ ok: true, escalates: false });

    const intent = await signPaymentIntent(agent, req, { mandateId: 1n });
    const received = decodePaymentHeader(encodePaymentHeader(intent));
    expect(matchesRequest(req, received, req.validUntil - 1).ok).to.equal(true);

    const before = await token.read.balanceOf([merchant.account.address]);
    const txHash = await submitIntent(publicClient, merchant, vault.address, received); // merchant pays gas
    const v = await verifyPayment(publicClient, { txHash, vault: vault.address, merchant: merchant.account.address, amount: usd("2"), invoice: "INV-1" });
    expect(v.status).to.equal("paid");
    if (v.status === "paid") expect(v.agent).to.equal(getAddress(agent.account.address));
    expect((await token.read.balanceOf([merchant.account.address])) - before).to.equal(usd("2"));
  });

  it("agent refuses look-alike payees, wrong chain/vault, unlisted merchants and replays before signing", async () => {
    const { agent, merchant, impostor, publicClient, vault, request } = await loadFixture(fixture);
    const ctx = { mandateId: 1n, vault: vault.address };

    const phish = await checkPaymentRequest(publicClient, request("1", "INV-2", impostor.account.address), ctx);
    expect(phish.ok).to.equal(false);
    if (!phish.ok) expect(phish.reason).to.include("coffee-shop");

    expect((await checkPaymentRequest(publicClient, { ...request("1", "INV-2"), chainId: 1 }, ctx)).ok).to.equal(false);
    expect((await checkPaymentRequest(publicClient, request("1", "INV-2"), { ...ctx, vault: impostor.account.address })).ok).to.equal(false);

    const noHandle = { ...request("1", "INV-2", impostor.account.address), payee: undefined };
    const unlisted = await checkPaymentRequest(publicClient, noHandle, ctx);
    expect(unlisted).to.deep.equal({ ok: false, reason: "merchant is not on this mandate's allow-list" });
    expect((await checkPaymentRequest(publicClient, noHandle, { ...ctx, requirePayee: true })).ok).to.equal(false);

    const req = request("1", "INV-3");
    await submitIntent(publicClient, merchant, vault.address, await signPaymentIntent(agent, req, { mandateId: 1n }));
    expect(await checkPaymentRequest(publicClient, req, ctx)).to.deep.equal({ ok: false, reason: "invoice already paid" });
  });

  it("agent sees the cap and the review threshold; merchant waits for the owner on escalation", async () => {
    const { owner, agent, merchant, publicClient, vault, request } = await loadFixture(fixture);
    const ctx = { mandateId: 1n, vault: vault.address };
    const over = await checkPaymentRequest(publicClient, request("6", "INV-4"), ctx);
    expect(over.ok).to.equal(false);

    const req = request("4", "INV-5");
    expect(await checkPaymentRequest(publicClient, req, ctx)).to.deep.equal({ ok: true, escalates: true });
    const txHash = await submitIntent(publicClient, merchant, vault.address, await signPaymentIntent(agent, req, { mandateId: 1n }));
    const v = await verifyPayment(publicClient, { txHash, vault: vault.address, merchant: merchant.account.address, amount: usd("4"), invoice: "INV-5" });
    expect(v.status).to.equal("escalated");
    if (v.status !== "escalated") return;
    expect(await pendingStatus(publicClient, vault.address, v.pendingId)).to.equal("waiting");
    await vault.write.approvePending([v.pendingId], { account: owner.account });
    expect(await pendingStatus(publicClient, vault.address, v.pendingId)).to.equal("approved");
  });

  it("merchant rejects intents that do not match its request, and verification rejects other payments", async () => {
    const { agent, merchant, publicClient, vault, request } = await loadFixture(fixture);
    const req = request("2", "INV-6");
    const intent = await signPaymentIntent(agent, req, { mandateId: 1n });
    const t = req.validUntil - 1;
    expect(matchesRequest(req, { ...intent, amount: usd("1").toString() }, t).ok).to.equal(false);
    expect(matchesRequest(req, { ...intent, ref: invoiceRef("INV-7") }, t).ok).to.equal(false);
    expect(matchesRequest(req, intent, req.validUntil + 1).ok).to.equal(false);

    const txHash = await submitIntent(publicClient, merchant, vault.address, intent);
    const base = { txHash, vault: vault.address, merchant: merchant.account.address };
    expect((await verifyPayment(publicClient, { ...base, amount: usd("2"), invoice: "INV-other" })).status).to.equal("invalid");
    expect((await verifyPayment(publicClient, { ...base, amount: usd("3"), invoice: "INV-6" })).status).to.equal("invalid");
    expect((await verifyPayment(publicClient, { ...base, amount: usd("2"), invoice: "INV-6", vault: merchant.account.address })).status).to.equal("invalid");
  });

  it("a forged or replayed intent is refused in simulation, before any gas is spent", async () => {
    const { agent, other, merchant, publicClient, vault, request } = await loadFixture(fixture);
    const req = request("1", "INV-8");
    const forged = await signPaymentIntent(other, req, { mandateId: 1n });
    let err = "";
    try { await submitIntent(publicClient, merchant, vault.address, forged); } catch (e: any) { err = revertReason(e); }
    expect(err).to.equal("BadSignature");

    const good = await signPaymentIntent(agent, req, { mandateId: 1n });
    await submitIntent(publicClient, merchant, vault.address, good);
    err = "";
    try { await submitIntent(publicClient, merchant, vault.address, good); } catch (e: any) { err = revertReason(e); }
    expect(err).to.equal("RefAlreadyUsed");
  });
});
