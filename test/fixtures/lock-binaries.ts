/**
 * The session-lock binaries the CKB-VM tests run, told apart by data hash, not
 * by path.
 *
 * - `PREVIOUS_BINARY`: the 2.6.0 build (0xab41…, 7,656 bytes, no return path),
 *   testnet's deployment from 14 Oct to 8 Dec 2026 and now the newest of
 *   `TESTNET_LEGACY_DEPLOYMENTS`. Sessions opened under it keep its rules, so
 *   its tests stay. Built from the 2.6.0 source (d5faa79) with rustc 1.99.0 on
 *   x86_64-pc-windows-gnu.
 * - `NEW_BINARY`: the build of the current source, with the deadline return
 *   path (docs/design/deadline-revoke.md). Deployed on testnet 8 Dec 2026 as
 *   `TESTNET_DEPLOYMENT` (0x9007…); `npm run check:lock-hash` checks the build.
 *
 * Both are wanted at once. The previous one at the standard cargo path
 * (target/riscv64imac-unknown-none-elf/release) or anywhere named by
 * `PREVIOUS_LOCK_BINARY`, the new one built to a separate target dir:
 *
 *   cd contracts/session-lock
 *   cargo +1.99.0-x86_64-pc-windows-gnu build --release --locked --target-dir target/deadline
 *
 * A plain `cargo build --release` of the current source puts the new binary at
 * the standard path instead; it is then found there as `NEW_BINARY` and the
 * previous one is absent (its tests skip, or fail with REQUIRE_LOCK_TESTS).
 * `DEADLINE_LOCK_BINARY=<path>` names another file to consider.
 *
 * `HOST_LOCK_BUILD=1` (CI's Linux `session-lock` job, review I4): the new binary
 * is a fresh build of the current source on a host whose bytes differ from the
 * deployed Windows build (rust-toolchain.toml). Its behaviour is tested, but its
 * hash is not claimed: the "on DEADLINE_CAPABLE_BINARIES" and "is the deployed
 * code" checks are left to the `lock-hash` job, which rebuilds on the deployed
 * host and compares with deployment/testnet.json, and the CKB-VM cases run the
 * build under a stand-in deployment with its own hash (`newBinaryDeployment`).
 * Without it, the build must be the deployed one, as on the maintainer's machine.
 */
import { ccc } from "@ckb-ccc/core";
import { TESTNET_DEPLOYMENT, TESTNET_LEGACY_DEPLOYMENTS, type SessionLockDeployment } from "../../src/lock.js";
import { findLockBinaries } from "./lock-binary-files.js";

export { DEADLINE_BUILD, STANDARD_BINARY } from "./lock-binary-files.js";

const found = findLockBinaries();

/** Data hash of the 2.6.0 build (no return path), testnet's deployment until 8 Dec 2026. */
export const PREVIOUS_CODE_HASH: ccc.Hex = "0xab419466529ea479590d4be7b23580ce2ddc640ba902735c9ad9a22dc64c08ce";
const legacy = new Set(TESTNET_LEGACY_DEPLOYMENTS.map((d) => ccc.hexFrom(d.codeHash)));

const previous = found.find((f) => f.hash === PREVIOUS_CODE_HASH);
const fresh = found.find((f) => !legacy.has(f.hash));

/** Path of the 2.6.0 binary (0xab41…), if present. */
export const PREVIOUS_BINARY: string | undefined = previous?.path;
/** Path of the build of the current source (return path included), if present. */
export const NEW_BINARY: string | undefined = fresh?.path;
/** The new binary's code and data hash. */
export const NEW_CODE: ccc.Hex | undefined = fresh?.code;
export const NEW_CODE_HASH: ccc.Hex | undefined = fresh?.hash;

/** CI sets REQUIRE_LOCK_TESTS so a missing binary fails instead of skipping. */
export const REQUIRE = !!process.env.REQUIRE_LOCK_TESTS;

/** The new binary is a host-specific build whose hash need not be deployed (CI on Linux; see above). */
export const HOST_BUILD = !!process.env.HOST_LOCK_BUILD;
/** The build of the current source is byte-identical to `TESTNET_DEPLOYMENT`. */
export const NEW_IS_DEPLOYED = NEW_CODE_HASH === ccc.hexFrom(TESTNET_DEPLOYMENT.codeHash);

/**
 * The deployment the CKB-VM cases run the new binary as: `TESTNET_DEPLOYMENT`,
 * or, for a host build that is not the deployed code, `TESTNET_DEPLOYMENT` with
 * the build's own code hash (a stand-in, never written into src). Without
 * `HOST_LOCK_BUILD`, a build that is not the deployed one throws here, as a
 * stale or changed build must not pass for the deployed lock.
 */
export function newBinaryDeployment(): SessionLockDeployment {
  if (!NEW_CODE_HASH || NEW_IS_DEPLOYED) return TESTNET_DEPLOYMENT;
  if (!HOST_BUILD) {
    throw new Error(
      `the built session lock (${NEW_BINARY}, ${NEW_CODE_HASH}) is not the deployed one: run npm run check:lock-hash, ` +
        "or set HOST_LOCK_BUILD=1 to test a host-specific build of the current source without claiming its hash",
    );
  }
  return { ...TESTNET_DEPLOYMENT, codeHash: NEW_CODE_HASH };
}
