import type { Slots } from "../booking/calendar.js";
import type { Booking, Bookings } from "../booking/reservations.js";
import { charges } from "./prices.js";
import { manifestForBooking } from "../terminal/manifests.js";
import type { Manifests } from "../terminal/manifests.js";
import type { Refusals } from "../terminal/gates.js";
import { receiptFor } from "../terminal/receipts.js";
import type { Receiving } from "../terminal/receipts.js";
import type { Journeys, Journey } from "../journey/through.js";
import { allow, available, digest, fields, fingerprint, id, integer, lookup, requireThat,
  scoped, sum, text } from "../rules.js";
import type { Context, Data } from "../rules.js";

export interface Line {
  basis: "basic" | "handling" | "mass" | "denial" | "no-show" | "credit";
  cents: number;
  /** 联运账单中该行属于哪一段（1=起运→换装，2=换装→终到）。 */
  segment?: 1 | 2;
}

export interface BillSegment {
  segment: 1 | 2;
  booking: string;
  slot: string;
  manifest: string;
  evidence: string;
  kg: number;
  units: number;
  lines: Line[];
}

export interface Bill {
  id: string;
  booking: string;
  carrier: string;
  tariff: string;
  currency: "CNY";
  manifest: string;
  evidence: string;
  lines: Line[];
  total: number;
  issuedAt: number;
  issuedBy: string;
  hash: string;
  /** 全程两段联运的最终账单：一张票覆盖各已履约段。 */
  journey?: string;
  segments?: BillSegment[];
}

export interface Credit {
  id: string;
  bill: string;
  billHash: string;
  reason: string;
  evidence: string;
  cents: number;
  at: number;
  issuedBy: string;
  hash: string;
}

export interface Ledger {
  bills: Record<string, Bill>;
  byBooking: Record<string, string>;
  byJourney: Record<string, string>;
  credits: Record<string, Credit>;
}

function billable(booking: Booking, receiving: Receiving, refusals: Refusals): { evidence: string; lines: Line[] } {
  const quote = booking.quote;
  if (booking.state === "denied") {
    return { evidence: lookup(refusals, booking.id, "gate denial").hash,
      lines: [{ basis: "denial", cents: quote.denialFee }] };
  }
  if (booking.state === "no-show") {
    return { evidence: digest({ booking: booking.id, state: booking.state }),
      lines: [{ basis: "no-show", cents: quote.noShowFee }] };
  }
  requireThat(booking.state === "received", "not-billable", booking.id);
  const receipt = receiptFor(receiving, booking.id);
  const decision = receiving.resolutions[booking.id];
  requireThat(receipt.status === "matched" || decision !== undefined, "unresolved-receipt", booking.id);
  const amounts = charges(decision?.billable ?? receipt.measured, quote.rate);
  return {
    evidence: decision?.hash ?? receipt.hash,
    lines: [{ basis: "basic", cents: amounts.basic }, { basis: "handling", cents: amounts.handling },
      { basis: "mass", cents: amounts.mass }],
  };
}

/** 计算一个已完成交接段的出件明细；清单必须存在（该段确实已装车发运）。 */
function performedSegment(manifests: Manifests, slots: Slots, booking: Booking,
  receiving: Receiving, segment: 1 | 2): BillSegment {
  const slot = lookup(slots, booking.slot, "slot");
  const manifestKey = lookup(manifests.bySlot, slot.id, "segment manifest");
  const manifest = lookup(manifests.items, manifestKey, "manifest");
  const receipt = receiptFor(receiving, booking.id);
  const decision = receiving.resolutions[booking.id];
  requireThat(receipt.status === "matched" || decision !== undefined,
    "unresolved-receipt", booking.id);
  const quantities = decision?.billable ?? receipt.measured;
  const amounts = charges(quantities, booking.quote.rate);
  return {
    segment,
    booking: booking.id,
    slot: slot.id,
    manifest: manifest.hash,
    evidence: decision?.hash ?? receipt.hash,
    kg: quantities.kg,
    units: quantities.units,
    lines: [
      { basis: "basic", cents: amounts.basic, segment },
      { basis: "handling", cents: amounts.handling, segment },
      { basis: "mass", cents: amounts.mass, segment },
    ],
  };
}

/**
 * 全程联运最终账单：仅当末站收货结清，或经授权办结（部分中止）时才可生成。
 * 授权办结只对实际已完成交接的段计费；未走的段不产生费用，依据留在行程记录里。
 */
export function generateJourneyBill(ledger: Ledger, journeys: Journeys, bookings: Bookings,
  slots: Slots, manifests: Manifests, receiving: Receiving, input: Data, ctx: Context): Bill {
  allow(ctx.actor, "finance");
  fields(input, ["id", "booking", "revision"]);
  const key = id(input.id, "bill");
  available(ledger.bills, key, "bill");
  const journeyId = id(input.booking, "journey");
  const journey: Journey = lookup(journeys, journeyId, "journey");
  available(ledger.byJourney, journey.id, "journey bill");
  requireThat(journey.revision === integer(input.revision, "journey revision"),
    "stale-journey", journey.id);

  const finalRef = journey.legs[1]!;
  const finalBooking = lookup(bookings, finalRef.booking, "final leg booking");
  const finalLink = receiving.byBooking[finalBooking.id];
  const finalRow = finalLink && receiving.batches[finalLink.batch]?.rows[finalLink.index];
  const finalSettled = finalBooking.state === "received" && Boolean(finalRow)
    && (finalRow!.status === "matched" || receiving.resolutions[finalBooking.id] !== undefined);
  requireThat(finalSettled || journey.completion !== undefined, "not-billable", journey.id);

  const segments: BillSegment[] = [];
  for (const ref of journey.legs) {
    const legBooking = lookup(bookings, ref.booking, "leg booking");
    if (!manifests.bySlot[ref.slot]) continue;
    const link = receiving.byBooking[legBooking.id];
    const row = link && receiving.batches[link.batch]?.rows[link.index];
    const settled = Boolean(row) && (row!.status === "matched"
      || receiving.resolutions[legBooking.id] !== undefined);
    if (!settled) {
      // 正常末站收货路径下两段都应结清；授权部分办结时未完成段直接不计。
      requireThat(journey.completion !== undefined, "unresolved-receipt", legBooking.id);
      continue;
    }
    segments.push(performedSegment(manifests, slots, legBooking, receiving, ref.segment));
  }
  requireThat(segments.length > 0, "not-billable", journey.id);
  const finalSegment = segments.find(item => item.segment === 2) ?? segments.at(-1)!;
  const lines = segments.flatMap(segment => segment.lines);
  const body = {
    id: key, journey: journey.id, booking: finalRef.booking, carrier: journey.carrier,
    tariff: finalBooking.quote.book, currency: "CNY" as const,
    manifest: finalSegment.manifest, evidence: finalSegment.evidence,
    segments, lines, total: sum(lines.map(line => line.cents)),
    issuedAt: ctx.now, issuedBy: ctx.actor.name,
  };
  const bill = { ...body, hash: digest(body) };
  ledger.bills[key] = bill;
  ledger.byBooking[finalRef.booking] = key;
  ledger.byJourney[journey.id] = key;
  return bill;
}

export function generateBill(ledger: Ledger, slots: Slots, bookings: Bookings, manifests: Manifests,
  receiving: Receiving, refusals: Refusals, journeys: Journeys, input: Data, ctx: Context) {
  allow(ctx.actor, "finance");
  fields(input, ["id", "booking", "revision"]);
  const key = id(input.id);
  available(ledger.bills, key, "bill");
  const requested = id(input.booking, "booking");
  if (Object.hasOwn(journeys, requested)) {
    return generateJourneyBill(ledger, journeys, bookings, slots, manifests, receiving, input, ctx);
  }
  const booking = lookup(bookings, requested, "booking");
  // 联运票只能对行程开一张最终账单，禁止把某一段的到站当成整票送达单独出账。
  requireThat(!booking.journey, "journey-bill-only", booking.id);
  available(ledger.byBooking, booking.id, "booking bill");
  requireThat(booking.revision === integer(input.revision, "booking revision"), "stale-booking", booking.id);
  const manifest = manifestForBooking(manifests, slots, booking);
  const { evidence, lines } = billable(booking, receiving, refusals);
  const body = { id: key, booking: booking.id, carrier: booking.carrier, tariff: booking.quote.book,
    currency: booking.quote.currency, manifest: manifest.hash, evidence, lines,
    total: sum(lines.map(line => line.cents)), issuedAt: ctx.now, issuedBy: ctx.actor.name };
  const bill = { ...body, hash: digest(body) };
  ledger.bills[key] = bill;
  ledger.byBooking[booking.id] = key;
  return bill;
}

export function due(ledger: Ledger, bill: Bill): number {
  return bill.total - sum(Object.values(ledger.credits)
    .filter(credit => credit.bill === bill.id).map(credit => credit.cents));
}

export function issueCredit(ledger: Ledger, input: Data, ctx: Context) {
  allow(ctx.actor, "finance");
  fields(input, ["id", "bill", "hash", "cents", "evidence", "reason"]);
  const key = id(input.id);
  available(ledger.credits, key, "credit");
  const bill = lookup(ledger.bills, id(input.bill, "bill"), "bill");
  requireThat(bill.hash === input.hash, "bill-version", bill.id);
  requireThat(bill.issuedBy !== ctx.actor.name, "independent-review", "bill issuer cannot approve credit", 403);
  const evidence = fingerprint(input.evidence);
  requireThat(evidence !== bill.evidence && !Object.values(ledger.credits)
    .some(item => item.bill === bill.id && item.evidence === evidence),
  "duplicate-credit-evidence", bill.id);
  const cents = integer(input.cents, "credit cents", 1);
  requireThat(cents <= due(ledger, bill), "credit-exceeds-due", bill.id);
  const body = {
    id: key, bill: bill.id, billHash: bill.hash, reason: text(input.reason, "credit reason"),
    evidence, cents, at: ctx.now, issuedBy: ctx.actor.name,
  };
  const credit = { ...body, hash: digest(body) };
  ledger.credits[key] = credit;
  return { credit, remaining: due(ledger, bill) };
}

export function viewBill(ledger: Ledger, key: string, ctx: Context) {
  allow(ctx.actor, "finance", "carrier");
  const bill = lookup(ledger.bills, key, "bill");
  if (ctx.actor.role === "carrier") {
    scoped(ctx.actor, bill.carrier);
  }
  const credits = Object.values(ledger.credits).filter(item => item.bill === key);
  return { bill, credits, due: due(ledger, bill) };
}
