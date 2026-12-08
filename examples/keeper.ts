/**
 * A keeper for deadline sessions (docs/design/deadline-revoke.md): on every new
 * block, find the sessions whose deadline has passed and send their cells back
 * to their owners. Anyone can run it; it signs nothing and holds no key. The
 * lock decides where the funds go (one output, the owner's lock, fee at most
 * REVOKE_FEE_CAP per return); the keeper only decides when.
 *
 *   DEPLOYMENT_CODE_HASH=0x… DEPLOYMENT_TX=0x… [OWNER_ADDRESS=ckt1…] \
 *     npx tsx --tsconfig examples/tsconfig.json examples/keeper.ts
 *   (both DEPLOYMENT_* unset: TESTNET_DEPLOYMENT)
 *
 * It needs a deployment of a binary with the return path: TESTNET_DEPLOYMENT
 * since 8 Dec 2026, or DEPLOYMENT_CODE_HASH + DEPLOYMENT_TX for another one.
 * With OWNER_ADDRESS, only that owner's sessions are returned.
 *
 * It follows the tip instead of acting on a timer: every block a return waits
 * counts against the key's rate limit (design, "T6 in detail"). Each block it
 * rebuilds from the live cells, so a return a leaked key killed by spending one
 * of its cells is sent again, now with the key's young change in it.
 */
import { ccc } from "@ckb-ccc/core";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { findExpiredSessions, revokeExpired, TESTNET_DEPLOYMENT, type SessionLockDeployment } from "ckb-session-kit";

/** Yields each new tip block number, checking every `intervalMs` (a cheap call; the work runs once per block). */
export async function* newTips(client: ccc.Client, { intervalMs = 2000, signal }: { intervalMs?: number; signal?: AbortSignal } = {}) {
  let last: bigint | undefined;
  while (!signal?.aborted) {
    try {
      const tip = await client.getTip();
      if (last === undefined || tip > last) {
        last = tip;
        yield tip;
      }
    } catch (e) {
      console.error("tip:", e instanceof Error ? e.message : e);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** One pass: every expired session of `deployment` (one owner's, with `ownerLock`) returned. Returns the hashes sent. */
export async function keepOnce(
  client: ccc.Client,
  deployment: SessionLockDeployment,
  ownerLock?: ccc.Script,
  log: (line: string) => void = console.log,
): Promise<ccc.Hex[]> {
  const sent: ccc.Hex[] = [];
  for (const s of await findExpiredSessions(client, deployment, ownerLock ? { ownerLock } : {})) {
    if (!s.ownerLock) {
      log(`skip ${s.lock.hash()}: the owner's lock script was not found (only the owner can sweep it)`);
      continue;
    }
    try {
      const r = await revokeExpired(client, deployment, { lock: s.lock, ownerLock: s.ownerLock });
      if ("txHash" in r) {
        sent.push(...r.txHashes);
        log(`returned ${ccc.fixedPointToString(r.returned)} CKB to the owner in ${r.txHashes.join(", ")}`);
        for (const f of r.failed ?? []) log(`  a return of ${f.cells} cell(s) failed, retried next block: ${f.error}`);
      }
    } catch (e) {
      log(`session ${s.lock.hash()}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return sent;
}

async function main() {
  const codeHash = process.env.DEPLOYMENT_CODE_HASH;
  const txHash = process.env.DEPLOYMENT_TX;
  if (!codeHash !== !txHash) throw new Error("set both DEPLOYMENT_CODE_HASH and DEPLOYMENT_TX, or neither (TESTNET_DEPLOYMENT)");
  const deployment: SessionLockDeployment =
    codeHash && txHash
      ? {
          codeHash,
          hashType: "data2",
          cellDep: { outPoint: { txHash, index: process.env.DEPLOYMENT_INDEX ?? "0x0" }, depType: "code" },
        }
      : TESTNET_DEPLOYMENT;
  const client = new ccc.ClientPublicTestnet();
  const ownerLock = process.env.OWNER_ADDRESS ? (await ccc.Address.fromString(process.env.OWNER_ADDRESS, client)).script : undefined;
  for await (const tip of newTips(client)) {
    const sent = await keepOnce(client, deployment, ownerLock);
    if (sent.length) console.log(`block ${tip}: ${sent.length} return(s) sent`);
  }
}

export function isMain(metaUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(argv1);
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
