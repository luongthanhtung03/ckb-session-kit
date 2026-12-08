/**
 * The session-lock binary files on disk, by path and data hash, for
 * test/fixtures/lock-binaries.ts. Imports nothing from src, so a `vi.mock` of
 * src/lock.js can use it without importing the module it mocks.
 */
import { ccc } from "@ckb-ccc/core";
import { existsSync, readFileSync } from "node:fs";

export const STANDARD_BINARY = "contracts/session-lock/target/riscv64imac-unknown-none-elf/release/session-lock";
export const DEADLINE_BUILD = "contracts/session-lock/target/deadline/riscv64imac-unknown-none-elf/release/session-lock";

export interface LockBinaryFile {
  path: string;
  code: ccc.Hex;
  hash: ccc.Hex;
}

/** `DEADLINE_LOCK_BINARY`, `PREVIOUS_LOCK_BINARY`, the standard path and target/deadline, in that order, each once. */
export function findLockBinaries(): LockBinaryFile[] {
  const found: LockBinaryFile[] = [];
  for (const path of [process.env.DEADLINE_LOCK_BINARY, process.env.PREVIOUS_LOCK_BINARY, STANDARD_BINARY, DEADLINE_BUILD]) {
    if (!path || !existsSync(path) || found.some((f) => f.path === path)) continue;
    const code = ccc.hexFrom(readFileSync(path));
    found.push({ path, code, hash: ccc.hashCkb(code) });
  }
  return found;
}
