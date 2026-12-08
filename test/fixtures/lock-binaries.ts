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
 */
import { ccc } from "@ckb-ccc/core";
import { existsSync, readFileSync } from "node:fs";
import { TESTNET_LEGACY_DEPLOYMENTS } from "../../src/lock.js";

export const STANDARD_BINARY = "contracts/session-lock/target/riscv64imac-unknown-none-elf/release/session-lock";
export const DEADLINE_BUILD = "contracts/session-lock/target/deadline/riscv64imac-unknown-none-elf/release/session-lock";

interface Found {
  path: string;
  code: ccc.Hex;
  hash: ccc.Hex;
}

const found: Found[] = [];
for (const path of [process.env.DEADLINE_LOCK_BINARY, process.env.PREVIOUS_LOCK_BINARY, STANDARD_BINARY, DEADLINE_BUILD]) {
  if (!path || !existsSync(path) || found.some((f) => f.path === path)) continue;
  const code = ccc.hexFrom(readFileSync(path));
  found.push({ path, code, hash: ccc.hashCkb(code) });
}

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
