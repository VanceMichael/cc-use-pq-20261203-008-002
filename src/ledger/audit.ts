import { digest } from "../rules.js";
import { slotLoad } from "../booking/reservations.js";
import { yardIssues } from "../terminal/yard.js";
import { parseJourneyNoticeItem } from "../journey/through.js";
import type { State } from "./state.js";

export interface Issue {
  type: string;
  record: string;
}

type Sealed = { hash: string };
type Report = (type: string, record: string, healthy: unknown) => void;

function checkSeal(value: Sealed): boolean {
  const { hash, ...body } = value;
  return digest(body) === hash;
}

function verifyManifests(state: State, record: Report) {
  const measurements = new Map(Object.values(state.gates.notes).map(note => [note.hash, note]));
  const decisions = new Map(Object.values(state.decisions.records).map(item => [item.hash, item]));
  for (const manifest of Object.values(state.manifests.items)) {
    const slot = state.slots[manifest.slot];
    record("manifest fingerprint", manifest.id, checkSeal(manifest) && Boolean(slot));
    record("manifest slot", manifest.id, slot?.state === "closed"
      && state.manifests.bySlot[slot.id] === manifest.id && slot.origin === manifest.origin
      && slot.destination === manifest.destination);
    const combined = manifest.rows.reduce((load, row) => ({
      kg: load.kg + row.load.kg, units: load.units + row.load.units,
    }), { kg: 0, units: 0 });
    record("manifest quantity", manifest.id, digest(manifest.total) === digest(combined));
    for (const row of manifest.rows) {
      const placement = Object.values(state.yard.placements).find(item => item.booking === row.booking
        && item.measurement === row.measurement && item.removed?.reason === "departed");
      record("loading placement", row.booking, placement?.removed?.at === manifest.issuedAt);
      const note = measurements.get(row.measurement);
      const decision = decisions.get(row.clearance);
      record("manifest row", row.booking, note?.booking === row.booking
        && note.slot === manifest.slot && note.seal === row.seal && digest(note.load) === digest(row.load)
        && decision?.measurement === row.measurement && decision.result === "approve"
        && state.bookings[row.booking]?.quote.book === row.priceBook);
    }
    for (const omitted of manifest.omissions) {
      const booking = state.bookings[omitted.booking];
      record("omission", omitted.booking, booking?.state === omitted.outcome
        && (omitted.outcome !== "denied" || state.refusals[omitted.booking]?.hash === omitted.evidence));
    }
  }
}

function verifyReceipts(state: State, record: Report) {
  for (const batch of Object.values(state.receiving.batches)) {
    const manifest = state.manifests.items[batch.manifest];
    record("receipt batch", batch.id, checkSeal(batch) && manifest?.destination === batch.terminal);
    batch.rows.forEach((row, index) => {
      const link = state.receiving.byBooking[row.booking];
      const declared = manifest?.rows.find(item => item.booking === row.booking);
      record("receipt row", row.booking, checkSeal(row) && link?.batch === batch.id && link.index === index
        && row.manifest === batch.manifest && declared);
      if (declared) {
        const matched = digest(declared.load) === digest(row.measured) && declared.seal === row.seal;
        record("receipt classification", row.booking, matched === (row.status === "matched"));
      }
    });
  }
  for (const item of Object.values(state.receiving.resolutions)) {
    const link = state.receiving.byBooking[item.booking];
    const row = link && state.receiving.batches[link.batch]?.rows[link.index];
    record("receipt ruling", item.booking, checkSeal(item) && row?.hash === item.receipt
      && row.status === "disputed" && row.recordedBy !== item.recordedBy);
  }
}

function verifyFinancials(state: State, record: Report) {
  for (const bill of Object.values(state.ledger.bills)) {
    const credits = Object.values(state.ledger.credits).filter(credit => credit.bill === bill.id);
    const booking = state.bookings[bill.booking];
    const sumOk = bill.lines.reduce((value, line) => value + line.cents, 0) === bill.total;
    const sealAndLink = checkSeal(bill) && state.ledger.byBooking[bill.booking] === bill.id;
    if (bill.journey) {
      // 行程最终账单的各段清单/回执依据由 verifyJourneys 逐段核验；
      // 部分授权办结时 bill.manifest 取已履约段（可能是第一段），不要求挂在终段运单上。
      record("bill", bill.id, sealAndLink && sumOk && Boolean(state.journeys[bill.journey]));
    } else {
      const manifestHash = booking && state.manifests.items[state.manifests.bySlot[booking.slot] ?? ""]?.hash;
      record("bill", bill.id, sealAndLink
        && manifestHash === bill.manifest && bill.tariff === booking?.quote.book && sumOk);
    }
    record("credit limit", bill.id, credits.reduce((value, item) => value + item.cents, 0) <= bill.total);
    for (const credit of credits) {
      record("credit", credit.id, credit.billHash === bill.hash && checkSeal(credit)
        && credit.issuedBy !== bill.issuedBy);
    }
  }
  for (const statement of Object.values(state.statements)) {
    record("statement", statement.id, checkSeal(statement)
      && statement.items.reduce((value, item) => value + item.due, 0) === statement.due);
    for (const item of statement.items) {
      const bill = state.ledger.bills[item.bill];
      record("statement bill", item.bill, bill?.hash === item.billHash && bill.carrier === statement.carrier
        && item.original === bill.total && item.booking === bill.booking
        && item.due === item.original - item.credits.reduce((value, credit) => value + credit.cents, 0));
      for (const credit of item.credits) {
        const issued = state.ledger.credits[credit.id];
        record("statement credit", credit.id, issued?.hash === credit.hash && issued.bill === item.bill
          && issued.cents === credit.cents);
      }
    }
  }
}

export function inspectState(state: State): Issue[] {
  const issues: Issue[] = [];
  const record: Report = (type, key, healthy) => {
    if (!healthy) {
      issues.push({ type, record: key });
    }
  };
  for (const slot of Object.values(state.slots)) {
    const used = slotLoad(state.bookings, slot.id);
    record("active capacity", slot.id, used.kg <= slot.capacityKg && used.units <= slot.capacityUnits);
  }
  for (const note of Object.values(state.gates.notes)) {
    const prior = note.predecessor ? state.gates.notes[note.predecessor] : undefined;
    record("gate note", note.id, checkSeal(note) && state.bookings[note.booking]
      && (!note.predecessor || (prior?.booking === note.booking && prior.at <= note.at)));
  }
  for (const item of Object.values(state.decisions.records)) {
    const note = Object.values(state.gates.notes).find(candidate => candidate.hash === item.measurement);
    record("inspection", item.id, checkSeal(item) && note?.booking === item.booking && note.slot === item.slot);
  }
  for (const item of Object.values(state.refusals)) {
    record("gate refusal", item.booking, checkSeal(item) && state.bookings[item.booking]?.state === "denied");
  }
  for (const key of yardIssues(state.yard, state.bookings, state.gates)) {
    record("yard occupancy", key, false);
  }
  verifyManifests(state, record);
  verifyReceipts(state, record);
  verifyFinancials(state, record);
  for (const entry of Object.values(state.mailbox)) {
    let source: { hash?: string } | undefined;
    if (entry.topic === "manifest") {
      source = state.manifests.items[entry.item];
    } else if (entry.topic === "receipt") {
      source = state.receiving.batches[entry.item];
    } else if (entry.topic === "journey") {
      const journey = state.journeys[parseJourneyNoticeItem(entry.item)];
      source = journey && [journey.hash, ...journey.holds.map(hold => hold.hash),
        ...journey.changes.map(change => change.hash), journey.completion?.hash]
        .includes(entry.artifact) ? { hash: entry.artifact } : undefined;
    } else {
      source = state.statements[entry.item];
    }
    record("delivery artifact", entry.id, source?.hash === entry.artifact
      && (!entry.ack || (entry.ack.lease === entry.lease?.id && entry.ack.acknowledgedAt < entry.lease.until)));
  }
  verifyJourneys(state, record);
  return issues;
}

function verifyJourneys(state: State, record: Report) {
  for (const journey of Object.values(state.journeys)) {
    record("journey seal", journey.id, checkSeal(journey));
    const firstRef = journey.legs[0]!;
    const secondRef = journey.legs[1]!;
    const firstBooking = state.bookings[firstRef.booking];
    const secondBooking = state.bookings[secondRef.booking];
    record("journey links", journey.id, Boolean(firstBooking && secondBooking)
      && firstBooking.journey?.id === journey.id && firstBooking.journey.leg === 1
      && secondBooking.journey?.id === journey.id && secondBooking.journey.leg === 2
      && firstRef.slot === firstBooking.slot && secondRef.slot === secondBooking.slot
      && firstRef.destination === secondRef.origin
      && state.slots[firstRef.slot]?.destination === firstRef.destination
      && state.slots[secondRef.slot]?.origin === secondRef.origin);
    record("journey window", journey.id, Number.isSafeInteger(journey.transfer.from)
      && Number.isSafeInteger(journey.transfer.to) && journey.transfer.from < journey.transfer.to);
    for (const change of journey.changes) {
      record("journey change", change.hash, checkSeal(change)
        && change.leg === 2 && state.slots[change.toSlot]?.origin === secondRef.origin
        && state.slots[change.toSlot]?.destination === secondRef.destination);
    }
    for (const hold of journey.holds) {
      record("journey hold", hold.hash, checkSeal(hold)
        && hold.custodian.trim().length > 0 && hold.conditions.trim().length > 0);
      if (hold.bay) {
        const bay = state.yard.bays[hold.bay];
        record("journey hold bay", hold.hash, Boolean(bay)
          && bay.terminal === firstRef.destination
          && (journey.kind !== "chilled" || bay.chilled));
      }
    }
    if (journey.completion) {
      record("journey completion", journey.completion.hash, checkSeal(journey.completion)
        && journey.state === "completed");
    }
    const billKey = state.ledger.byJourney[journey.id];
    if (billKey) {
      const bill = state.ledger.bills[billKey];
      record("journey bill link", journey.id, Boolean(bill) && bill?.journey === journey.id
        && state.ledger.byBooking[secondRef.booking] === billKey
        && bill!.booking === secondRef.booking);
      for (const segment of bill?.segments ?? []) {
        const legRef = journey.legs[segment.segment - 1]!;
        const manifest = Object.values(state.manifests.items)
          .find(item => item.hash === segment.manifest);
        const legBooking = state.bookings[segment.booking];
        const segmentLineSum = segment.lines.reduce((value, line) => value + line.cents, 0);
        const taggedSum = segment.lines
          .filter(line => line.segment === segment.segment)
          .reduce((value, line) => value + line.cents, 0);
        record("journey bill segment", segment.booking + "#" + segment.segment,
          legRef.booking === segment.booking && Boolean(manifest)
          && manifest!.hash === segment.manifest && Boolean(legBooking)
          && segmentLineSum === taggedSum && segment.kg > 0 && segment.units > 0);
      }
    }
  }
}
