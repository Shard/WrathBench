/**
 * The auction house between three players: A posts, B finds and bids, C
 * outbids, B buys out and collects the item, A cancels one and collects the
 * gold of the other, and the refusals come back in words — a soulbound item,
 * the auctioneer out of reach (known to the client, and dropped by the server), a bid the server drops in silence, too little
 * money for a buyout and for a deposit, an own auction, another player's.
 *
 * Asserted on what the server did: money and bags before and after, the rows
 * the other player's search shows, the mail.
 *
 * Each character is its own account's (the core refuses a bid on an auction
 * of the same account), created for the run and deleted after it, at
 * Auctioneer Fitch's counter in Stormwind (`auction-stormwind`: level 1, 1g).
 * What A sells it buys from a grocer 65y away, because a fixture writes no
 * items. A sale's money is mailed an hour after the sale, so A logs out and
 * the `auction-stormwind-mail-due` scenario delivers that mail.
 *
 * Expiry is not here: the shortest auction runs 12 hours.
 *
 *   MODULE_ACCOUNT=SMOKE2 MODULE_ACCOUNT_B=SMOKE3 MODULE_ACCOUNT_C=SMOKE4 bun wb smoke auction
 */

import { connect, type AuctionListResult, type AuctionRow, type WrathClient } from "@wrathbench/sdk";
import { MODULE_SECRET } from "./lib/auth";
import { accountFixtureName, applyScenario, characterNames, deleteFixtureCharacters, ensureFixtureCharacter, type FixtureContext } from "./lib/fixture";
import { moduleBase, moduleHealth } from "./lib/module";
import { fail, stampedLog } from "./lib/report";
import { sdkCreateAndLogout } from "./lib/sdk";
import { smokeToken } from "./lib/session";

const BASE = moduleBase();
const RUN = crypto.randomUUID();
const SCENARIO = "auction-stormwind";
/** Thurman Mullby, general goods, and the drink he sells five at a time. */
const GROCER = { entry: 1285, map: 0, x: -8831.8, y: 596.4, z: 95.8 };
const MILK = 1179;
const HEARTHSTONE = 6948;
const GOLD = 10_000;

const started = Date.now();
const log = stampedLog("auction", started);

interface Player {
  account: string;
  character: string;
  ctx: FixtureContext;
  client: WrathClient;
}

function player(role: string, account: string): Omit<Player, "client"> {
  const character = accountFixtureName("Auc", account);
  const token = smokeToken("auction", { role, id: RUN });
  return {
    account,
    character,
    ctx: {
      base: BASE,
      account,
      character,
      token,
      log,
      fail,
      contendedDeadlineMs: 90_000,
      contendedRetryMs: 5_000,
      createAndLogout: () => sdkCreateAndLogout({ base: BASE, token: `${token}-create`, account, character, race: 1, class: 1 }),
    },
  };
}

async function enter(p: Omit<Player, "client">, scenario: string): Promise<Player> {
  await ensureFixtureCharacter(p.ctx);
  await applyScenario(p.ctx, scenario);
  const client = await connect({ baseUrl: BASE, token: p.ctx.token, secret: MODULE_SECRET });
  try {
    await client.createSession({ account: p.account, character: p.character, race: 1, class: 1 });
    await until(`${p.character}'s money, bags, auctioneer and mailbox`, () => client.state.money !== undefined && client.state.bag().items.length > 0 && auctioneer(client) !== undefined && mailbox(client) !== undefined, 20_000);
    const house = await client.openAuctionHouse(auctioneer(client)!);
    if (house.house !== "alliance" || house.depositPercent !== 5 || house.cutPercent !== 5) fail(`the house reads ${JSON.stringify(house)}, expected alliance at 5% and 5%`);
  } catch (e) {
    await client.logout().catch(() => {});
    client.close();
    throw e;
  }
  return { ...p, client };
}

async function until(what: string, ready: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const by = Date.now() + ms;
  while (!(await ready())) {
    if (Date.now() > by) fail(`${what}: not seen in ${ms / 1000}s`);
    await Bun.sleep(150);
  }
}
const auctioneer = (c: WrathClient) => c.state.units({ role: "auctioneer" })[0];
const mailbox = (c: WrathClient) => c.state.units({ type: "gameObject" }).find((u) => u.goType === "mailbox");
const money = (c: WrathClient): number => c.state.money?.value ?? fail("money unobserved");
const milk = (c: WrathClient): number => c.state.bag().items.reduce((n, i) => n + (i.itemId === MILK ? (i.count ?? 0) : 0), 0);
const equal = (what: string, got: unknown, want: unknown): void => {
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
};
/** An answer that has to be an ok. */
function good<T extends { ok: boolean }>(what: string, r: T): Extract<T, { ok: true }> {
  if (!r.ok) fail(`${what}: ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
}
/** An answer that has to be a refusal of `status`, and say `words`. */
function refused(what: string, r: { ok: boolean; status: string; hint?: string }, status: string, words: string): void {
  if (r.ok || r.status !== status || !r.hint?.includes(words)) fail(`${what}: ${JSON.stringify(r)}, expected ${status} saying ${JSON.stringify(words)}`);
  log(`PASS refused, ${what}: ${r.hint}`);
}
/** Run `act` and wait for the money to have moved by exactly `delta`. */
async function moves<T>(c: WrathClient, what: string, delta: number, act: () => Promise<T>): Promise<T> {
  const before = money(c);
  const out = await act();
  const by = Date.now() + 5_000;
  while (money(c) - before !== delta && Date.now() < by) await Bun.sleep(100);
  equal(`${what}: money moved`, money(c) - before, delta);
  return out;
}
const rows = (r: AuctionListResult): AuctionRow[] => good("a list", r).auctions;
const row = (r: AuctionListResult, id: number): AuctionRow => rows(r).find((a) => a.auctionId === id) ?? fail(`auction ${id} is not listed in ${JSON.stringify(r)}`);
/** The mailbox opened fresh, and in it the mail the house sent about an auction. */
async function auctionMail(c: WrathClient, kind: string, auctionId: number) {
  for (let i = 0; i < 20; i++) {
    const box = await c.openMailbox(mailbox(c)!);
    const mail = box.mails.find((m) => m.auction?.kind === kind && m.auction.auctionId === auctionId);
    if (mail !== undefined) {
      log(`mail: ${mail.senderName} | ${mail.subject} | ${mail.body}`);
      equal("the mail's sender", mail.senderName, "Auction House");
      return mail;
    }
    await Bun.sleep(500);
  }
  return fail(`no ${kind} mail for auction ${auctionId}`);
}
async function walk(c: WrathClient, to: { map: number; x: number; y: number; z: number }): Promise<void> {
  for (let i = 0; i < 5; i++) if ((await c.moveTo(to, { timeout: 45_000 })).ok) return;
  fail(`could not walk to ${JSON.stringify(to)}`);
}

const health = await moduleHealth(BASE);
if (!health?.ok) fail(`health not ok: ${JSON.stringify(health)}`);
const people = [
  player("a", process.env.MODULE_ACCOUNT ?? "SMOKE2"),
  player("b", process.env.MODULE_ACCOUNT_B ?? "SMOKE3"),
  player("c", process.env.MODULE_ACCOUNT_C ?? "SMOKE4"),
] as const;
log(`health ok: build=${health.build ?? "?"}; ${people.map((p) => `${p.character} on ${p.account}`).join(", ")}`);

const inWorld: WrathClient[] = [];
try {
  // A run that was killed leaves characters with goods in their bags; each run starts from fresh ones.
  await Promise.all(
    people.map(async (p) => {
      if ((await characterNames(p.ctx)).includes(p.character)) await deleteFixtureCharacters({ ...p.ctx, token: `${p.ctx.token}-old` }, [p.character]);
    }),
  );
  const entered = await Promise.allSettled(people.map((p) => enter(p, SCENARIO)));
  for (const e of entered) if (e.status === "fulfilled") inWorld.push(e.value.client);
  for (const e of entered) if (e.status === "rejected") throw e.reason;
  const [a, b, c] = inWorld as [WrathClient, WrathClient, WrathClient];

  // What a run that was killed left behind.
  for (const old of rows(await a.myAuctions())) await a.cancelAuction(old.auctionId);

  // Goods, and the auctioneer out of reach while A stands at the grocer.
  const counter = a.state.self.position!.value;
  await walk(a, GROCER);
  refused("the auctioneer out of reach", await a.postAuction("Hearthstone", { bid: 100 }), "too_far", "away");
  const grocer = a.state.units({ role: "vendor" }).find((u) => u.entry === GROCER.entry) ?? fail("the grocer is not in view");
  await a.vendorList(grocer);
  await until("the grocer's list", () => a.state.lastVendorList(grocer.guid) !== undefined);
  const stock = a.state.lastVendorList(grocer.guid)!.items.find((i) => i.itemId === MILK) ?? fail("the grocer sells no milk");
  await a.buyItem(grocer, MILK, stock.slot, 4);
  await until("the milk in A's bags", () => milk(a) >= 10);
  // Past the server's reach and inside the distance the SDK is sure of: the call goes out and the server drops it.
  const part = 16 / Math.hypot(GROCER.x - counter.x, GROCER.y - counter.y);
  await walk(a, { ...counter, x: counter.x + (GROCER.x - counter.x) * part, y: counter.y + (GROCER.y - counter.y) * part });
  const off = auctioneer(a)?.distance ?? fail("the auctioneer is not in view");
  if (off < 10 || off > 28) fail(`A stands ${off}y from the auctioneer, expected about 16-20`);
  refused(`a search from ${off.toFixed(1)}y`, await a.searchAuctions({ timeout: 3_000 }), "no_answer", "the auctioneer is not within");
  refused(`a post from ${off.toFixed(1)}y`, await a.postAuction("Hearthstone", { bid: 100, timeout: 3_000 }), "no_answer", "the auctioneer is not within");
  await walk(a, counter);
  const bought = milk(a);

  // A posts: one auction to be fought over, one to cancel, one nobody can afford.
  refused("a soulbound item", await a.postAuction("Hearthstone", { bid: 100 }), "refused", "cannot be auctioned");
  const post = async (count: number, bid: number, buyout: number, hours: 12 | 24 | 48): Promise<number> => {
    const before = money(a);
    const p = good("post", await a.postAuction("Ice Cold Milk", { count, bid, buyout, hours }));
    await until("the deposit", () => money(a) !== before, 5_000);
    equal(`the deposit for ${count} at ${hours}h`, before - money(a), p.deposit);
    return p.auctionId;
  };
  const fought = await post(3, 100, 500, 12);
  const dropped = await post(2, 200, 900, 24);
  const dear = await post(1, 300, 20_000, 48);
  await until("the posted milk to leave A's bags", () => milk(a) === bought - 6);
  log(`PASS post: ${fought}, ${dropped}, ${dear}; money ${money(a)}`);

  // B finds them, by the client's own filters.
  let found = rows(await b.searchAuctions({ name: "cold milk" }));
  await until("A's three auctions in B's search", async () => (found = rows(await b.searchAuctions({ name: "cold milk" }))).filter((r) => [fought, dropped, dear].includes(r.auctionId)).length === 3);
  const mine = found.filter((r) => [fought, dropped, dear].includes(r.auctionId));
  equal("the search's order, cheapest buyout first", mine.map((r) => r.auctionId), [fought, dropped, dear]);
  const seen = mine[0]!;
  equal("the row B sees", [seen.name, seen.count, seen.bid, seen.minBid, seen.buyout, seen.sellerName, seen.mine, seen.winning], ["Ice Cold Milk", 3, undefined, 100, 500, people[0].character, false, false]);
  for (const [r, hours] of [[mine[0]!, 12], [mine[1]!, 24], [mine[2]!, 48]] as const) if (r.minutesLeft > hours * 60 || r.minutesLeft < hours * 60 - 3) fail(`${r.minutesLeft} minutes left on a ${hours}h auction`);
  equal("dearest first", rows(await b.searchAuctions({ name: "cold milk", descending: true })).filter((r) => mine.some((m) => m.auctionId === r.auctionId)).map((r) => r.auctionId), [dear, dropped, fought]);
  equal("a search for weapons", rows(await b.searchAuctions({ name: "cold milk", class: 2 })), []);
  const past = good("a page past the end", await b.searchAuctions({ name: "cold milk", offset: 50 }));
  equal("a page past the end", [past.auctions, past.nextOffset], [[], undefined]);
  log(`PASS search: ${JSON.stringify(seen)}`);

  // B bids; C, whose list is now stale, is dropped in silence, then outbids.
  await c.searchAuctions({ name: "cold milk" });
  equal("B's bid", (await moves(b, "B's bid", -150, () => b.bidAuction(fought, 150))).status, "bid");
  refused("a bid under one placed since the list", await c.bidAuction(fought, 120), "no_answer", "someone has bid more");
  const asSeller = row(await a.myAuctions(), fought);
  equal("A sees the bid", [asSeller.bid, asSeller.mine], [150, true]);
  refused("a bid on an own auction", await a.bidAuction(fought, 400), "refused", "your own auction");
  equal("C's bid", (await moves(c, "C's bid", -200, () => c.bidAuction(fought, 200))).status, "bid");
  await until("B told it was outbid", () => b.state.auctionHouse()!.notices.some((n) => n.kind === "outbid" && n.auctionId === fought && n.bid === 200));
  const lost = row(await b.myBids(), fought);
  equal("B's bids", [lost.bid, lost.minBid, lost.winning], [200, 210, false]);
  equal("C's bids", row(await c.myBids(), fought).winning, true);
  const refund = await auctionMail(b, "outbid", fought);
  await moves(b, "B's bid returned", 150, () => b.takeMailMoney(refund.mailId));
  log("PASS outbid: notice, own bids and the bid returned by mail");

  // B's refusals, then the buyout and the item.
  refused("a bid under the minimum raise", await b.bidAuction(fought, 205), "bid_too_low", "210");
  refused("a buyout B cannot pay", await b.buyoutAuction(dear), "not_enough_money", "20000");
  refused("cancelling another player's auction", await b.cancelAuction(dropped), "refused", "not an auction of yours");
  equal("the buyout", (await moves(b, "the buyout", -500, () => b.buyoutAuction(fought))).status, "bought");
  await until("B told it won", () => b.state.auctionHouse()!.notices.some((n) => n.kind === "won" && n.auctionId === fought));
  await until("A told it sold", () => a.state.auctionHouse()!.notices.some((n) => n.kind === "sold" && n.auctionId === fought && n.bid === 500));
  const won = await auctionMail(b, "won", fought);
  good("taking the item", await b.takeMailItem(won.mailId, won.items[0]!.itemGuidLow));
  await until("the milk in B's bags", () => milk(b) === 3);
  refused("a bid on an auction already sold", await c.bidAuction(fought, 600), "refused", "not in this house");
  log("PASS buyout: paid, told, collected");

  // A cancels one and gets it back.
  good("the cancel", await a.cancelAuction(dropped));
  equal("the cancelled auction in B's search", rows(await b.searchAuctions({ name: "cold milk" })).some((r) => r.auctionId === dropped), false);
  const back = await auctionMail(a, "cancelled", dropped);
  good("taking the item back", await a.takeMailItem(back.mailId, back.items[0]!.itemGuidLow));
  await until("the milk back in A's bags", () => milk(a) === bought - 4);
  good("the second cancel", await a.cancelAuction(dear));
  log("PASS cancel: the item is back, the deposit is not");

  // The sale is announced at once, without its money.
  const pending = await auctionMail(a, "sale_pending", fought);
  equal("the pending mail's money", pending.money, 0);
  if (!pending.body.includes("comes in a second mail")) fail(`the pending mail does not say when the money comes: ${pending.body}`);

  // Too poor for the deposit: everything but 50 copper goes to B by mail.
  good("emptying A's purse", await a.sendMail(people[1].character, "purse", "", { money: money(a) - 80 }));
  await until("A at 50 copper", () => money(a) === 50);
  refused("a deposit A cannot pay", await a.postAuction("Ice Cold Milk", { bid: 100 }), "refused", "not enough money for the deposit");

  // The gold: A logs out, its mail is delivered, A comes back for it.
  await a.logout();
  a.close();
  inWorld.shift();
  const again = (await enter(people[0], "auction-stormwind-mail-due")).client;
  inWorld.unshift(again);
  equal("A's money at login", money(again), GOLD);
  const sold = await auctionMail(again, "sold", fought);
  const { bid, deposit, cut } = sold.auction!;
  equal("the sale's figures", [bid, deposit, cut, sold.money], [500, 100, 25, 575]);
  good("the gold", await moves(again, "the gold", 575, () => again.takeMailMoney(sold.mailId)));
  log("PASS sale: 500 + the deposit of 100 - the cut of 25 = 575 copper by mail");

  console.log(`PASS: auction (${((Date.now() - started) / 1000).toFixed(1)}s)`);
} catch (e) {
  console.log(`FAIL: ${String(e instanceof Error ? (e.stack ?? e.message) : e)}`);
  process.exitCode = 1;
} finally {
  await Promise.all(
    inWorld.map(async (client) => {
      const left = await client.myAuctions().catch(() => undefined);
      if (left?.ok) for (const r of left.auctions) await client.cancelAuction(r.auctionId).catch(() => {});
      await client.logout().catch(() => {});
      client.close();
    }),
  );
  await Promise.all(people.map((p) => deleteFixtureCharacters({ ...p.ctx, token: `${p.ctx.token}-x` }, [p.character])));
}
