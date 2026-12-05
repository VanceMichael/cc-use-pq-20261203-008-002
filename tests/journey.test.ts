import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Session, blocked } from "./session.js";
import { base, carrier, clerk, evidence, finance, gate, planner, receiver } from "../src/operations/fixtures.js";
import { sampleRates } from "../src/operations/acceptance.js";
import { inspectState } from "../src/ledger/audit.js";
import type { Actor } from "../src/rules.js";
import type { Slot } from "../src/booking/calendar.js";
import type { GateNote } from "../src/terminal/gates.js";
import type { Manifest } from "../src/terminal/manifests.js";
import type { ReceiptBatch, Resolution } from "../src/terminal/receipts.js";
import type { Bill } from "../src/finance/settlement.js";
import type { Journey, JourneyCompletion, TransferHold } from "../src/journey/through.js";
import type { Delivery } from "../src/delivery/mailbox.js";
import { acceptJourney } from "../src/operations/journeyAcceptance.js";

const TRANSFER = "mohan";
const gateMohan: Actor = { name: "gate-mohan", role: "gate", scope: TRANSFER };
const clerkMohan: Actor = { name: "clerk-mohan", role: "clerk", scope: TRANSFER };
const judgeMohan: Actor = { name: "judge-mohan", role: "clerk", scope: TRANSFER };
const receiverMohan: Actor = { name: "receiver-mohan", role: "receiver", scope: TRANSFER };
const judgeVientiane: Actor = { ...clerk, name: "judge-vientiane", scope: "vientiane" };
const relayMohan: Actor = { name: "relay-mohan", role: "relay", scope: TRANSFER };
const relayAcme: Actor = { name: "relay-acme", role: "relay", scope: "acme" };

interface TraceLeg {
  segment: number;
  booking: { id: string; state: string; slot: string };
  manifest?: { id: string; hash: string };
  receipt?: { hash: string; status: string; measured: { kg: number; units: number } };
  resolution?: { hash: string; billable: { kg: number; units: number } };
  handedTo?: { terminal: string; manifest: string; receiptBatch?: string };
}
interface JourneyTrace {
  journey: Journey;
  phase: string;
  legs: TraceLeg[];
  bill?: Bill;
}

function openWorld(s: Session, opts: { leg2?: Partial<Slot> } = {}) {
  s.command(finance, "tariff.publish", sampleRates());
  s.command(planner, "yard.open", { id: "cold-kunming", terminal: "kunming", capacity: 8, chilled: true });
  s.command(planner, "yard.open", { id: "cold-mohan", terminal: TRANSFER, capacity: 8, chilled: true });
  s.command(planner, "yard.open", { id: "dry-mohan", terminal: TRANSFER, capacity: 8, chilled: false });
  const leg1 = s.command<Slot>(planner, "slot.open", {
    id: "j-leg1", origin: "kunming", destination: TRANSFER,
    opens: base, cutoff: base + 4_000, departs: base + 8_000,
    capacityKg: 2400, capacityUnits: 8, accepts: ["dry", "chilled"], priceBook: "winter",
  });
  const leg2 = s.command<Slot>(planner, "slot.open", {
    id: "j-leg2", origin: TRANSFER, destination: "vientiane",
    opens: base, cutoff: base + 18_000, departs: base + 20_000,
    capacityKg: 2400, capacityUnits: 8, accepts: ["dry", "chilled"], priceBook: "winter",
    ...opts.leg2,
  });
  return { leg1, leg2 };
}

function journeyData(id: string, first = { kg: 700, units: 3 }, second = { kg: 700, units: 3 }) {
  return {
    kind: "chilled" as const,
    first: { slot: "j-leg1", load: first },
    second: { slot: "j-leg2", load: second },
    transfer: { from: base + 8_000, to: base + 18_000 },
    id,
    consignment: id + "-consignment",
  };
}

function reserve(s: Session, data: ReturnType<typeof journeyData>) {
  const estimate = s.query<{ termsHash: string }>(carrier, "journey.estimate",
    { kind: data.kind, first: data.first, second: data.second, transfer: data.transfer });
  return s.command<Journey>(carrier, "journey.reserve", { ...data, termsHash: estimate.termsHash });
}

function slotRevision(s: Session, id: string): number {
  return s.store.query(state => state.slots[id]!.revision);
}
function bookingRevision(s: Session, id: string): number {
  return s.store.query(state => state.bookings[id]!.revision);
}

/** 第一段：起运站验磅→核准→入仓→发车清单；换装站按实到数量回执（可制造差异并裁决）。 */
function runFirstLeg(s: Session, id: string, opts: {
  kg?: number; units?: number; receiptKg?: number; receiptUnits?: number;
  seal?: string; explanation?: string; resolve?: boolean; judgeEvidence?: string;
} = {}) {
  const b1 = id + "-leg1";
  const units = opts.units ?? 3;
  const seal = opts.seal ?? "seal-jt";
  s.now = base + 2_000;
  const note = s.command<GateNote>(gate, "gate.measure", {
    id: "scale-" + id + "-leg1", booking: b1, revision: bookingRevision(s, b1),
    at: s.now, load: { kg: opts.kg ?? 760, units }, seal, evidence: evidence("a"),
  });
  s.command(clerk, "gate.inspect", {
    id: "insp-" + id + "-leg1", booking: b1, revision: note.revision,
    measurement: note.result.hash, result: "approve", evidence: evidence("b"), reason: "起运站独立核验",
  });
  s.command(gate, "yard.place", {
    id: "place-" + id + "-leg1", booking: b1, bay: "cold-kunming", measurement: note.result.hash,
  });
  s.now = base + 8_000;
  const manifest = s.command<Manifest>(clerk, "manifest.issue", {
    id: "man-" + id + "-leg1", slot: "j-leg1", revision: slotRevision(s, "j-leg1"),
  });
  s.now = base + 9_000;
  const receipt = s.command<ReceiptBatch>(receiverMohan, "receipt.record", {
    id: "rcpt-" + id + "-leg1", manifest: manifest.result.id, hash: manifest.result.hash,
    rows: [{
      booking: b1, at: s.now, load: { kg: opts.receiptKg ?? (opts.kg ?? 760), units: opts.receiptUnits ?? units },
      seal, evidence: evidence("c"), ...(opts.explanation ? { explanation: opts.explanation } : {}),
    }],
  });
  let ruling: Resolution | undefined;
  if (opts.resolve && receipt.result.rows[0]!.status === "disputed") {
    s.now = base + 9_500;
    ruling = s.command<Resolution>(judgeMohan, "receipt.resolve", {
      booking: b1, receipt: receipt.result.rows[0]!.hash, basis: "destination",
      evidence: opts.judgeEvidence ?? evidence("d"), reason: "换装站独立复磅裁决采用接收量",
    }).result;
  }
  return { note: note.result, manifest: manifest.result, receipt: receipt.result, ruling };
}

/** 第二段准备：换装站补正复磅→核准→入换装冷藏仓（不发车）。 */
function prepareSecondLeg(s: Session, id: string, opts: { kg?: number; units?: number; slot?: string; seal?: string } = {}) {
  const b2 = id + "-leg2";
  const units = opts.units ?? 3;
  s.now = base + 10_000;
  const note = s.command<GateNote>(gateMohan, "gate.measure", {
    id: "scale-" + id + "-leg2", booking: b2, revision: bookingRevision(s, b2),
    at: s.now, load: { kg: opts.kg ?? 742, units }, seal: opts.seal ?? "seal-jt", evidence: evidence("e"),
  });
  s.command(clerkMohan, "gate.inspect", {
    id: "insp-" + id + "-leg2", booking: b2, revision: note.revision,
    measurement: note.result.hash, result: "approve", evidence: evidence("f"), reason: "换装站补正复磅核准",
  });
  s.command(gateMohan, "yard.place", {
    id: "place-" + id + "-leg2", booking: b2, bay: "cold-mohan", measurement: note.result.hash,
  });
  return note.result;
}

function issueSecondLeg(s: Session, id: string, slot = "j-leg2", at = base + 20_000) {
  s.now = at;
  return s.command<Manifest>(clerkMohan, "manifest.issue", {
    id: "man-" + id + "-leg2", slot, revision: slotRevision(s, slot),
  }).result;
}

test("完整两段行程登记即锁定双段运力，报价覆盖全程且可追踪每段交给谁", t => {
  const s = new Session();
  t.after(() => s.close());
  openWorld(s);
  const reserved = reserve(s, journeyData("jt-full"));
  assert.equal(reserved.result.legs.length, 2);
  assert.equal(reserved.result.legs[0]!.destination, TRANSFER);
  assert.equal(reserved.result.legs[1]!.origin, TRANSFER);
  // 两段容量都被预约占用。
  const leg1Status = s.query<{ remaining: { kg: number; units: number } }>(planner, "slot.status", { id: "j-leg1" });
  assert.deepEqual(leg1Status.remaining, { kg: 1700, units: 5 });
  const leg2Status = s.query<{ remaining: { kg: number; units: number } }>(planner, "slot.status", { id: "j-leg2" });
  assert.deepEqual(leg2Status.remaining, { kg: 1700, units: 5 });

  const first = runFirstLeg(s, "jt-full", { kg: 760, receiptKg: 742, explanation: "换装复磅落差", resolve: true });
  assert.equal(first.receipt.rows[0]!.status, "disputed");
  assert.equal(first.ruling?.billable.kg, 742);
  prepareSecondLeg(s, "jt-full", { kg: 742 });
  const secondManifest = issueSecondLeg(s, "jt-full");
  assert.deepEqual(secondManifest.rows.map(row => row.booking), ["jt-full-leg2"]);

  s.now = base + 21_000;
  const finalReceipt = s.command<ReceiptBatch>(receiver, "receipt.record", {
    id: "rcpt-jt-full-leg2", manifest: secondManifest.id, hash: secondManifest.hash,
    rows: [{ booking: "jt-full-leg2", at: s.now, load: { kg: 742, units: 3 },
      seal: "seal-jt", evidence: evidence("7") }],
  });
  assert.equal(finalReceipt.result.rows[0]!.status, "matched");

  const trace = s.query<JourneyTrace>(carrier, "journey.trace", { id: "jt-full" });
  assert.equal(trace.phase, "delivered-final");
  assert.equal(trace.legs[0]!.handedTo?.terminal, TRANSFER);
  assert.equal(trace.legs[0]!.receipt?.status, "disputed");
  assert.equal(trace.legs[0]!.resolution?.billable.kg, 742);
  assert.equal(trace.legs[1]!.handedTo?.terminal, "vientiane");
  assert.equal(trace.legs[1]!.receipt?.status, "matched");
  // 承运人也能从既有运单查询看到行程归属。
  const ref = s.query<{ journey?: Journey }>(carrier, "booking.trace", { booking: "jt-full-leg1" });
  assert.equal(ref.journey?.id, "jt-full");

  const bill = s.command<Bill>(finance, "bill.issue",
    { id: "bill-jt-full", booking: "jt-full", revision: reserved.revision });
  assert.equal(bill.result.journey, "jt-full");
  assert.equal(bill.result.segments?.length, 2);
  assert.deepEqual(bill.result.segments?.map(segment => segment.kg), [742, 742]);
  // 冷藏费率：每段 3000 + 3*320 + ceil(742/100)*95 = 4720 分，两段合计 9440。
  assert.equal(bill.result.total, 9440);
  assert.deepEqual(bill.result.lines.map(line => [line.basis, line.segment, line.cents]), [
    ["basic", 1, 3000], ["handling", 1, 960], ["mass", 1, 760],
    ["basic", 2, 3000], ["handling", 2, 960], ["mass", 2, 760],
  ]);
  // 不能绕过行程对单段运单直接出最终账。
  blocked(() => s.command(finance, "bill.issue",
    { id: "bill-leg1", booking: "jt-full-leg1", revision: bookingRevision(s, "jt-full-leg1") }),
  "journey-bill-only");

  // 对账周期同时覆盖两段发车清单时，行程账单只出现一次且金额为全程。
  s.now = base + 21_500;
  const period = { carrier: carrier.scope, from: base, to: s.now };
  const preview = s.query<{ token: string; unbilled: string[]; items: { bill: string }[] }>(
    finance, "statement.preview", period);
  assert.deepEqual(preview.unbilled, []);
  assert.equal(preview.items.length, 1);
  const statement = s.command(finance, "statement.issue",
    { ...period, id: "stmt-jt-full", token: preview.token });
  assert.equal((statement.result as { due: number }).due, 9440);

  const inspected = s.store.inspect();
  assert.deepEqual(inspected.faults, []);
  assert.deepEqual(inspectState(inspected.state), []);
});

test("任一段没有运力或两段不在同一换装站衔接时，登记整体失败且不留任何运单", t => {
  const s = new Session();
  t.after(() => s.close());
  openWorld(s, { leg2: { capacityKg: 100, capacityUnits: 8 } });
  const data = journeyData("jt-short");
  blocked(() => s.query(carrier, "journey.estimate",
    { kind: data.kind, first: data.first, second: data.second, transfer: data.transfer }), "mass-capacity");
  blocked(() => s.command(carrier, "journey.reserve", { ...data, termsHash: "0".repeat(64) }), "mass-capacity");
  assert.deepEqual(s.store.query(state => Object.keys(state.journeys)), []);
  assert.deepEqual(s.store.query(state => Object.keys(state.bookings)), []);

  // 第二段路由不衔接（起运站不是换装站）。
  s.command(planner, "slot.open", {
    id: "j-bad-route", origin: "beijing", destination: "vientiane",
    opens: base, cutoff: base + 18_000, departs: base + 20_000,
    capacityKg: 2400, capacityUnits: 8, accepts: ["dry", "chilled"], priceBook: "winter",
  });
  const bad = journeyData("jt-gap");
  blocked(() => s.query(carrier, "journey.estimate", {
    kind: bad.kind, first: bad.first,
    second: { slot: "j-bad-route", load: bad.second.load }, transfer: bad.transfer,
  }), "route-gap");
});

test("换装差异未裁决前争议货不能放上第二段，裁决后即可发车", t => {
  const s = new Session();
  t.after(() => s.close());
  openWorld(s);
  reserve(s, journeyData("jt-dispute"));
  const first = runFirstLeg(s, "jt-dispute", { kg: 760, receiptKg: 600, explanation: "件数重量均不符" });
  assert.equal(first.receipt.rows[0]!.status, "disputed");
  prepareSecondLeg(s, "jt-dispute", { kg: 600 });
  blocked(() => issueSecondLeg(s, "jt-dispute"), "transfer-dispute-open");
  assert.equal(s.store.query(state => state.manifests.bySlot["j-leg2"]), undefined);
  // 换装站不同人员持独立凭证裁决采用接收量。
  s.now = base + 9_600;
  s.command(judgeMohan, "receipt.resolve", {
    booking: "jt-dispute-leg1", receipt: first.receipt.rows[0]!.hash, basis: "destination",
    evidence: evidence("d"), reason: "铅封完好但复磅不同，以换装站接收量为准",
  });
  const manifest2 = issueSecondLeg(s, "jt-dispute");
  assert.deepEqual(manifest2.rows.map(row => row.booking), ["jt-dispute-leg2"]);
  assert.deepEqual(s.store.inspect().faults, []);
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});

test("错过衔接可用补正实货量改到同路由后续班次，前段来件不可撤销且容量重新核定", t => {
  const s = new Session();
  t.after(() => s.close());
  openWorld(s);
  const reserved = reserve(s, journeyData("jt-rebook", { kg: 800, units: 2 }, { kg: 800, units: 2 }));
  // 第一段准时完成并在换装站匹配接收。
  runFirstLeg(s, "jt-rebook", { kg: 800, units: 2, receiptKg: 800, receiptUnits: 2 });

  // 后续班次先开小容量，补正实货 1500kg 无法占位。
  const later = s.command<Slot>(planner, "slot.open", {
    id: "j-leg3", origin: TRANSFER, destination: "vientiane",
    opens: base + 9_000, cutoff: base + 40_000, departs: base + 42_000,
    capacityKg: 1000, capacityUnits: 8, accepts: ["dry", "chilled"], priceBook: "winter",
  });
  const leg1Before = s.store.query(state => ({
    manifest: state.manifests.items[state.manifests.bySlot["j-leg1"]!]!.hash,
    receipt: state.receiving.byBooking["jt-rebook-leg1"],
    b1Revision: state.bookings["jt-rebook-leg1"]!.revision,
    b1State: state.bookings["jt-rebook-leg1"]!.state,
  }));
  const rebookArgs = {
    id: "jt-rebook", to: "j-leg3", revision: reserved.revision,
    reason: "换装复磅补正为1500kg且原衔接班次已截载，改后续班次", load: { kg: 1500, units: 2 },
  };
  blocked(() => s.command(carrier, "journey.rebook", rebookArgs), "mass-capacity");
  assert.equal(s.store.query(state => state.bookings["jt-rebook-leg2"]!.slot), "j-leg2");

  // 扩容后改班成功，且只动第二段。
  s.command(planner, "slot.resize", { slot: "j-leg3", revision: later.revision,
    capacityKg: 2000, capacityUnits: 8, reason: "为补正货量增加后续班次载重" });
  const moved = s.command<Journey>(carrier, "journey.rebook", rebookArgs);
  assert.equal(moved.result.legs[1]!.slot, "j-leg3");
  assert.equal(moved.result.changes.length, 1);
  assert.equal(moved.result.changes[0]!.fromSlot, "j-leg2");
  assert.equal(moved.result.changes[0]!.toSlot, "j-leg3");
  assert.deepEqual(moved.result.changes[0]!.load, { kg: 1500, units: 2 });
  const leg1After = s.store.query(state => ({
    manifest: state.manifests.items[state.manifests.bySlot["j-leg1"]!]!.hash,
    receipt: state.receiving.byBooking["jt-rebook-leg1"],
    b1Revision: state.bookings["jt-rebook-leg1"]!.revision,
    b1State: state.bookings["jt-rebook-leg1"]!.state,
  }));
  assert.deepEqual(leg1After, leg1Before);
  // 原第二段运力释放，新班次按补正量占用。
  assert.deepEqual(
    s.query<{ remaining: { kg: number; units: number } }>(planner, "slot.status", { id: "j-leg2" }).remaining,
    { kg: 2400, units: 8 });
  assert.deepEqual(
    s.query<{ assigned: { kg: number; units: number } }>(planner, "slot.status", { id: "j-leg3" }).assigned,
    { kg: 800, units: 2 }); // 正式磅单前仍按预约量占账；改班时已用补正量1500核验容量
  // 改到不同路由会被拒绝。
  s.command(planner, "slot.open", {
    id: "j-other-route", origin: "mohan", destination: "kunming",
    opens: base + 9_000, cutoff: base + 50_000, departs: base + 52_000,
    capacityKg: 2400, capacityUnits: 8, accepts: ["dry", "chilled"], priceBook: "winter",
  });
  blocked(() => s.command(carrier, "journey.rebook", {
    id: "jt-rebook", to: "j-other-route", revision: bookingRevision(s, "jt-rebook-leg2"), reason: "想换返程",
  }), "route-mismatch");

  // 在新班次上按补正实货量验磅、核准、装车发车、终到收货。
  prepareSecondLeg(s, "jt-rebook", { kg: 1500, units: 2 });
  const manifest3 = issueSecondLeg(s, "jt-rebook", "j-leg3", base + 42_000);
  assert.equal(manifest3.slot, "j-leg3");
  s.now = base + 43_000;
  s.command(receiver, "receipt.record", {
    id: "rcpt-jt-rebook-leg2", manifest: manifest3.id, hash: manifest3.hash,
    rows: [{ booking: "jt-rebook-leg2", at: s.now, load: { kg: 1500, units: 2 },
      seal: "seal-jt", evidence: evidence("7") }],
  });
  const trace = s.query<JourneyTrace>(carrier, "journey.trace", { id: "jt-rebook" });
  assert.equal(trace.phase, "delivered-final");
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});

test("无法保留衔接时登记保管方与续运条件并通知场站和承运人，授权办结只计已完成段", t => {
  const s = new Session();
  t.after(() => s.close());
  openWorld(s);
  reserve(s, journeyData("jt-hold", { kg: 800, units: 2 }, { kg: 800, units: 2 }));
  runFirstLeg(s, "jt-hold", { kg: 800, units: 2, receiptKg: 800, receiptUnits: 2 });

  const holdRevision = journeyRevision(s, "jt-hold");
  const hold = s.command<TransferHold>(clerkMohan, "journey.hold", {
    id: "jt-hold", revision: holdRevision,
    reason: "后段班次临时取消且当日无替代运力，货物需冷藏暂存",
    custodian: "mohan-cold-yard", conditions: "j-leg3 恢复冷藏运力且补正磅单核准后可续运至 vientiane",
    bay: "cold-mohan", evidence: evidence("8"),
  });
  assert.equal(hold.result.custodian, "mohan-cold-yard");
  assert.equal(hold.result.bay, "cold-mohan");
  const trace = s.query<JourneyTrace>(carrier, "journey.trace", { id: "jt-hold" });
  assert.equal(trace.phase, "suspended-at-transfer");
  assert.equal(trace.journey.state, "suspended");
  assert.equal(trace.journey.holds[0]!.conditions.includes("续运"), true);
  // 看板的换装中止待办（换装站作为第一段到达方用 receiver 视角查 j-leg1 看板）。
  const board = s.query<{ actions: Record<string, { count: number; first: string[] }> }>(
    receiverMohan, "handover.board", { slot: "j-leg1" });
  assert.deepEqual(board.actions.journeyHold?.first, ["jt-hold"]);

  // 场站与承运人各自的投递箱都收到通知，租约取件内容为保管记录摘要。
  const stationMail = s.command<Delivery[]>(relayMohan, "delivery.claim", { count: 8, duration: 60_000 });
  const notice = stationMail.result.find(message => message.topic === "journey" && message.audience === TRANSFER);
  assert.ok(notice);
  const artifact = s.query<{ artifact: string }>(relayMohan, "delivery.artifact",
    { id: notice!.id, lease: notice!.lease!.id });
  assert.equal(artifact.artifact, hold.result.hash);
  const carrierMail = s.command<Delivery[]>(relayAcme, "delivery.claim", { count: 8, duration: 60_000 });
  const carrierNotice = carrierMail.result.find(message => message.topic === "journey");
  assert.ok(carrierNotice);
  assert.equal(carrierNotice?.audience, carrier.scope);

  // 中止期间不能出最终账；授权办结后只对已完成的第一段计费。
  blocked(() => s.command(finance, "bill.issue",
    { id: "bill-hold", booking: "jt-hold", revision: journeyRevision(s, "jt-hold") }), "not-billable");
  const completion = s.command<JourneyCompletion>(planner, "journey.complete", {
    id: "jt-hold", revision: journeyRevision(s, "jt-hold"),
    reason: "客户授权在换装站终止本票，第一段已交付保管方", evidence: evidence("9"),
    disposition: "terminated-at-transfer",
  });
  assert.equal(completion.result.basis, "authorized");
  const bill = s.command<Bill>(finance, "bill.issue",
    { id: "bill-hold", booking: "jt-hold", revision: journeyRevision(s, "jt-hold") });
  assert.equal(bill.result.segments?.length, 1);
  assert.equal(bill.result.segments?.[0]!.segment, 1);
  assert.equal(bill.result.total, 4400); // 冷藏 800kg/2件：3000+640+760
  assert.equal(bill.result.journey, "jt-hold");
  // 已完成段的清单与回执仍是审计可核依据。
  const inspected = s.store.inspect();
  assert.deepEqual(inspected.faults, []);
  assert.deepEqual(inspectState(inspected.state), []);
});

test("行程查询与登记受组织和场站范围约束", t => {
  const s = new Session();
  t.after(() => s.close());
  openWorld(s);
  reserve(s, journeyData("jt-scope"));
  blocked(() => s.query({ ...carrier, scope: "other-carrier" }, "journey.trace", { id: "jt-scope" }),
    "forbidden-scope");
  blocked(() => s.query({ ...receiver, scope: "nowhere" }, "journey.trace", { id: "jt-scope" }),
    "forbidden-scope");
  // 换装站人员可查本换乘行，起运站人员同样可见。
  assert.ok(s.query(judgeMohan, "journey.trace", { id: "jt-scope" }));
  assert.ok(s.query(clerk, "journey.trace", { id: "jt-scope" }));
  blocked(() => s.command({ ...clerkMohan, scope: "elsewhere" }, "journey.hold", {
    id: "jt-scope", revision: journeyRevision(s, "jt-scope"),
    reason: "x", custodian: TRANSFER, conditions: "y", evidence: evidence("8"),
  }), "forbidden-scope");
});

test("中止保管登记要求第一段换装交接已结清差异", t => {
  const s = new Session();
  t.after(() => s.close());
  openWorld(s);
  reserve(s, journeyData("jt-hold-bad"));
  runFirstLeg(s, "jt-hold-bad", { kg: 800, units: 2, receiptKg: 600, explanation: "差异未处理" });
  blocked(() => s.command(clerkMohan, "journey.hold", {
    id: "jt-hold-bad", revision: journeyRevision(s, "jt-hold-bad"),
    reason: "等待裁决", custodian: TRANSFER, conditions: "先办差异", evidence: evidence("8"),
  }), "transfer-dispute-open");
});

function journeyRevision(s: Session, id: string): number {
  return s.store.query(state => state.journeys[id]!.revision);
}

test("兼容 transfer.* 别名与 legs/transferWindow 等价入参", t => {
  const s = new Session();
  t.after(() => s.close());
  openWorld(s);
  const payload = {
    id: "jt-alias", consignment: "alias-crate", kind: "dry" as const,
    legs: [
      { slot: "j-leg1", load: { kg: 100, units: 1 } },
      { slot: "j-leg2", load: { kg: 100, units: 1 } },
    ],
    transferWindow: { from: base + 8_000, to: base + 18_000 },
  };
  const est = s.query<{ termsHash: string }>(carrier, "transfer.estimate", payload);
  const jt = s.command<Journey>(carrier, "transfer.register",
    { ...payload, termsHash: est.termsHash });
  assert.equal(jt.result.id, "jt-alias");
  assert.deepEqual(s.store.query(state => Object.keys(state.journeys)), ["jt-alias"]);
  const trace = s.query<JourneyTrace>(carrier, "transfer.trace", { id: "jt-alias" });
  assert.equal(trace.journey.id, "jt-alias");
  assert.equal(trace.phase, "registered");
  blocked(() => s.command(carrier, "transfer.rebook", {
    id: "jt-alias", to: "j-leg2", revision: jt.revision, reason: "同班次",
  }), "same-slot");
});

test("真实 HTTP 验收贯通两段联运、中转差异闸门与全程账单", async () => {
  await acceptJourney();
});
