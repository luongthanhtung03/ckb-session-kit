/**
 * What /subscribe last read about one subscription, kept together with the
 * subscription it is about. No "use client": the tests import it.
 *
 * The page can follow another subscription at any time (a pick, or the chain's
 * list changing), and the next refresh takes a few RPC round trips. Before the
 * review of 19 Dec the reads were separate states that kept the previous
 * subscription's values in that window: a cancel swept under the previous one's
 * deployment, found nothing and dropped the kept account id, and its status
 * could start a charge of the new one. Keyed by the subscription, the page reads
 * nothing about another one, whatever the timing of effects and refreshes.
 */
import type { SessionLockDeployment } from "ckb-session-kit";

export type Status = {
  paidThroughBlock?: string;
  tip: string;
  active: boolean;
  balance: string;
  tokenBalance?: string;
  chargesLeft: string;
  nextChargeIn?: string;
  /** A deadline return sent what was left back to the subscriber: access ended. */
  returned?: boolean;
};
export type Note = { title: string; body: string };

export interface Shown {
  /** The subscription these reads are about (a `deadlineKey`), undefined when none is followed. */
  about: string | undefined;
  /** What is still under the subscription's lock (shannons, or token units), whatever this browser remembers. */
  onchain?: bigint;
  /** Whether any cell is left under the lock: a token subscription that ran dry still holds its CKB. */
  hasCells: boolean;
  /**
   * The deployment the last refresh found the cells under: the current one, or
   * a legacy one for a subscription opened before the 8 Dec redeploy. A cancel
   * sweeps under it.
   */
  cellsUnder?: SessionLockDeployment;
  /** The creator's server's answer, for a subscription this browser kept. */
  status?: Status;
  notes?: Note[];
  refused?: string;
}

/** Nothing read yet about `about`. */
export const nothingShown = (about?: string): Shown => ({ about, hasCells: false });

/** The reads about `about`: what was read if it is about that subscription, else nothing. */
export const shownFor = (shown: Shown, about: string | undefined): Shown => (shown.about === about ? shown : nothingShown(about));

/** `shown` with `patch` read about `about`: reads about another subscription are dropped first. */
export const withRead = (shown: Shown, about: string | undefined, patch: Partial<Omit<Shown, "about">>): Shown => ({
  ...shownFor(shown, about),
  ...patch,
});

/** A renewal is due: the period is over, the cell is a period old, and there is something left to charge. */
export const renewalDue = (status: Status | undefined): boolean =>
  !!status && !status.active && !status.returned && status.nextChargeIn === "0" && status.chargesLeft !== "0";

/**
 * What a cancel leaves behind. A cancel that found nothing under the lock
 * changes nothing: the subscription may not be indexed yet (a fresh opening),
 * or the lookup was wrong, and the kept account id is the only copy of what
 * proves the subscription is ours (review, 19 Dec). A cancel that swept forgets
 * the kept entry when it was about this subscription, and drops it from the list.
 */
export const afterCancel = (r: { nothingFound?: true }, keptIsThisOne: boolean): { forgetKept: boolean; dropListed: boolean } => ({
  forgetKept: keptIsThisOne && !r.nothingFound,
  dropListed: !r.nothingFound,
});
