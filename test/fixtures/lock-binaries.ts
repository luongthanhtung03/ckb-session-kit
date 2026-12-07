/**
 * The session-lock binaries the CKB-VM tests run, told apart by data hash, not
 * by path.
 *
 * - `DEPLOYED_BINARY`: the code deployed on testnet (`TESTNET_DEPLOYMENT`,
 *   0xab41…, 7,656 bytes, no return path). Built from the 2.6.0 source with
 *   rustc 1.99.0 on x86_64-pc-windows-gnu; `npm run check:lock-hash` checks the
 *   file at the standard path is this one.
 * - `NEW_BINARY`: the build of the current source, with the deadline return
 *   path (docs/design/deadline-revoke.md). Not deployed anywhere.
 *
 * Until the new binary is deployed, both are wanted at once: the deployed one
 * at the standard cargo path (target/riscv64imac-unknown-none-elf/release),
 * the new one built to a separate target dir so it does not replace it:
 *
 *   cd contracts/session-lock
 *   cargo +1.99.0-x86_64-pc-windows-gnu build --release --locked --target-dir target/deadline
 *
 * A plain `cargo build --release` of the current source puts the new binary at
 * the standard path instead; it is then found there as `NEW_BINARY` and the
 * deployed one is absent (its tests skip, or fail with REQUIRE_LOCK_TESTS).
 * `DEADLINE_LOCK_BINARY=<path>` names another file to consider.
 */
import { ccc } from "@ckb-ccc/core";
import { existsSync, readFileSync } from "node:fs";
import { TESTNET_DEPLOYMENT, TESTNET_LEGACY_DEPLOYMENTS } from "../../src/lock.js";

export const STANDARD_BINARY = "contracts/session-lock/target/riscv64imac-unknown-none-elf/release/session-lock";
export const DEADLINE_BUILD = "contracts/session-lock/target/deadline/riscv64imac-unknown-none-elf/release/session-lock";

interface Found {
  path: string;
  code: ccc.Hex;
  hash: ccc.Hex;
}

const found: Found[] = [];
for (const path of [process.env.DEADLINE_LOCK_BINARY, STANDARD_BINARY, DEADLINE_BUILD]) {
  if (!path || !existsSync(path) || found.some((f) => f.path === path)) continue;
  const code = ccc.hexFrom(readFileSync(path));
  found.push({ path, code, hash: ccc.hashCkb(code) });
}

const deployedHash = ccc.hexFrom(TESTNET_DEPLOYMENT.codeHash);
const legacy = new Set(TESTNET_LEGACY_DEPLOYMENTS.map((d) => ccc.hexFrom(d.codeHash)));

const deployed = found.find((f) => f.hash === deployedHash);
const fresh = found.find((f) => f.hash !== deployedHash && !legacy.has(f.hash));

/** Path of the binary deployed on testnet, if present. */
export const DEPLOYED_BINARY: string | undefined = deployed?.path;
/** Path of the build of the current source (return path included), if present. */
export const NEW_BINARY: string | undefined = fresh?.path;
/** The new binary's code and data hash. */
export const NEW_CODE: ccc.Hex | undefined = fresh?.code;
export const NEW_CODE_HASH: ccc.Hex | undefined = fresh?.hash;

/** CI sets REQUIRE_LOCK_TESTS so a missing binary fails instead of skipping. */
export const REQUIRE = !!process.env.REQUIRE_LOCK_TESTS;
