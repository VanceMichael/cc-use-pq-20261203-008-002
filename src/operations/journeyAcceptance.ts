import { once } from "node:events";
import { strict as assert } from "node:assert";
import { freightServer } from "../http.js";
import { Store } from "../ledger/sqlite.js";
import { inspectState } from "../ledger/audit.js";
import { base, carrier, clerk, evidence, finance, gate, planner, receiver } from "./fixtures.js";
import type { Actor } from "../rules.js";
import type { Journey } from "../journey/through.js";
import type { Manifest } from "../terminal/manifests.js";
import type { ReceiptBatch, Resolution } from "../terminal/receipts.js";
import type { Bill } from "../finance/settlement.js";
import type { GateNote } from "../terminal/gates.js";

const mohanGate: Actor = { name: "gate-mohan-http", role: "gate", scope: "mohan" };
const mohanClerk: Actor = { name: "clerk-mohan-http", role: "clerk", scope: "mohan" };
const mohanJudge: Actor = { name: "judge-mohan-http", role: "clerk", scope: "mohan" };
const mohanReceiver: Actor = { name: "receiver-mohan-http", role: "receiver", scope: "mohan" };

const journeyRates = {
  id: "winter-jt", start: base, end: base + 120_000,
  rates: {
    dry: { base: 1500, perUnit: 180, per100Kg: 75 },
    chilled: { base: 3000, perUnit: 320, per100Kg: 95 },
  },
  noShowFee: 450, denialFee: 800,
};

/** 真实 HTTP 链路下的两段联运验收：双段登记、中转差异闸门、改量复核、全程账单与审计。 */
export async function acceptJourney(): Promise<void> {
  let now = base;
  const store = new Store(":memory:", () => now);
  const server = freightServer(store);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  let next = 0;
  async function call<T>(actor: Actor, command: string, data: object, write = true, key?: string) {
    const response = await fetch(origin + (write ? "/commands" : "/queries"), {
      method: "POST",
      headers: { "content-type": "application/json", "x-freight-role": actor.role,
        "x-freight-user": actor.name, "x-freight-scope": actor.scope },
      body: JSON.stringify({ command, data, ...(write ? { key: key ?? "jt-r" + ++next } : {}) }),
    });
    const value = await response.json() as { revision: number; result: T; error?: { code: string } };
    return { response, ...value };
  }
  async function accepted<T>(...args: Parameters<typeof call>) {
    const result = await call<T>(...args);
    assert.equal(result.response.status, 200, JSON.stringify(result.error));
    return result;
  }
  try {
    await accepted(finance, "tariff.publish", journeyRates);
    await accepted(planner, "yard.open", { id: "cold-km", terminal: "kunming", capacity: 8, chilled: true });
    await accepted(planner, "yard.open", { id: "cold-mh", terminal: "mohan", capacity: 8, chilled: true });
    const leg1 = await accepted(planner, "slot.open", {
      id: "http-leg1", origin: "kunming", destination: "mohan",
      opens: base, cutoff: base + 4_000, departs: base + 8_000,
      capacityKg: 2400, capacityUnits: 8, accepts: ["dry", "chilled"], priceBook: "winter-jt",
    });
    const leg2 = await accepted(planner, "slot.open", {
      id: "http-leg2", origin: "mohan", destination: "vientiane",
      opens: base, cutoff: base + 18_000, departs: base + 20_000,
      capacityKg: 2400, capacityUnits: 8, accepts: ["dry", "chilled"], priceBook: "winter-jt",
    });

    const itinerary = {
      kind: "chilled" as const,
      first: { slot: "http-leg1", load: { kg: 700, units: 3 } },
      second: { slot: "http-leg2", load: { kg: 700, units: 3 } },
      transfer: { from: base + 8_000, to: base + 18_000 },
    };
    const estimate = await accepted<{ termsHash: string }>(carrier, "journey.estimate", itinerary, false);
    const booked = await accepted<Journey>(carrier, "journey.reserve", {
      ...itinerary, id: "http-jt", consignment: "http-crate", termsHash: estimate.result.termsHash,
    }, true, "http-jt-book");
    assert.equal(booked.result.legs[0]!.destination, "mohan");
    assert.equal(booked.result.legs[1]!.origin, "mohan");

    now = base + 2_000;
    const scale1 = await accepted<GateNote>(gate, "gate.measure", {
      id: "http-scale-1", booking: "http-jt-leg1", revision: booked.revision,
      at: now, load: { kg: 760, units: 3 }, seal: "http-seal", evidence: evidence("a"),
    });
    await accepted(clerk, "gate.inspect", {
      id: "http-insp-1", booking: "http-jt-leg1", revision: scale1.revision,
      measurement: scale1.result.hash, result: "approve", evidence: evidence("b"), reason: "HTTP 起运站核验",
    });
    await accepted(gate, "yard.place", {
      id: "http-place-1", booking: "http-jt-leg1", bay: "cold-km", measurement: scale1.result.hash,
    });
    now = base + 8_000;
    const manifest1 = await accepted<Manifest>(clerk, "manifest.issue", {
      id: "http-man-1", slot: "http-leg1", revision: leg1.revision,
    });

    now = base + 9_000;
    const receipt1 = await accepted<ReceiptBatch>(mohanReceiver, "receipt.record", {
      id: "http-rcpt-1", manifest: manifest1.result.id, hash: manifest1.result.hash,
      rows: [{ booking: "http-jt-leg1", at: now, load: { kg: 742, units: 3 },
        seal: "http-seal", evidence: evidence("c"), explanation: "HTTP 换装复磅落差" }],
    });
    assert.equal(receipt1.result.rows[0]!.status, "disputed");

    now = base + 10_000;
    const scale2 = await accepted<GateNote>(mohanGate, "gate.measure", {
      id: "http-scale-2", booking: "http-jt-leg2", revision: booked.revision,
      at: now, load: { kg: 742, units: 3 }, seal: "http-seal", evidence: evidence("e"),
    });
    await accepted(mohanClerk, "gate.inspect", {
      id: "http-insp-2", booking: "http-jt-leg2", revision: scale2.revision,
      measurement: scale2.result.hash, result: "approve", evidence: evidence("f"), reason: "HTTP 换装补正核准",
    });
    await accepted(mohanGate, "yard.place", {
      id: "http-place-2", booking: "http-jt-leg2", bay: "cold-mh", measurement: scale2.result.hash,
    });

    // 差异未裁决：第二段清单必须被行程闸门拒绝。
    now = base + 20_000;
    const blocked = await call(mohanClerk, "manifest.issue", {
      id: "http-man-2", slot: "http-leg2", revision: leg2.revision,
    });
    assert.equal(blocked.error?.code, "transfer-dispute-open", JSON.stringify(blocked.error));

    now = base + 10_500;
    const ruling = await accepted<Resolution>(mohanJudge, "receipt.resolve", {
      booking: "http-jt-leg1", receipt: receipt1.result.rows[0]!.hash, basis: "destination",
      evidence: evidence("d"), reason: "HTTP 换装独立裁决采用接收量",
    });
    assert.equal(ruling.result.billable.kg, 742);

    now = base + 20_000;
    const manifest2 = await accepted<Manifest>(mohanClerk, "manifest.issue", {
      id: "http-man-2", slot: "http-leg2", revision: leg2.revision,
    });
    assert.equal(manifest2.result.total.kg, 742);

    now = base + 21_000;
    await accepted<ReceiptBatch>(receiver, "receipt.record", {
      id: "http-rcpt-2", manifest: manifest2.result.id, hash: manifest2.result.hash,
      rows: [{ booking: "http-jt-leg2", at: now, load: { kg: 742, units: 3 },
        seal: "http-seal", evidence: evidence("7") }],
    });

    const trace = await accepted<{ phase: string; legs: { handedTo?: { terminal: string } }[] }>(
      carrier, "journey.trace", { id: "http-jt" }, false);
    assert.equal(trace.result.phase, "delivered-final");
    assert.equal(trace.result.legs[0]!.handedTo?.terminal, "mohan");
    assert.equal(trace.result.legs[1]!.handedTo?.terminal, "vientiane");

    const bill = await accepted<Bill>(finance, "bill.issue", {
      id: "http-bill", booking: "http-jt", revision: booked.revision,
    });
    assert.equal(bill.result.journey, "http-jt");
    assert.equal(bill.result.total, 9440);

    const inspected = store.inspect();
    assert.deepEqual(inspected.faults, []);
    assert.deepEqual(inspectState(inspected.state), []);
    console.log(JSON.stringify({
      行程: "http-jt",
      阶段: trace.result.phase,
      第一段交给: trace.result.legs[0]!.handedTo?.terminal,
      第二段交给: trace.result.legs[1]!.handedTo?.terminal,
      全程结算分: bill.result.total,
      审计问题: 0,
    }, null, 2));
  } finally {
    const stopped = once(server, "close");
    server.close();
    await stopped;
    store.close();
  }
}
