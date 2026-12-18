"use client";

import { ccc, useCcc, useSigner } from "@ckb-ccc/connector-react";
import { cancelSubscription, DEADLINE_MIN_INTERVAL, openSubscription, type SessionLockDeployment, type Subscription } from "ckb-session-kit";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEADLINE_CELL_EXTRA, parseDeadline, returnByMs, showDeadline, subscribeWith, subscriptionReturnByProblem, type ReturnBy } from "../deadline";
import { deployment, subscriptionCells } from "../deployments";
import { ckb, DeadlineRow, describeFailure, explorerAddr, explorerTx, Footer, Log, Nav, ReturnByPicker, short, type LogEntry } from "../shared";
import { Prompt, Terminal } from "../Terminal";
import { demoToken, mintDemoToken } from "../tokens/token";
import { BUDGET, CHARGER, PAY_TO, PERIOD_BLOCKS, PRICE, TOKEN_PRICE, TOKEN_UNITS } from "./config";
import { chooseSubscription, deadlineKey, discoverSubscriptions, type FoundSubscription } from "./discover";
import { termsFor, type Asset } from "./terms";

/**
 * What this browser keeps per wallet: the opening's hash and the account id it
 * committed to, and the deadline (raw since, decimal) when the opening chose a
 * return-by time: it is part of the lock, so the subscription is found by it.
 * No key: the subscription is plain data, and the account id is what proves to
 * the server that this subscription is ours.
 */
type Kept = { openTx: string; account: string; deadline?: string };
/** One record per wallet and asset (the CKB key is the one used before tokens existed). */
const keyFor = (lockHash: string, asset: Asset) => `ckb-session-kit:subscribe:${lockHash}${asset === "token" ? ":token" : ""}`;

function loadKept(lockHash: string, asset: Asset): Kept | undefined {
  try {
    const v = JSON.parse(localStorage.getItem(keyFor(lockHash, asset)) ?? "null");
    return v && typeof v.openTx === "string" && typeof v.account === "string" && (v.deadline === undefined || parseDeadline(v.deadline))
      ? v
      : undefined;
  } catch {
    return undefined;
  }
}

function saveKept(lockHash: string, asset: Asset, kept: Kept | undefined): void {
  try {
    if (kept) localStorage.setItem(keyFor(lockHash, asset), JSON.stringify(kept));
    else localStorage.removeItem(keyFor(lockHash, asset));
  } catch {
    // storage blocked: the subscription still exists on-chain; cancel works without it
  }
}

type Status = {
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
type Note = { title: string; body: string };

export default function Subscribe() {
  const { open, disconnect, client } = useCcc();
  const signer = useSigner();
  const [asset, setAsset] = useState<Asset>("ckb");
  const [address, setAddress] = useState<string>();
  const [lockHash, setLockHash] = useState<ccc.Hex>();
  /** The fixed terms for this wallet and asset, without a deadline. */
  const [terms, setTerms] = useState<Subscription>();
  /** What this browser kept of its last opening for this wallet and asset (localStorage): a fast path, and the account id. */
  const [stored, setKept] = useState<Kept>();
  /**
   * This wallet's open subscriptions (these terms, any deadline) found on-chain,
   * the source of truth: they show in any browser, storage or not. Undefined
   * until the first lookup answers.
   */
  const [found, setFound] = useState<FoundSubscription[]>();
  /** The subscription the user picked among several (a `deadlineKey`). */
  const [picked, setPicked] = useState<string>();
  /** The one followed (a `deadlineKey`), undefined when there is none. */
  const chosen = chooseSubscription(found, stored, picked);
  /** What this browser kept, when it is about the subscription followed: only then does its account id apply. */
  const kept = stored && chosen === deadlineKey(stored.deadline) ? stored : undefined;
  /** The subscription this page follows: the terms, plus the deadline in its lock. */
  const sub = useMemo(
    () => (terms && chosen !== undefined && chosen !== "none" ? { ...terms, deadline: BigInt(chosen) } : terms),
    [terms, chosen],
  );
  const [returnBy, setReturnBy] = useState<ReturnBy>("off");
  const [now, setNow] = useState(new Date());
  /** What is still under this wallet's subscription lock (shannons, or token units), whatever this browser remembers. */
  const [onchain, setOnchain] = useState<bigint>();
  /** Whether any cell is left under the lock: a token subscription that ran dry still holds its CKB. */
  const [hasCells, setHasCells] = useState(false);
  /**
   * The deployment the last refresh found this subscription's cells under: the
   * current one, or a legacy one for a subscription opened before the 8 Dec
   * redeploy. A cancel sweeps under it.
   */
  const [cellsUnder, setCellsUnder] = useState<SessionLockDeployment>();
  const [status, setStatus] = useState<Status>();
  const [notes, setNotes] = useState<Note[]>();
  const [refused, setRefused] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<LogEntry[]>([]);
  const charging = useRef(false);
  /**
   * Bumped whenever the wallet, the asset or what this browser keeps changes: a
   * refresh started before then is dropped when it answers, so a slow answer
   * about the last wallet never lands on screen after a switch or a disconnect
   * (audit, 31 Oct).
   */
  const view = useRef(0);

  const push = (e: Omit<LogEntry, "at">) => setLog((l) => [{ at: new Date(), ...e }, ...l]);
  const price = asset === "token" ? TOKEN_PRICE : PRICE;
  /** An amount in this subscription's asset. */
  const amt = (v: bigint) => (asset === "token" ? `${v} token${v === 1n ? "" : "s"}` : ckb(v));

  useEffect(() => {
    // Another wallet or asset, or none: nothing of the last one's stays on screen.
    setStatus(undefined);
    setNotes(undefined);
    setRefused(undefined);
    setOnchain(undefined);
    setHasCells(false);
    setCellsUnder(undefined);
    setFound(undefined);
    setPicked(undefined);
    if (!signer) {
      setAddress(undefined);
      setLockHash(undefined);
      setTerms(undefined);
      setKept(undefined);
      return;
    }
    // A switch of asset or wallet while this resolves must not let the old one win (review, 27 Oct).
    let stale = false;
    signer.getRecommendedAddressObj().then(async (a) => {
      const hash = a.script.hash();
      const terms = await termsFor(client, hash, asset);
      if (stale) return;
      setAddress(a.toString());
      setLockHash(hash);
      setTerms(terms);
      setKept(loadKept(hash, asset));
    });
    return () => {
      stale = true;
    };
  }, [signer, client, asset]);

  // Declared before the polling effect below, so a change is counted before the next refresh starts.
  useEffect(() => {
    view.current++;
  }, [signer, client, sub, kept, asset]);

  // The chain's list of this wallet's subscriptions, polled with the status.
  useEffect(() => {
    if (!terms) return;
    let stale = false;
    const look = () =>
      discoverSubscriptions(client, terms).then(
        (f) => !stale && setFound(f),
        // Unreachable: keep the last answer; with none yet, what this browser kept is all there is.
        () => !stale && setFound((f) => f ?? []),
      );
    look();
    const t = setInterval(look, 15_000);
    return () => {
      stale = true;
      clearInterval(t);
    };
  }, [client, terms]);

  const refresh = useCallback(async () => {
    if (!sub) return;
    const at = view.current;
    const stale = () => at !== view.current;
    // Under every deployment, current first: one opened before a redeploy stays under the old lock.
    const found = await subscriptionCells(client, sub).catch(() => undefined);
    if (stale()) return;
    if (found) {
      const cells = found.found;
      setOnchain(asset === "token" ? cells.tokenBalance : cells.balance);
      setHasCells(cells.cells.length > 0);
      setCellsUnder(found.deployment);
    }
    if (!kept) {
      setStatus(undefined);
      setNotes(undefined);
      return;
    }
    const res = await fetch("/api/subscription", {
      method: "POST",
      body: JSON.stringify({ subscriber: sub.subscriberLockHash, openTx: kept.openTx, account: kept.account, asset, deadline: kept.deadline }),
    }).catch(() => undefined);
    if (!res || stale()) return;
    const data = (await res.json().catch(() => ({}))) as { status?: Status; notes?: Note[]; error?: string };
    if (stale()) return;
    if (res.ok && data.status) {
      setStatus(data.status);
      setNotes(data.notes);
      setRefused(undefined);
    } else if (res.status === 402 || res.status === 409) {
      setStatus(undefined);
      setNotes(undefined);
      setRefused(data.error);
    }
  }, [client, sub, kept, asset]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 15_000);
    return () => clearInterval(t);
  }, [refresh]);

  // The deadline row says when it has passed.
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);

  // A renewal is due: the period is over and the cell is a period old. A real
  // creator charges on a schedule; here the page asks the creator's server to.
  useEffect(() => {
    if (!sub || !status || busy || status.active || status.returned || status.nextChargeIn !== "0" || status.chargesLeft === "0") return;
    if (charging.current) return;
    charging.current = true;
    (async () => {
      push({ level: "info", text: "period over: asking the creator's server to charge the next one…" });
      try {
        const res = await fetch("/api/subscription/charge", {
          method: "POST",
          body: JSON.stringify({ subscriber: sub.subscriberLockHash, asset, deadline: sub.deadline?.toString() }),
        });
        const data = (await res.json()) as { txHash?: string; error?: string };
        if (data.txHash) push({ level: "ok", text: `the creator charged ${amt(price)} · no wallet involved`, hash: data.txHash });
        else push({ level: res.status === 409 ? "info" : "err", text: `no charge: ${data.error}` });
      } catch (e) {
        push(describeFailure(e));
      } finally {
        // One request per renewal; the next poll shows the new period.
        setTimeout(() => (charging.current = false), 60_000);
      }
    })();
  }, [sub, status, busy]);

  async function subscribe() {
    if (!signer || !lockHash) return;
    setBusy(true);
    try {
      if (returnByProblem) throw new Error(returnByProblem);
      const account = ccc.hexFrom(crypto.getRandomValues(new Uint8Array(32)));
      // A return-by time goes into the lock: openSubscription checks it as openSession does.
      const { deadline } = subscribeWith(returnBy, Date.now());
      push({ level: "info", text: "waiting for your wallet to sign the opening…" });
      const { txHash } = await openSubscription(signer, deployment, {
        charger: CHARGER,
        payTo: PAY_TO,
        price,
        periodBlocks: PERIOD_BLOCKS,
        ...(asset === "token"
          ? { token: { type: await demoToken(client), amount: TOKEN_UNITS } }
          : { budget: deadline ? BUDGET + DEADLINE_CELL_EXTRA : BUDGET }),
        ...(deadline && { deadline }),
        account,
        // Kept before it is sent: the account id is what proves the subscription is ours,
        // and the deadline is part of its lock.
        beforeSend: async (s) => {
          const k: Kept = { openTx: s.openTx!, account, ...(s.deadline !== undefined && { deadline: s.deadline.toString() }) };
          saveKept(lockHash, asset, k);
          setKept(k);
          setPicked(undefined);
        },
      });
      push({ level: "ok", text: `subscribed · first period paid (${amt(price)})`, hash: txHash });
      refresh();
    } catch (e) {
      push(describeFailure(e));
    } finally {
      setBusy(false);
    }
  }

  /** Nothing of this wallet's stays on screen once it is disconnected. */
  function disconnectWallet() {
    view.current++;
    setStatus(undefined);
    setNotes(undefined);
    setRefused(undefined);
    setOnchain(undefined);
    setHasCells(false);
    setCellsUnder(undefined);
    disconnect();
  }

  /**
   * An opening that never landed (sent and lost, or refused), or a subscription
   * a deadline return ended: forget it and offer subscribing again.
   */
  function forget(returned = false) {
    if (!lockHash) return;
    saveKept(lockHash, asset, undefined);
    setKept(undefined);
    setRefused(undefined);
    setStatus(undefined);
    setNotes(undefined);
    push({
      level: "info",
      text: returned ? "the subscription ended at its deadline; you can subscribe again" : "forgot the opening that never landed; nothing was paid",
    });
  }

  async function cancel() {
    if (!signer || !sub || !lockHash) return;
    setBusy(true);
    try {
      push({ level: "info", text: "waiting for your wallet to sweep the subscription back…" });
      // Under the deployment holding the cells (looked up now if no refresh has answered yet).
      const under = cellsUnder ?? (await subscriptionCells(client, sub)).deployment;
      const r = await cancelSubscription(signer, under, sub);
      if (r.nothingFound) push({ level: "info", text: "nothing left under the subscription" });
      else {
        const back = asset === "token" ? `${amt(r.refundedTokens ?? 0n)} and ${ckb(r.refunded)}` : ckb(r.refunded);
        push({ level: "ok", text: `cancelled · ${back} back to your wallet`, hash: r.txHash });
      }
      // What this browser kept goes only if it was about this subscription; the chain's list drops it at once.
      if (kept) {
        saveKept(lockHash, asset, undefined);
        setKept(undefined);
      }
      setFound((f) => f?.filter((x) => deadlineKey(x.deadline) !== chosen));
      setPicked(undefined);
      setStatus(undefined);
      setNotes(undefined);
      setOnchain(undefined);
      setHasCells(false);
      setCellsUnder(undefined);
    } catch (e) {
      push(describeFailure(e));
    } finally {
      setBusy(false);
    }
  }

  async function mint() {
    if (!signer) return;
    setBusy(true);
    try {
      push({ level: "info", text: "waiting for your wallet to sign the mint…" });
      const hash = await mintDemoToken(signer, TOKEN_UNITS + TOKEN_PRICE);
      push({ level: "ok", text: `minted ${TOKEN_UNITS + TOKEN_PRICE} demo tokens; subscribe once it confirms`, hash });
    } catch (e) {
      push(describeFailure(e));
    } finally {
      setBusy(false);
    }
  }

  const left = status?.paidThroughBlock ? BigInt(status.paidThroughBlock) - BigInt(status.tip) : undefined;
  const open_ = hasCells;
  /** The subscription followed is one the chain lists (its cells may not be read yet). */
  const onChain = found?.some((f) => deadlineKey(f.deadline) === chosen) ?? false;
  /** Something to show: what this browser kept, or what the chain holds. */
  const following = !!kept || open_ || onChain;
  const withDeadline = returnByMs(returnBy) !== undefined;
  const returnByProblem = subscriptionReturnByProblem(returnBy, PERIOD_BLOCKS);

  return (
    <main className="wrap">
      <Nav here="subscribe" />
      <Terminal client={client} title="ckb-session-kit — subscribe">
        <h1>
          <span className="dim">[</span> subscribe <span className="dim">]</span>{" "}
          <span className="dim">:: {amt(price)} per {PERIOD_BLOCKS.toString()} blocks :: testnet</span>
        </h1>
        <p className="lede">
          Your wallet signs <strong>once</strong>. The creator then charges {amt(price)} every{" "}
          {PERIOD_BLOCKS.toString()} blocks (about 10 minutes) from a cell <strong>you</strong> own, while you are
          offline. The network lets the creator take at most the price, at most once per period, and only to
          the creator. You cancel alone, at any time.
        </p>
        <p className="note">
          # the same session lock as every other page, with the roles moved: the creator&apos;s{" "}
          <a href={explorerAddr(CHARGER)}>charger key</a> holds the session key, the price is the per-payment
          limit, the period is the rate limit. Charges top up the creator&apos;s{" "}
          <a href={explorerAddr(PAY_TO)}>anyone-can-pay cell</a>.
        </p>

        <section className="block">
          <h2>subscriber</h2>
          <Prompt path="~">wallet {signer ? "status" : "connect"}</Prompt>
          {signer ? (
            <dl>
              <dt>wallet</dt>
              <dd>
                {address ? <a href={explorerAddr(address)}>{short(address, 12)}</a> : "…"}{" "}
                <button className="link" onClick={disconnectWallet}>
                  disconnect
                </button>
              </dd>
            </dl>
          ) : (
            <>
              <p className="hint"># JoyID (passkey, nothing to install), MetaMask, UniSat, OKX… on testnet.</p>
              <button onClick={open}>connect wallet ⏎</button>
            </>
          )}
          <dl style={{ marginTop: 8 }}>
            <dt>pay in</dt>
            <dd>
              {(["ckb", "token"] as const).map((a, i) => (
                <span key={a}>
                  {i > 0 && " · "}
                  {asset === a ? (
                    <span className="ok">{a === "ckb" ? "CKB" : "demo token"}</span>
                  ) : (
                    <button className="link" disabled={busy} onClick={() => setAsset(a)}>
                      {a === "ckb" ? "CKB" : "demo token"}
                    </button>
                  )}
                </span>
              ))}
              {asset === "token" && <span className="dim"> · no CKB ever leaves the cell; the price is in tokens</span>}
            </dd>
          </dl>
        </section>

        {signer && found !== undefined && !following && (
          <section className="block">
            <h2>subscribe</h2>
            {asset === "ckb" ? (
              <>
                <Prompt path="~">
                  subscribe --price {ckb(PRICE).replace(" ", "")} --every {PERIOD_BLOCKS.toString()}blocks --budget{" "}
                  {ckb(withDeadline ? BUDGET + DEADLINE_CELL_EXTRA : BUDGET).replace(" ", "")}
                  {withDeadline && ` --return-by ${returnBy}`}
                </Prompt>
                <p className="hint">
                  # pays the first period now and puts {ckb(BUDGET)} in the subscription cell: 153 CKB is the
                  cell&apos;s own storage, the rest pays five more periods. What is left comes back when you cancel.
                  Needs ~170 testnet CKB, and keep one more cell in the wallet to cancel with:{" "}
                  <a href="https://faucet.nervos.org/">faucet</a>.
                </p>
              </>
            ) : (
              <>
                <Prompt path="~">
                  subscribe --price {TOKEN_PRICE.toString()}tokens --every {PERIOD_BLOCKS.toString()}blocks --tokens{" "}
                  {TOKEN_UNITS.toString()}
                  {withDeadline && ` --return-by ${returnBy}`}
                </Prompt>
                <p className="hint">
                  # pays the first {TOKEN_PRICE.toString()} tokens now and puts {TOKEN_UNITS.toString()} tokens in a cell
                  that also holds its own 282 CKB of storage, all returned when you cancel. Needs{" "}
                  {(TOKEN_UNITS + TOKEN_PRICE).toString()} demo tokens (free, mint them below) and ~300 testnet CKB.
                </p>
                <div className="row">
                  <button className="link" disabled={busy} onClick={mint}>
                    mint {(TOKEN_UNITS + TOKEN_PRICE).toString()} demo tokens first
                  </button>
                </div>
              </>
            )}
            <ReturnByPicker
              value={returnBy}
              onChange={setReturnBy}
              disabled={busy}
              subject="subscription"
              allowed={(v) => subscriptionReturnByProblem(v, PERIOD_BLOCKS) === undefined}
            />
            {withDeadline && (
              <p className="hint">
                # --return-by: a deadline written into the subscription&apos;s lock. The cell holds{" "}
                {ckb(DEADLINE_CELL_EXTRA)} more ({asset === "ckb" ? "161" : "290"} CKB of storage), all returned. The creator
                charges as usual until then; after it, anyone can send what is left back to your wallet with no
                signature from you, and access ends. Allowed because the period ({PERIOD_BLOCKS.toString()} blocks) is at
                least {DEADLINE_MIN_INTERVAL.toString()}.
              </p>
            )}
            <button disabled={busy} onClick={subscribe} style={{ marginTop: 8 }}>
              {busy ? "waiting for wallet…" : "subscribe (1 signature) ⏎"}
            </button>
          </section>
        )}

        {signer && following && (
          <section className="block">
            <h2>subscription</h2>
            <Prompt path="~/subscription">subscription status</Prompt>
            <dl>
              <dt>state</dt>
              <dd>
                {status?.returned ? (
                  <span className="bad">
                    ○ ended at its deadline: what was left went back to your wallet{" "}
                    {!open_ && (
                      <button className="link" onClick={() => forget(true)}>
                        subscribe again
                      </button>
                    )}
                  </span>
                ) : status?.active ? (
                  <span className="ok">● paid up · {left?.toString()} blocks left in this period</span>
                ) : status ? (
                  <span className="bad">
                    ○ period over
                    {status.chargesLeft === "0"
                      ? " · the subscription has run dry: cancel to take the rest back"
                      : ` · renewal due${status.nextChargeIn && status.nextChargeIn !== "0" ? ` in ${status.nextChargeIn} blocks` : ""}`}
                  </span>
                ) : !kept ? (
                  <span className="bad">
                    ○ found on-chain, opened from another browser (or this one&apos;s storage was cleared): its account
                    id is not here, so the creator will not serve the notes in this browser. You can still cancel.
                  </span>
                ) : refused ? (
                  <span className="bad">
                    ○ {refused}
                    {!open_ && onchain !== undefined && (
                      <>
                        {" "}
                        <button className="link" onClick={() => forget()}>
                          the opening never landed: forget it
                        </button>
                      </>
                    )}
                  </span>
                ) : (
                  <span className="cursor" />
                )}
              </dd>
              <dt>balance</dt>
              <dd>
                {onchain === undefined ? "…" : amt(onchain)}
                {status && <span className="dim"> · {status.chargesLeft} charges left</span>}
              </dd>
              {status?.paidThroughBlock && (
                <>
                  <dt>paid through</dt>
                  <dd>
                    block {status.paidThroughBlock} <span className="dim">· tip {status.tip}</span>
                  </dd>
                </>
              )}
              <DeadlineRow deadline={sub?.deadline} now={now} />
              {!!found?.length && (
                <>
                  <dt>on-chain</dt>
                  <dd>
                    {found.length === 1 ? (
                      <span className="ok">1 open subscription for this wallet, read from the chain</span>
                    ) : (
                      <>
                        <span className="ok">{found.length} open subscriptions for this wallet:</span>{" "}
                        {found.map((f, i) => {
                          const key = deadlineKey(f.deadline);
                          const label = `#${i + 1} ${f.deadline === undefined ? "no deadline" : `return by ${showDeadline(f.deadline, now).text}`}`;
                          return (
                            <span key={key}>
                              {i > 0 && " · "}
                              {key === chosen ? (
                                <span className="ok">{label}</span>
                              ) : (
                                <button className="link" disabled={busy} onClick={() => setPicked(key)}>
                                  {label}
                                </button>
                              )}
                            </span>
                          );
                        })}
                      </>
                    )}
                  </dd>
                </>
              )}
              {kept && (
                <>
                  <dt>opened</dt>
                  <dd>
                    <a href={explorerTx(kept.openTx)}>{short(kept.openTx)}</a>
                  </dd>
                </>
              )}
            </dl>
          </section>
        )}

        <section className="block">
          <h2>members&apos; notes</h2>
          {notes ? (
            notes.map((n) => (
              <article key={n.title} className="article open">
                <h3>{n.title}</h3>
                <p>{n.body}</p>
              </article>
            ))
          ) : (
            <article className="article">
              <p className="locked" aria-hidden>
                {"█".repeat(48)} {"█".repeat(36)} {"█".repeat(52)}
              </p>
              <p className="hint">
                # the server sends these only while your subscription is paid up, checked on-chain on every request
              </p>
            </article>
          )}
        </section>

        {signer && following && (
          <section className="block">
            <h2>cancel</h2>
            <Prompt path="~/subscription">subscription cancel</Prompt>
            <p className="hint">
              # sweeps everything left back to your wallet in owner mode. One signature; the creator is not asked.
              Access ends at once.
            </p>
            <button className="danger" disabled={busy || !open_} onClick={cancel}>
              {busy ? "waiting for wallet…" : "cancel subscription"}
            </button>
          </section>
        )}

        <Log entries={log} />
      </Terminal>
      <Footer />
    </main>
  );
}
