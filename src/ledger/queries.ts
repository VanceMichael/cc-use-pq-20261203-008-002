import { estimate, getBooking, slotLoad } from "../booking/reservations.js";
import { viewBill } from "../finance/settlement.js";
import { readStatement, statementRows } from "../finance/statements.js";
import { unsettled } from "../terminal/receipts.js";
import { pending } from "../delivery/mailbox.js";
import { allow, fields, id, lookup, requireThat, scoped } from "../rules.js";
import type { Data, Context } from "../rules.js";
import { bayStatus } from "../terminal/yard.js";
import { board, billOutstanding } from "./handover.js";
import { reviewDeparture } from "../terminal/readiness.js";
import { portfolio } from "../finance/exceptions.js";
import { estimateJourney, journeyPhase, normalizeJourneyInput, parseJourneyNoticeItem } from "../journey/through.js";
import type { Journey, JourneyLegRef } from "../journey/through.js";
import type { State } from "./state.js";

function checkReference(state: State, data: Data, ctx: Context) {
  allow(ctx.actor, "carrier", "planner", "gate", "clerk", "receiver", "finance");
  fields(data, ["booking"]);
  const booking = getBooking(state.bookings, data, ctx);
  const slot = lookup(state.slots, booking.slot, "slot");
  if (ctx.actor.role === "gate") {
    scoped(ctx.actor, slot.origin);
  }
  if (ctx.actor.role === "clerk" || ctx.actor.role === "receiver") {
    const dispatched = booking.state === "departed" || booking.state === "received";
    const accessible = (ctx.actor.role === "clerk" && ctx.actor.scope === slot.origin)
      || (dispatched && ctx.actor.scope === slot.destination);
    requireThat(accessible, "forbidden-scope", booking.id, 403);
  }
  const measurements = Object.values(state.gates.notes).filter(entry => entry.booking === booking.id);
  const inspections = Object.values(state.decisions.records).filter(entry => entry.booking === booking.id);
  const receiptLink = state.receiving.byBooking[booking.id];
  const receipt = receiptLink && state.receiving.batches[receiptLink.batch]?.rows[receiptLink.index];
  const resolution = state.receiving.resolutions[booking.id];
  return {
    booking, measurements, inspections, receipt, resolution,
    refusal: state.refusals[booking.id],
    bill: state.ledger.byBooking[booking.id],
    manifest: state.manifests.bySlot[slot.id],
    journey: booking.journey ? state.journeys[booking.journey.id] : undefined,
  };
}

function legView(state: State, ref: JourneyLegRef) {
  const booking = lookup(state.bookings, ref.booking, "leg booking");
  const slot = lookup(state.slots, ref.slot, "slot");
  const manifestKey = state.manifests.bySlot[ref.slot];
  const manifest = manifestKey ? state.manifests.items[manifestKey] : undefined;
  const link = state.receiving.byBooking[ref.booking];
  const receipt = link ? state.receiving.batches[link.batch]?.rows[link.index] : undefined;
  const resolution = state.receiving.resolutions[ref.booking];
  const noteKey = state.gates.byBooking[ref.booking];
  const measurement = noteKey ? state.gates.notes[noteKey] : undefined;
  const inspectionKey = state.decisions.byBooking[ref.booking];
  const inspection = inspectionKey ? state.decisions.records[inspectionKey] : undefined;
  const placementKey = state.yard.byBooking[ref.booking];
  const placement = placementKey ? state.yard.placements[placementKey] : undefined;
  return {
    segment: ref.segment,
    booking,
    slot: { id: slot.id, origin: slot.origin, destination: slot.destination,
      opens: slot.opens, cutoff: slot.cutoff, departs: slot.departs, state: slot.state },
    manifest: manifest ? { id: manifest.id, hash: manifest.hash, issuedAt: manifest.issuedAt,
      origin: manifest.origin, destination: manifest.destination, rows: manifest.rows.map(row => row.booking) } : undefined,
    measurement: measurement ? { hash: measurement.hash, load: measurement.load, seal: measurement.seal, at: measurement.at } : undefined,
    inspection: inspection ? { hash: inspection.hash, result: inspection.result } : undefined,
    placement: placement && !placement.removed ? { id: placement.id, bay: placement.bay, hash: placement.hash } : undefined,
    receipt: receipt ? { hash: receipt.hash, status: receipt.status, measured: receipt.measured,
      seal: receipt.seal, at: receipt.at, terminal: manifest?.destination } : undefined,
    resolution: resolution ? { hash: resolution.hash, billable: resolution.billable } : undefined,
    /** 本段交给谁：本版清单的到达站与接收批次。 */
    handedTo: manifest ? { terminal: manifest.destination, manifest: manifest.id,
      receiptBatch: link?.batch } : undefined,
  };
}

function journeyTrace(state: State, data: Data, ctx: Context) {
  allow(ctx.actor, "carrier", "planner", "finance", "gate", "clerk", "receiver");
  fields(data, ["id"]);
  const journey: Journey = lookup(state.journeys, id(data.id), "journey");
  if (ctx.actor.role === "carrier") {
    scoped(ctx.actor, journey.carrier);
  }
  if (ctx.actor.role === "gate" || ctx.actor.role === "clerk" || ctx.actor.role === "receiver") {
    const terminals = new Set(journey.legs.flatMap(leg => [leg.origin, leg.destination]));
    requireThat(terminals.has(ctx.actor.scope), "forbidden-scope", journey.id, 403);
  }
  const billKey = state.ledger.byJourney[journey.id];
  return {
    journey,
    phase: journeyPhase(state, journey),
    legs: journey.legs.map(ref => legView(state, ref)),
    bill: billKey ? state.ledger.bills[billKey] : undefined,
  };
}

function terminalManifests(state: State, data: Data, ctx: Context) {
  allow(ctx.actor, "clerk", "receiver", "planner", "finance");
  fields(data, ["id"]);
  const manifest = lookup(state.manifests.items, id(data.id), "manifest");
  if (ctx.actor.role === "clerk" || ctx.actor.role === "receiver") {
    requireThat(ctx.actor.scope === manifest.origin || ctx.actor.scope === manifest.destination,
      "forbidden-scope", manifest.id, 403);
  }
  return { manifest, unsettled: unsettled(manifest, state.receiving) };
}

function slotStatus(state: State, data: Data, ctx: Context) {
  allow(ctx.actor, "carrier", "planner", "gate", "clerk");
  fields(data, ["id"]);
  const slot = lookup(state.slots, id(data.id), "slot");
  if (ctx.actor.role === "clerk" || ctx.actor.role === "gate") {
    scoped(ctx.actor, slot.origin);
  }
  const assigned = slotLoad(state.bookings, slot.id);
  return { slot, assigned, remaining: { kg: slot.capacityKg - assigned.kg, units: slot.capacityUnits - assigned.units } };
}

function deliveryArtifact(state: State, data: Data, ctx: Context): unknown {
  allow(ctx.actor, "relay");
  fields(data, ["id", "lease"]);
  const entry = lookup(state.mailbox, id(data.id), "delivery");
  scoped(ctx.actor, entry.audience);
  const lease = entry.lease;
  requireThat(lease && lease.id === data.lease && lease.operator === ctx.actor.name && lease.until > ctx.now && !entry.ack,
    "stale-lease", entry.id);
  if (entry.topic === "manifest") {
    return lookup(state.manifests.items, entry.item, "manifest artifact");
  }
  if (entry.topic === "receipt") {
    return lookup(state.receiving.batches, entry.item, "receipt artifact");
  }
  if (entry.topic === "journey") {
    const journey = lookup(state.journeys, parseJourneyNoticeItem(entry.item), "journey artifact");
    return { journey, notice: entry.item, artifact: entry.artifact };
  }
  return lookup(state.statements, entry.item, "statement artifact");
}

export function readModel(state: State, command: string, data: Data, ctx: Context): unknown {
  switch (command) {
    case "handover.board":
      return board(state, data, ctx);
    case "yard.status":
      return bayStatus(state.yard, data, ctx);
    case "bill.balance":
      return billOutstanding(state, data, ctx);
    case "manifest.preview":
      return reviewDeparture(state, data, ctx);
    case "bill.portfolio":
      return portfolio(state, data, ctx);
    case "slot.status":
      return slotStatus(state, data, ctx);
    case "booking.estimate":
      return estimate(state.bookings, state.slots, state.prices, data, ctx);
    case "journey.estimate":
      return estimateJourney(state.bookings, state.slots, state.prices, data, ctx);
    case "transfer.estimate":
    case "itinerary.estimate": {
      const normalized = normalizeJourneyInput(data);
      return estimateJourney(state.bookings, state.slots, state.prices,
        { kind: normalized.kind, first: normalized.first, second: normalized.second,
          transfer: normalized.transfer }, ctx);
    }
    case "journey.trace":
      return journeyTrace(state, data, ctx);
    case "transfer.trace":
    case "itinerary.trace":
      return journeyTrace(state, normalizeJourneyInput(data), ctx);
    case "booking.trace":
      return checkReference(state, data, ctx);
    case "manifest.status":
      return terminalManifests(state, data, ctx);
    case "bill.get":
      fields(data, ["id"]);
      return viewBill(state.ledger, id(data.id), ctx);
    case "statement.preview":
      return statementRows(state.ledger, state.manifests, state.bookings, state.journeys, data, ctx);
    case "statement.get":
      return readStatement(state.statements, data, ctx);
    case "delivery.pending":
      fields(data, []);
      return pending(state.mailbox, ctx);
    case "delivery.artifact":
      return deliveryArtifact(state, data, ctx);
    default:
      requireThat(false, "query-not-found", command, 404);
  }
}
