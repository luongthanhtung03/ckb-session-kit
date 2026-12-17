import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { ccc } from "@ckb-ccc/core";
import { describe, expect, it } from "vitest";

// Every name src/index.ts exports must appear in docs/API.md in backticks.
describe("docs/API.md", () => {
  const index = readFileSync("src/index.ts", "utf8");
  const docs = readFileSync("docs/API.md", "utf8");
  const names = [...index.matchAll(/export (?:type )?\{([^}]*)\}/g)].flatMap((m) =>
    m[1].split(",").map((n) => n.trim()).filter(Boolean),
  );

  it("finds the exports", () => {
    expect(names.length).toBeGreaterThan(30);
  });

  it.each(names)("documents %s", (name) => {
    expect(docs).toMatch(new RegExp("`" + name + "[`(\\s<[]"));
  });
});

// ---------------------------------------------------------------------------
// The other docs against the code: relative links and #anchors in every
// tracked .md file, version mentions, reason codes, and the README and docs
// ```ts examples type-checked against src/.

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const read = (f: string) => readFileSync(f, "utf8").replace(/\r\n/g, "\n");
const mdFiles = execFileSync("git", ["ls-files", "*.md"], { encoding: "utf8" }).split("\n").filter(Boolean);
/** Text outside fenced code blocks: links and headings there are not markdown. */
const prose = (text: string) => text.replace(/^(```|~~~)[\s\S]*?^\1/gm, "");

/** GitHub's heading anchors: lowercase, punctuation dropped, spaces to "-", repeats numbered. */
function anchorsOf(text: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const m of prose(text).matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const slug = m[1]
      .replace(/<[^>]+>/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/ /g, "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    out.add(n ? `${slug}-${n}` : slug);
  }
  for (const m of text.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) out.add(m[1]);
  return out;
}

/** Every link target in a file's prose (inline code left out). */
function linksOf(text: string): string[] {
  const body = prose(text).replace(/`[^`\n]*`/g, "");
  return [...body.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|^\[[^\]]+\]:\s*(\S+)/gm)].map((m) => m[1] ?? m[2]);
}

describe("relative links and anchors", () => {
  it("finds the docs", () => {
    expect(mdFiles).toContain("README.md");
    expect(mdFiles).toContain("docs/integration-walkthrough.md");
  });

  it.each(mdFiles)("%s", (file) => {
    const broken: string[] = [];
    for (const url of linksOf(read(file))) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(url)) continue; // https:, mailto:, ...
      const [path, anchor] = url.split("#");
      const target = path ? resolve(dirname(file), decodeURIComponent(path)) : resolve(file);
      if (!existsSync(target)) broken.push(`${url}: no such file`);
      else if (anchor && statSync(target).isFile() && target.endsWith(".md") && !anchorsOf(read(target)).has(anchor.toLowerCase()))
        broken.push(`${url}: no such heading`);
    }
    expect(broken).toEqual([]);
  });

  it("reads GitHub's anchors", () => {
    const a = anchorsOf("## 6. Tell refusals apart by reason code\n## Limits\n## Limits\n```\n# not a heading\n```\n");
    expect([...a]).toEqual(["6-tell-refusals-apart-by-reason-code", "limits", "limits-1"]);
  });
});

describe("version mentions", () => {
  const readme = read("README.md");
  const v = pkg.version.replace(/\./g, "\\.");

  it("README status, milestone, install line and latest 'New in'", () => {
    expect(readme).toMatch(new RegExp(`\\*\\*Status: v${v} on npm`));
    expect(readme).toMatch(new RegExp(`\\| v${v} on npm`));
    expect(readme).toContain(`(v${pkg.version}, ESM`);
    expect(readme.match(/^New in (\d+\.\d+\.\d+)/m)?.[1]).toBe(pkg.version);
  });

  it("CHANGELOG's latest release", () => {
    expect(read("CHANGELOG.md").match(/^## (\d+\.\d+\.\d+)/m)?.[1]).toBe(pkg.version);
  });
});

describe("reason codes", () => {
  // Every value of the exported reason and warning unions, in docs/API.md in backticks.
  const src = readdirSync("src").map((f) => read(join("src", f))).join("\n");
  const unions = [...src.matchAll(/^export type (\w+(?:Reason|Warning)) =([^;]+);/gm)];
  const values = unions.flatMap((m) => [...m[2].matchAll(/"([^"]+)"/g)].map((v) => `${m[1]} ${v[1]}`));

  it("finds them", () => {
    expect(unions.map((m) => m[1])).toEqual(expect.arrayContaining(["SessionBalanceReason", "SessionPolicyReason", "ScopeReason"]));
    expect(values).toContain("SessionBalanceReason fee-busy");
  });

  it.each(values)("documents %s", (entry) => {
    expect(read("docs/API.md")).toContain("`\"" + entry.split(" ")[1] + "\"`");
  });
});

describe("TypeScript examples", () => {
  // ```ts blocks in the README and docs/ (not docs/design/, which records what
  // was planned at the time). A block may use the kit's exports without
  // importing them, and names the app or another block defines; anything else
  // it does not declare must be in PLACEHOLDERS, so a misspelled or removed kit
  // function fails here.
  const PLACEHOLDERS = new Set([
    // values the reader has
    "wallet", "owner", "client", "session", "deployment", "binding", "store", "CKB", "expiresAt", "budget", "amount",
    "to", "overhead", "creator", "creatorAcp", "creatorLock", "xudtType", "charger", "chargerKey", "payTo", "account", "openTx",
    // the app's own functions
    "assertPledgeShape", "buildPledgeTx", "toast",
    // CrowdCell's names (docs/integration-walkthrough.md), some defined in an earlier block
    "CONTRACTS", "PLEDGE_CELL_OVERHEAD", "PLEDGE_FEE_RATE", "PLEDGE_SESSION_OVERHEAD", "RECEIPT_CELL_CAPACITY",
    "SESSION_CELL_CAPACITY", "isSessionRefusal", "maxPledgeOf", "pledgeSession", "pledgeSessionBudget",
    "pledgeSessionUnusable", "sendPledgeWithSession",
  ]);
  const UNDECLARED = new Set([2304, 2552, 18004]); // cannot find name; did you mean; shorthand property with no value
  const IGNORED = new Set([7005, 7006, 7031, 2448, 2454]); // implicit any; used before assigned
  const kit = [...readFileSync("src/index.ts", "utf8").matchAll(/export (?:type )?\{([^}]*)\}/g)].flatMap((m) =>
    m[1].split(",").map((n) => n.trim()).filter(Boolean),
  );
  const files = new Map<string, { src: string; code: string; offset: number }>();
  const dir = resolve("docs-examples").replace(/\\/g, "/");
  for (const file of mdFiles.filter((f) => f !== "CHANGELOG.md" && !f.startsWith("docs/design/"))) {
    const lines = read(file).split("\n");
    let start = -1;
    lines.forEach((line, i) => {
      if (start < 0 && /^```ts\s*$/.test(line)) start = i;
      else if (start >= 0 && /^```\s*$/.test(line)) {
        const code = lines.slice(start + 1, i).join("\n");
        const imported = new Set(
          [...code.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}/g)].flatMap((m) =>
            m[1].split(",").map((s) => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop()!),
          ),
        );
        const uncommented = code.replace(/\/\/.*$/gm, "");
        const need = kit.filter((n) => !imported.has(n) && new RegExp(`\\b${n}\\b`).test(uncommented));
        let pre = need.length ? `import { ${need.join(", ")} } from "ckb-session-kit";\n` : "";
        if (/\bccc\./.test(code) && !imported.has("ccc")) pre += `import { ccc } from "@ckb-ccc/core";\n`;
        files.set(`${dir}/${file.replace(/\W/g, "_")}_${start + 1}.ts`, { src: `${file}:${start + 1}`, code: `${pre}${code}\nexport {};\n`, offset: start + 2 - (pre.split("\n").length - 1) });
        start = -1;
      }
    });
  }

  it("finds them", () => {
    expect(files.size).toBeGreaterThan(15);
  });

  it("type-check against src/", () => {
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      types: ["node"],
      baseUrl: resolve("."),
      paths: { "ckb-session-kit": ["src/index.ts"] },
    };
    const host = ts.createCompilerHost(options);
    const getSourceFile = host.getSourceFile;
    host.getSourceFile = (name, lang, ...rest) =>
      files.has(name) ? ts.createSourceFile(name, files.get(name)!.code, lang) : getSourceFile(name, lang, ...rest);
    const fileExists = host.fileExists;
    host.fileExists = (name) => files.has(name) || fileExists(name);
    const program = ts.createProgram([...files.keys()], options, host);
    const errors: string[] = [];
    for (const d of ts.getPreEmitDiagnostics(program)) {
      const block = d.file && files.get(d.file.fileName);
      const message = ts.flattenDiagnosticMessageText(d.messageText, " ");
      if (!block) {
        errors.push(message);
        continue;
      }
      const at = `${block.src.split(":")[0]}:${block.offset + d.file!.getLineAndCharacterOfPosition(d.start!).line}`;
      if (IGNORED.has(d.code)) continue;
      const name = UNDECLARED.has(d.code) ? message.match(/'([^']+)'/)?.[1] : undefined;
      if (name && PLACEHOLDERS.has(name)) continue;
      errors.push(`${at}: ${message}`);
    }
    expect(errors).toEqual([]);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// The deployed session lock's figures in the README and the security evidence,
// against deployment/testnet.json (and the binary itself, where it is built),
// so a redeploy cannot leave the old code hash or size quoted as current.

describe("deployed lock figures", () => {
  const record = JSON.parse(readFileSync("deployment/testnet.json", "utf8"));
  const code: string = record.codeHash;
  const short = `${code.slice(0, 10)}…${code.slice(-6)}`; // 0x900767d9…45652b
  const bytes = `${Number(record.binaryBytes).toLocaleString("en-US")} bytes`;
  const readme = read("README.md");
  const evidence = read("docs/SECURITY-EVIDENCE.md");

  it("binaryBytes is the size of the deployed binary, where it is built", () => {
    const binary = "contracts/session-lock/target/riscv64imac-unknown-none-elf/release/session-lock";
    if (!existsSync(binary)) return;
    const data = readFileSync(binary);
    if (ccc.hashCkb(data) !== code) return; // another build (e.g. a host build in CI): not the deployed one
    expect(data.length).toBe(record.binaryBytes);
  });

  it("README names the deployed code hash and size where it says what is deployed", () => {
    const deployed = readme.match(/^Deployed on testnet[^\n]*\n[^\n]*/m)?.[0] ?? "";
    expect(deployed).toContain(short);
    expect(deployed).toContain(bytes);
    // the script's size in the description of the lock
    expect(readme).toMatch(new RegExp(`cryptography: \\*\\*${bytes}`));
  });

  it("the security evidence's contract version is the deployed one", () => {
    const section = evidence.split("## 1. The contract version tested")[1].split("\n## ")[0];
    expect(section).toMatch(new RegExp("\\| Code hash \\| `" + code + "`"));
    expect(section).toMatch(new RegExp("\\| Deploy cell \\| [^\\n]*" + record.cellDep.outPoint.txHash.slice(2) + "[^\\n]*" + bytes));
  });

  it("every evidence log is linked from the docs, the deadline ones from the security evidence", () => {
    const docs = mdFiles.map(read).join("\n");
    for (const log of readdirSync("docs/evidence").filter((f) => f.endsWith(".log"))) expect(docs, log).toContain(log);
    for (const log of readdirSync("docs/evidence").filter((f) => /^2026-12-.*deadline|keeper/.test(f))) expect(evidence, log).toContain(log);
  });

  it("nothing shipped is still called unreleased", () => {
    for (const file of ["README.md", ...mdFiles.filter((f) => f.startsWith("docs/") && !f.startsWith("docs/design/"))]) {
      expect(read(file), file).not.toMatch(/\(unreleased\b|\bUnreleased\b/);
    }
  });
});
