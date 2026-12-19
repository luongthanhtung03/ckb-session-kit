/**
 * /subscribe after following another subscription (review, 19 Dec): nothing
 * read about the previous one is cancelled under, shown or charged on, and a
 * cancel that found nothing keeps the account id this browser kept.
 */
import { TESTNET_LEGACY_DEPLOYMENTS } from "ckb-session-kit";
import { describe, expect, it } from "vitest";
import { deployment } from "../deployments";
import { afterCancel, nothingShown, renewalDue, shownFor, withRead, type Shown, type Status } from "./shown";

const legacy = TESTNET_LEGACY_DEPLOYMENTS[0];
const DEADLINE = ((1n << 62n) | 1798761600n).toString();
/** A status whose renewal is due: the period is over and the cell is a period old. */
const due: Status = { tip: "1000", active: false, balance: "100", chargesLeft: "3", nextChargeIn: "0" };

/** The page following the no-deadline subscription opened before 8 Dec, under the legacy deployment. */
const legacyShown: Shown = withRead(nothingShown(), "none", {
  onchain: 100n,
  hasCells: true,
  cellsUnder: legacy,
  status: due,
  notes: [{ title: "t", body: "b" }],
  refused: "x",
});

describe("shownFor", () => {
  it("gives the reads about the subscription followed", () => {
    expect(shownFor(legacyShown, "none")).toBe(legacyShown);
  });

  it("gives nothing about the previous subscription after a switch, before the refresh answers", () => {
    const now = shownFor(legacyShown, DEADLINE);
    // A cancel now looks the deployment up for this subscription, not the legacy one.
    expect(now.cellsUnder).toBeUndefined();
    expect(now.hasCells).toBe(false); // the cancel button waits for this subscription's cells
    expect(now.onchain).toBeUndefined();
    expect(now.status).toBeUndefined();
    expect(now.notes).toBeUndefined();
    expect(now.refused).toBeUndefined();
    expect(shownFor(legacyShown, undefined).cellsUnder).toBeUndefined();
  });

  it("drops a read about another subscription when a new one lands", () => {
    const next = withRead(legacyShown, DEADLINE, { hasCells: true, cellsUnder: deployment });
    expect(next).toEqual({ about: DEADLINE, hasCells: true, cellsUnder: deployment });
    // And a late read about the previous one never shows as the new one's.
    expect(shownFor(withRead(next, "none", { cellsUnder: legacy }), DEADLINE).cellsUnder).toBeUndefined();
  });
});

describe("renewalDue after a switch", () => {
  it("charges on the followed subscription's own status only", () => {
    expect(renewalDue(shownFor(legacyShown, "none").status)).toBe(true);
    // The previous subscription's due status must not charge the newly picked one.
    expect(renewalDue(shownFor(legacyShown, DEADLINE).status)).toBe(false);
  });

  it("is not due while paid up, returned, run dry, or not yet a period old", () => {
    expect(renewalDue(undefined)).toBe(false);
    expect(renewalDue({ ...due, active: true })).toBe(false);
    expect(renewalDue({ ...due, returned: true })).toBe(false);
    expect(renewalDue({ ...due, chargesLeft: "0" })).toBe(false);
    expect(renewalDue({ ...due, nextChargeIn: "5" })).toBe(false);
  });
});

describe("afterCancel", () => {
  it("keeps the kept account id when the cancel found nothing (not indexed yet, or looked up wrong)", () => {
    expect(afterCancel({ nothingFound: true }, true)).toEqual({ forgetKept: false, dropListed: false });
  });

  it("forgets the kept entry after a sweep only when it was about this subscription", () => {
    expect(afterCancel({}, true)).toEqual({ forgetKept: true, dropListed: true });
    expect(afterCancel({}, false)).toEqual({ forgetKept: false, dropListed: true });
  });
});
