import { bookingWindow, classes, normalizeLoad, routeMatches, useCapacity } from "../booking/calendar.js";
import type { CargoClass, Slot, Slots, WindowLoad } from "../booking/calendar.js";
import { slotLoad } from "../booking/reservations.js";
import type { Booking, Bookings } from "../booking/reservations.js";
import { effective, quote } from "../finance/prices.js";
import type { PriceBooks, Quote } from "../finance/prices.js";
import { allow, available, digest, fields, fingerprint, id, integer, lookup,
  object, option, requireThat, scoped, text } from "../rules.js";
import type { Actor, Context, Data } from "../rules.js";
import type { Receiving } from "../terminal/receipts.js";
import type { State } from "../ledger/state.js";

/**
 * 全程两段联运：一个 Journey 把起运站→换装站（第一段）与换装站→终到站（第二段）
 * 两个既有班次（Slot）的运单（Booking）串成一票。每一段仍走各自的磅单、核准、
 * 仓位、清单和回执；行程级记录只负责连续衔接、中转窗口、差异放行闸门、改下一段、
 * 中止保管与授权办结。
 */

export interface TransferWindow {
  from: number;
  to: number;
}

export interface JourneyLegRef {
  segment: 1 | 2;
  booking: string;
  slot: string;
  origin: string;
  destination: string;
}

export interface JourneyChange {
  hash: string;
  at: number;
  by: string;
  role: string;
  leg: 2;
  fromSlot: string;
  toSlot: string;
  load: WindowLoad;
  reason: string;
  resumesHold?: string;
}

export interface TransferHold {
  hash: string;
  at: number;
  by: string;
  role: string;
  reason: string;
  /** 货物保管方（场站或其指定组织） */
  custodian: string;
  /** 可继续运输的条件 */
  conditions: string;
  bay?: string;
  evidence: string;
}

export interface JourneyCompletion {
  hash: string;
  at: number;
  by: string;
  role: string;
  basis: "authorized";
  reason: string;
  evidence: string;
  disposition: string;
}

export type JourneyState = "registered" | "in-progress" | "suspended" | "completed";

export interface Journey {
  id: string;
  carrier: string;
  consignment: string;
  kind: CargoClass;
  transfer: TransferWindow;
  legs: [JourneyLegRef, JourneyLegRef];
  createdAt: number;
  revision: number;
  state: JourneyState;
  changes: JourneyChange[];
  holds: TransferHold[];
  completion?: JourneyCompletion;
  hash: string;
}

export type Journeys = Record<string, Journey>;

/** 行程中止通知在投递箱中的工件项（同时是投递 id 的一部分，须符合 id 字符集）。 */
export function stationNoticeItem(journeyId: string): string {
  return journeyId + "-station";
}
export function carrierNoticeItem(journeyId: string): string {
  return journeyId + "-carrier";
}
export function parseJourneyNoticeItem(item: string): string {
  if (item.endsWith("-station")) return item.slice(0, -"-station".length);
  if (item.endsWith("-carrier")) return item.slice(0, -"-carrier".length);
  return item;
}

export interface PlannedLeg {
  slot: Slot;
  load: WindowLoad;
  quote: Quote;
}

export interface JourneyPlan {
  kind: CargoClass;
  transfer: TransferWindow;
  first: PlannedLeg;
  second: PlannedLeg;
  termsHash: string;
}

export function parseTransferWindow(raw: unknown): TransferWindow {
  const value = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw as Data : {};
  fields(value, ["from", "to"]);
  const from = integer(value.from, "transfer.from", 0);
  const to = integer(value.to, "transfer.to", from + 1);
  return { from, to };
}

function parseLeg(raw: unknown, label: string): { slotId: string; load: WindowLoad } {
  const value = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw as Data : {};
  fields(value, ["slot", "load"]);
  return { slotId: id(value.slot, label + ".slot"), load: normalizeLoad(value.load) };
}

/**
 * 兼容等价写法：`legs:[{slot,load},{slot,load}]`、`transferWindow`/`window`、
 * 行内 `{slot,kg,units}` 等，统一规范化为内部 canonical 输入。
 */
export function normalizeJourneyInput(input: Data): Data {
  const out: Data = {};
  if (input.kind !== undefined) out.kind = input.kind;
  const window = input.transfer ?? input.transferWindow ?? input.connection ?? input.window;
  if (window !== undefined) out.transfer = window;
  if (input.first !== undefined || input.second !== undefined) {
    out.first = input.first;
    out.second = input.second;
  } else if (Array.isArray(input.legs)) {
    const legs = input.legs as unknown[];
    requireThat(legs.length === 2, "invalid-list", "itinerary must contain exactly two legs", 400);
    const normalize = (raw: unknown): Data => {
      const value = object(raw, "leg");
      const slot = value.slot ?? value.slotId;
      let load = value.load;
      if (load === undefined && value.kg !== undefined) {
        load = { kg: value.kg, units: value.units };
      }
      return { slot, load };
    };
    out.first = normalize(legs[0]);
    out.second = normalize(legs[1]);
  }
  for (const key of ["id", "consignment", "termsHash", "revision", "to", "reason", "load",
    "custodian", "conditions", "bay", "evidence", "disposition"]) {
    if (input[key] !== undefined) out[key] = input[key];
  }
  return out;
}

function planLeg(bookings: Bookings, slots: Slots, prices: PriceBooks,
  parsed: { slotId: string; load: WindowLoad }, kind: CargoClass, now: number, label: string): PlannedLeg {
  const slot = lookup(slots, parsed.slotId, label + " slot");
  bookingWindow(slot, now);
  requireThat(slot.accepts.includes(kind), "cargo-not-accepted", label + ": " + slot.id);
  useCapacity(slot, slotLoad(bookings, slot.id), parsed.load);
  const rateBook = effective(prices, slot.priceBook, now);
  return { slot, load: parsed.load, quote: quote(rateBook, kind, parsed.load) };
}

/** 完整行程可行性：两段都在预约窗口、都受理该货类、双容量都够，并锁定两段报价。 */
export function planJourney(bookings: Bookings, slots: Slots, prices: PriceBooks,
  input: Data, ctx: Context, withHash = true): JourneyPlan {
  const kind = option(input.kind, classes, "cargo class");
  const transfer = parseTransferWindow(input.transfer);
  const firstParsed = parseLeg(input.first, "first");
  const secondParsed = parseLeg(input.second, "second");
  const first = planLeg(bookings, slots, prices, firstParsed, kind, ctx.now, "first");
  const second = planLeg(bookings, slots, prices, secondParsed, kind, ctx.now, "second");
  // 连续两段：第一段终到站必须就是换装站，且等于第二段起运站。
  requireThat(first.slot.destination === second.slot.origin, "route-gap",
    "两段必须在同一换装站衔接：" + first.slot.destination + " → " + second.slot.origin);
  const terms = {
    carrier: ctx.actor.scope, kind, transfer,
    first: { slot: first.slot.id, revision: first.slot.revision, load: first.load, quote: first.quote },
    second: { slot: second.slot.id, revision: second.slot.revision, load: second.load, quote: second.quote },
  };
  return { kind, transfer, first, second, termsHash: withHash ? digest(terms) : "" };
}

export function estimateJourney(bookings: Bookings, slots: Slots, prices: PriceBooks,
  input: Data, ctx: Context): JourneyPlan {
  allow(ctx.actor, "carrier");
  fields(input, ["kind", "first", "second", "transfer"]);
  return planJourney(bookings, slots, prices, input, ctx);
}

function sealJourney(journey: Journey): string {
  const { hash: _hash, ...body } = journey;
  journey.hash = digest(body);
  return journey.hash;
}

function makeLegBooking(key: string, actor: Actor, consignment: string, plan: PlannedLeg,
  kind: CargoClass, leg: 1 | 2, journeyId: string, ctx: Context): Booking {
  return {
    id: key,
    carrier: actor.scope,
    consignment,
    slot: plan.slot.id,
    kind,
    booked: plan.load,
    quote: plan.quote,
    createdAt: ctx.now,
    state: "booked",
    revision: ctx.revision,
    history: [],
    journey: { id: journeyId, leg },
  };
}

/** 登记连续两段运输及中转窗口：两段占位在同一事务内成立，任一段失败则整票不存在。 */
export function registerJourney(journeys: Journeys, bookings: Bookings, slots: Slots,
  prices: PriceBooks, input: Data, ctx: Context): Journey {
  allow(ctx.actor, "carrier");
  fields(input, ["id", "consignment", "kind", "first", "second", "transfer", "termsHash"]);
  const key = id(input.id, "journey");
  available(journeys, key, "journey");
  const consignment = id(input.consignment, "consignment");
  requireThat(!Object.values(journeys).some(j => j.carrier === ctx.actor.scope
    && j.consignment === consignment), "consignment-in-use", consignment);
  const plan = planJourney(bookings, slots, prices, input, ctx);
  requireThat(plan.termsHash === input.termsHash, "quote-changed", "request a current full-itinerary estimate");
  const firstId = key + "-leg1";
  const secondId = key + "-leg2";
  available(bookings, firstId, "booking");
  available(bookings, secondId, "booking");
  const firstBooking = makeLegBooking(firstId, ctx.actor, consignment, plan.first, plan.kind, 1, key, ctx);
  const secondBooking = makeLegBooking(secondId, ctx.actor, consignment, plan.second, plan.kind, 2, key, ctx);
  bookings[firstId] = firstBooking;
  bookings[secondId] = secondBooking;
  const journey: Journey = {
    id: key,
    carrier: ctx.actor.scope,
    consignment,
    kind: plan.kind,
    transfer: plan.transfer,
    legs: [
      { segment: 1, booking: firstId, slot: plan.first.slot.id,
        origin: plan.first.slot.origin, destination: plan.first.slot.destination },
      { segment: 2, booking: secondId, slot: plan.second.slot.id,
        origin: plan.second.slot.origin, destination: plan.second.slot.destination },
    ],
    createdAt: ctx.now,
    revision: ctx.revision,
    state: "registered",
    changes: [],
    holds: [],
    hash: "",
  };
  sealJourney(journey);
  journeys[key] = journey;
  return journey;
}

export function journeyById(journeys: Journeys, key: string): Journey {
  return lookup(journeys, key, "journey");
}

/** 第一段在换装站的来件是否已经凭实际接收量确认（匹配或差异已裁决）。 */
export function transferReceiptSettled(bookings: Bookings, receiving: Receiving, journey: Journey): boolean {
  const firstBooking = bookings[journey.legs[0]!.booking];
  if (!firstBooking) return false;
  const link = receiving.byBooking[firstBooking.id];
  if (!link) return false;
  const batch = receiving.batches[link.batch];
  const row = batch?.rows[link.index];
  if (!row) return false;
  return row.status === "matched" || receiving.resolutions[firstBooking.id] !== undefined;
}

export function assertTransferSettled(bookings: Bookings, receiving: Receiving, journey: Journey): void {
  const firstBooking = bookings[journey.legs[0]!.booking];
  const link = firstBooking && receiving.byBooking[firstBooking.id];
  requireThat(link, "transfer-receipt-missing", journey.id);
  const batch = receiving.batches[link!.batch];
  const row = batch?.rows[link!.index];
  requireThat(row, "transfer-receipt-missing", journey.id);
  requireThat(row!.status === "matched"
    || receiving.resolutions[firstBooking!.id] !== undefined,
  "transfer-dispute-open", journey.id);
}

/** 第二段清单发车前的行程闸门：换装交接未结清（件数/铅封差异未办）不得放上第二段。 */
export function assertSecondLegReleased(state: State, slotId: string): void {
  const slot = lookup(state.slots, slotId, "slot");
  for (const booking of Object.values(state.bookings)) {
    if (booking.slot !== slot.id || !booking.journey || booking.journey.leg !== 2) continue;
    const journey = lookup(state.journeys, booking.journey.id, "journey");
    assertTransferSettled(state.bookings, state.receiving, journey);
  }
}

export function activeHold(journey: Journey): TransferHold | undefined {
  return [...journey.holds].reverse()
    .find(hold => !journey.changes.some(change => change.resumesHold === hold.hash));
}

/**
 * 改下一段：只允许把第二段改到同一换装路由上的后续班次，并用补正后的实货量重新核定
 * 占位。第一段已经完成的来件（运单、清单、回执）在任何情况下都不被触碰或撤销。
 */
export function rebookSecondLeg(journeys: Journeys, bookings: Bookings, slots: Slots,
  input: Data, ctx: Context): Journey {
  allow(ctx.actor, "carrier", "planner");
  fields(input, ["id", "to", "revision", "reason", "load"]);
  const journey = journeyById(journeys, id(input.id, "journey"));
  if (ctx.actor.role === "carrier") {
    scoped(ctx.actor, journey.carrier);
  }
  integer(input.revision, "journey leg revision");
  const legRef = journey.legs[1]!;
  const legBooking = lookup(bookings, legRef.booking, "second leg booking");
  requireThat(input.revision === legBooking.revision, "stale-booking", legBooking.id);
  const fromSlot = lookup(slots, legBooking.slot, "current second slot");
  const toSlot = lookup(slots, id(input.to, "target slot"), "target slot");
  requireThat(fromSlot.id !== toSlot.id, "same-slot", fromSlot.id);
  // 同一路由（换装站→终到站）的后续班次；不允许借改班换线路或动第一段。
  routeMatches(fromSlot, toSlot);
  bookingWindow(toSlot, ctx.now);
  requireThat(toSlot.accepts.includes(journey.kind), "cargo-not-accepted", toSlot.id);
  // 重量补正后用实货量重新核定占位；未给补正量时沿用最新核准量或预约量。
  const load = input.load === undefined
    ? (legBooking.measured ?? legBooking.booked)
    : normalizeLoad(input.load);
  useCapacity(toSlot, slotLoad(bookings, toSlot.id, legBooking.id), load);
  const hold = activeHold(journey);
  const changeBody = {
    at: ctx.now, by: ctx.actor.name, role: ctx.actor.role, leg: 2 as const,
    fromSlot: fromSlot.id, toSlot: toSlot.id, load: { ...load },
    reason: text(input.reason, "rebook reason"),
    ...(hold ? { resumesHold: hold.hash } : {}),
  };
  const change: JourneyChange = { ...changeBody, hash: digest(changeBody) };
  journey.changes.push(change);
  legRef.slot = toSlot.id;
  legBooking.slot = toSlot.id;
  legBooking.revision = ctx.revision;
  journey.state = "in-progress";
  journey.revision = ctx.revision;
  sealJourney(journey);
  return journey;
}

/**
 * 无法保留既有衔接时，由换装站（或全局计划员）登记中止保管：写明保管方与可继续
 * 运输条件。记录只追加、不撤销前段来件，并由 commands 层向场站与承运人投递通知。
 */
export function placeTransferHold(journeys: Journeys, bookings: Bookings, receiving: Receiving,
  yard: State["yard"], input: Data, ctx: Context): TransferHold {
  allow(ctx.actor, "clerk", "gate", "planner", "finance");
  fields(input, ["id", "revision", "reason", "custodian", "conditions", "bay", "evidence"]);
  const journey = journeyById(journeys, id(input.id, "journey"));
  integer(input.revision, "journey revision");
  requireThat(input.revision === journey.revision, "stale-journey", journey.id);
  const transferTerminal = journey.legs[0]!.destination;
  if (ctx.actor.role === "clerk" || ctx.actor.role === "gate") {
    scoped(ctx.actor, transferTerminal);
  }
  assertTransferSettled(bookings, receiving, journey);
  requireThat(!activeHold(journey), "hold-active", journey.id);
  const custodian = text(input.custodian, "custodian", 72);
  const conditions = text(input.conditions, "continuation conditions", 300);
  const evidence = fingerprint(input.evidence);
  let bay: string | undefined;
  if (input.bay !== undefined) {
    bay = id(input.bay, "bay");
    const bayRecord = lookup(yard.bays, bay, "bay");
    requireThat(bayRecord.terminal === transferTerminal, "wrong-terminal", bay);
    requireThat(journey.kind !== "chilled" || bayRecord.chilled, "bay-too-warm", bay);
  }
  const body = { at: ctx.now, by: ctx.actor.name, role: ctx.actor.role,
    reason: text(input.reason, "hold reason"), custodian, conditions,
    ...(bay ? { bay } : {}), evidence };
  const hold: TransferHold = { ...body, hash: digest(body) };
  journey.holds.push(hold);
  journey.state = "suspended";
  journey.revision = ctx.revision;
  sealJourney(journey);
  return hold;
}

/** 经授权明确办结行程（计划员/财务全局权限）。部分中止时只结算已完成的段。 */
export function completeJourney(journeys: Journeys, state: State, input: Data, ctx: Context): JourneyCompletion {
  allow(ctx.actor, "planner", "finance");
  fields(input, ["id", "revision", "reason", "evidence", "disposition"]);
  const journey = journeyById(journeys, id(input.id, "journey"));
  integer(input.revision, "journey revision");
  requireThat(input.revision === journey.revision, "stale-journey", journey.id);
  requireThat(!journey.completion, "journey-completed", journey.id);
  assertTransferSettled(state.bookings, state.receiving, journey);
  const disposition = input.disposition === undefined
    ? "authorized-close" : text(input.disposition, "disposition", 120);
  const body = { at: ctx.now, by: ctx.actor.name, role: ctx.actor.role, basis: "authorized" as const,
    reason: text(input.reason, "completion reason"), evidence: fingerprint(input.evidence), disposition };
  const completion: JourneyCompletion = { ...body, hash: digest(body) };
  journey.completion = completion;
  journey.state = "completed";
  journey.revision = ctx.revision;
  sealJourney(journey);
  return completion;
}

/** 行程当前进展阶段（只读派生，供 trace/看板/承运人查询）。 */
export function journeyPhase(state: State, journey: Journey): string {
  if (journey.completion) return "completed-authorized";
  const finalRef = journey.legs[1]!;
  const finalBooking = state.bookings[finalRef.booking];
  const finalLink = finalBooking && state.receiving.byBooking[finalBooking.id];
  if (finalBooking?.state === "received" && finalLink) {
    const row = state.receiving.batches[finalLink.batch]?.rows[finalLink.index];
    if (row && (row.status === "matched" || state.receiving.resolutions[finalBooking.id])) {
      return "delivered-final";
    }
  }
  if (state.manifests.bySlot[finalRef.slot]) return "second-leg-dispatched";
  if (activeHold(journey)) return "suspended-at-transfer";
  const firstRef = journey.legs[0]!;
  const firstBooking = state.bookings[firstRef.booking];
  if (firstBooking?.state === "received"
    || transferReceiptSettled(state.bookings, state.receiving, journey)) {
    return "at-transfer";
  }
  if (state.manifests.bySlot[firstRef.slot]) return "first-leg-dispatched";
  return "registered";
}
