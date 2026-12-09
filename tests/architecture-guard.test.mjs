import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditSourceWithTreeSitter,
  extractExportsFromCode,
  loadArchitectureGraph,
  normalizeArchitectureGraph,
  resolvePresetName,
  runCli,
  validateArchitectureGraph,
  verifyArchitecture
} from "../index.mjs";

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf-8");
}

// 1. Default searchPaths fallback & explicit graphPath + localGraphPath merging + prototype safety
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-guard-loader-"));
  try {
    const baseGraph = {
      version: 1,
      modules: {
        core: {
          tier: 0,
          kind: "core",
          path: "packages/core",
          entry: "packages/core/index.js",
          contracts: "packages/core/contracts.js",
          allowedInternalDeps: [],
          allowedExternalDeps: [],
          ambientCapabilities: [],
          ports: ["coreVal"]
        }
      },
      flows: {
        "core.flow": {
          summary: "Core flow",
          hops: [{ module: "core", symbol: "coreVal", relation: "root-entry" }],
          verification: { smoke: ["tests/smoke.mjs"] }
        }
      }
    };
    writeFile(path.join(tmpDir, "architecture.graph.json"), JSON.stringify(baseGraph));
    writeFile(
      path.join(tmpDir, "architecture.graph.local.json"),
      JSON.stringify({
        modules: { core: { ambientCapabilities: ["timers"] } },
        __proto__: { polluted: true }
      })
    );

    const loadedAuto = loadArchitectureGraph({ projectRoot: tmpDir });
    assert.deepEqual(loadedAuto.graph.modules.core.ambientCapabilities, ["timers"]);
    assert.equal({}.polluted, undefined);

    const loadedExplicit = loadArchitectureGraph({
      projectRoot: tmpDir,
      graphPath: "architecture.graph.json",
      localGraphPath: "architecture.graph.local.json"
    });
    assert.deepEqual(loadedExplicit.graph.modules.core.ambientCapabilities, ["timers"]);

    const loadedDisabled = loadArchitectureGraph({
      projectRoot: tmpDir,
      localGraphPath: false
    });
    assert.deepEqual(loadedDisabled.graph.modules.core.ambientCapabilities, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 2. Contract validation covers roots, rules, and capabilityPreset
{
  const errs = validateArchitectureGraph({
    version: 1,
    rules: { capabilityPreset: "does-not-exist" },
    modules: {
      a: {
        tier: 0,
        path: "src/a",
        entry: "src/a/index.js",
        contracts: "src/a/contracts.js",
        allowedInternalDeps: [],
        allowedExternalDeps: [],
        ambientCapabilities: []
      }
    },
    roots: {
      app: {
        path: "apps/web",
        allowedInternalDeps: ["unknown-mod"],
        ambientCapabilities: ["unknown-cap"]
      }
    },
    flows: {}
  });
  assert.ok(errs.some((e) => e.includes("capabilityPreset")));
  assert.ok(errs.some((e) => e.includes('unknown internal dep "unknown-mod"')));
  assert.ok(errs.some((e) => e.includes('unknown capability "unknown-cap"')));
}

// 3. Tree-sitter export extraction: TS types/interfaces/enums + export default function does not expose local name
{
  const tsCode = `
    export type UserId = string;
    export interface UserPort { id: UserId; }
    export enum Role { Admin, Guest }
    export function createUser() {}
    export default function InternalDefaultName() {}
  `;
  const syms = extractExportsFromCode(tsCode, "src/index.ts");
  assert.ok(syms.has("UserId"));
  assert.ok(syms.has("UserPort"));
  assert.ok(syms.has("Role"));
  assert.ok(syms.has("createUser"));
  assert.ok(syms.has("default"));
  assert.equal(syms.has("InternalDefaultName"), false);
}

// 4. Tree-sitter shadowed locals & import specifiers do not trigger false positives; node-service preset enforces fs/process
{
  const cleanShadowed = `
    import { setTimeout as mockSetTimeout } from "./timers.js";
    export function run(document) {
      const fetch = () => "local";
      return [document.title, fetch(), mockSetTimeout];
    }
  `;
  const shadowRes = auditSourceWithTreeSitter({
    code: cleanShadowed,
    relPath: "src/clean.js",
    moduleName: "clean",
    capabilities: [],
    capabilityPreset: "browser-ui"
  });
  assert.deepEqual(shadowRes.ambientCapabilityViolations, []);

  const nodeViolationCode = `
    import fs from "node:fs";
    export function readCfg() {
      return fs.readFileSync(process.env.CFG_PATH, "utf8");
    }
  `;
  const nodeRes = auditSourceWithTreeSitter({
    code: nodeViolationCode,
    relPath: "src/cfg.mjs",
    moduleName: "cfg",
    capabilities: [],
    capabilityPreset: "node-service"
  });
  const nodeRules = new Set(nodeRes.ambientCapabilityViolations.map((v) => v.rule));
  assert.ok(nodeRules.has("missing-capability-fs"));
  assert.ok(nodeRules.has("missing-capability-process"));
}

// 5. Generic non-src/libs project with custom entry, excludePaths, and CLI --root/--json
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-guard-generic-"));
  try {
    writeFile(path.join(tmpDir, "package.json"), JSON.stringify({ name: "node-svc", type: "module" }));
    writeFile(path.join(tmpDir, "packages", "core", "contracts.js"), "export const PORT = 1;\n");
    writeFile(path.join(tmpDir, "packages", "core", "public.js"), "export function ping() { return 'pong'; }\n");
    writeFile(path.join(tmpDir, "packages", "core", "ignored.test.js"), "setTimeout(() => {}, 10);\n");
    writeFile(
      path.join(tmpDir, "packages", "api", "contracts.js"),
      "export const API = 1;\n"
    );
    writeFile(
      path.join(tmpDir, "packages", "api", "index.js"),
      `import { ping } from "../core/public.js";\nexport function handle() { return ping(); }\n`
    );
    writeFile(path.join(tmpDir, "tests", "smoke.mjs"), "// ok\n");

    writeFile(
      path.join(tmpDir, "architecture.graph.json"),
      JSON.stringify({
        version: 1,
        rules: {
          modulesRoot: "packages",
          sourceRoots: ["packages"],
          consumerRoots: [],
          forbidRuntimeNodeCore: false,
          requireContractsFile: true,
          capabilityPreset: "node-service",
          excludePaths: ["\\.test\\.js$"]
        },
        modules: {
          core: {
            tier: 0,
            kind: "core",
            path: "packages/core",
            entry: "packages/core/public.js",
            contracts: "packages/core/contracts.js",
            allowedInternalDeps: [],
            allowedExternalDeps: [],
            ambientCapabilities: [],
            ports: ["ping"]
          },
          api: {
            tier: 1,
            kind: "api",
            path: "packages/api",
            entry: "packages/api/index.js",
            contracts: "packages/api/contracts.js",
            allowedInternalDeps: ["core"],
            allowedExternalDeps: [],
            ambientCapabilities: [],
            ports: ["handle"]
          }
        },
        flows: {
          "api.ping": {
            summary: "API calls core",
            hops: [
              { module: "core", symbol: "ping", relation: "root-entry" },
              { module: "api", symbol: "handle", relation: "upstream-imports-this" }
            ],
            verification: ["tests/smoke.mjs"]
          }
        }
      })
    );

    const okReport = await verifyArchitecture({ projectRoot: tmpDir });
    assert.equal(okReport.ok, true, okReport.errors.join("; "));

    const badCliCode = await runCli(["--unknown-flag"]);
    assert.equal(badCliCode, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 6. Shorthand graph inference: optional flows, auto-derived path/entry/contracts, and node-service Node core default
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-guard-shorthand-"));
  try {
    writeFile(path.join(tmpDir, "package.json"), JSON.stringify({ name: "shorthand-app", type: "module" }));
    writeFile(path.join(tmpDir, "src", "libs", "util", "contracts.js"), "export const UTIL = 1;\n");
    writeFile(
      path.join(tmpDir, "src", "libs", "util", "index.js"),
      `import path from "node:path";\nexport function joinPath(a, b) { return path.posix.join(a, b); }\n`
    );
    writeFile(
      path.join(tmpDir, "architecture.graph.json"),
      JSON.stringify({
        version: 1,
        rules: {
          capabilityPreset: "node-service"
        },
        modules: {
          util: { tier: 0 }
        }
      })
    );

    const norm = normalizeArchitectureGraph({ version: 1, modules: { util: { tier: 0 } } });
    assert.equal(norm.modules.util.path, "src/libs/util");
    assert.equal(norm.modules.util.entry, "src/libs/util/index.js");
    assert.equal(norm.modules.util.contracts, "src/libs/util/contracts.js");
    assert.deepEqual(norm.flows, {});

    const report = await verifyArchitecture({ projectRoot: tmpDir });
    assert.equal(report.ok, true, report.errors.join("; "));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 7. Nested tiered layout (modules/tier-<N>/<module>): passes valid DAG, catches unregistered dir, barrel bypass, and tier folder mismatch
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-guard-tiered-"));
  try {
    writeFile(path.join(tmpDir, "package.json"), JSON.stringify({ name: "tiered-app", type: "module" }));
    writeFile(path.join(tmpDir, "src", "modules", "tier-0", "core", "contracts.js"), "export const CORE = 1;\n");
    writeFile(path.join(tmpDir, "src", "modules", "tier-0", "core", "src", "impl.js"), "export const hidden = 42;\n");
    writeFile(
      path.join(tmpDir, "src", "modules", "tier-0", "core", "index.js"),
      `export * from "./contracts.js";\nexport function ping() { return "ok"; }\n`
    );
    writeFile(path.join(tmpDir, "src", "modules", "tier-1", "api", "contracts.js"), "export const API = 1;\n");
    writeFile(
      path.join(tmpDir, "src", "modules", "tier-1", "api", "index.js"),
      `import { ping } from "../../tier-0/core/index.js";\nexport function callApi() { return ping(); }\n`
    );

    const graphObj = {
      version: 1,
      rules: {
        modulesRoot: "src/modules",
        moduleLayout: "tiered",
        capabilityPreset: "generic"
      },
      modules: {
        core: { tier: 0 },
        api: { tier: 1, allowedInternalDeps: ["core"] }
      }
    };
    writeFile(path.join(tmpDir, "architecture.graph.json"), JSON.stringify(graphObj));

    const okReport = await verifyArchitecture({ projectRoot: tmpDir });
    assert.equal(okReport.ok, true, okReport.errors.join("; "));
    assert.deepEqual(okReport.dependencyGraph.api, ["core"]);

    // Introduce unregistered tiered module, barrel bypass, and folder-vs-declared tier mismatch
    writeFile(path.join(tmpDir, "src", "modules", "tier-0", "rogue", "index.js"), "export const r = 1;\n");
    writeFile(
      path.join(tmpDir, "src", "modules", "tier-1", "api", "index.js"),
      `import { hidden } from "../../tier-0/core/src/impl.js";\nexport const callApi = () => hidden;\n`
    );
    writeFile(
      path.join(tmpDir, "architecture.graph.json"),
      JSON.stringify({
        ...graphObj,
        modules: {
          core: { tier: 0 },
          api: { tier: 2, path: "src/modules/tier-1/api", allowedInternalDeps: ["core"] }
        }
      })
    );

    const badReport = await verifyArchitecture({ projectRoot: tmpDir });
    assert.equal(badReport.ok, false);
    assert.ok(badReport.unregisteredModuleViolations.some((v) => v.reason.includes("tier-0/rogue")));
    assert.ok(badReport.unregisteredModuleViolations.some((v) => v.reason.includes("declares tier 2")));
    assert.ok(badReport.barrelViolations.length >= 1, "Expected tiered barrel bypass violation");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 8. Opt-in requireVendorInAdapters & enforcePureContracts rules
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-guard-strict-"));
  try {
    writeFile(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "strict-app", type: "module", dependencies: { "fake-pkg": "1.0.0" } })
    );
    writeFile(
      path.join(tmpDir, "node_modules", "fake-pkg", "package.json"),
      JSON.stringify({ name: "fake-pkg", version: "1.0.0", main: "index.js" })
    );
    writeFile(path.join(tmpDir, "node_modules", "fake-pkg", "index.js"), "export const v = 1;\n");

    writeFile(
      path.join(tmpDir, "src", "modules", "tier-0", "codec", "contracts.js"),
      `import { v } from "fake-pkg";\nexport const C = document.title + v;\n`
    );
    writeFile(
      path.join(tmpDir, "src", "modules", "tier-0", "codec", "src", "Core.js"),
      `import { v } from "fake-pkg";\nexport const run = () => v;\n`
    );
    writeFile(
      path.join(tmpDir, "src", "modules", "tier-0", "codec", "src", "adapters", "pkgAdapter.js"),
      `import { v } from "fake-pkg";\nexport const adapted = () => v;\n`
    );
    writeFile(
      path.join(tmpDir, "src", "modules", "tier-0", "codec", "index.js"),
      `export { adapted } from "./src/adapters/pkgAdapter.js";\n`
    );

    writeFile(
      path.join(tmpDir, "architecture.graph.json"),
      JSON.stringify({
        version: 1,
        rules: {
          modulesRoot: "src/modules",
          moduleLayout: "tiered",
          capabilityPreset: "browser-ui",
          requireVendorInAdapters: true,
          vendorAdaptersDir: "src/adapters",
          enforcePureContracts: true
        },
        modules: {
          codec: {
            tier: 0,
            allowedExternalDeps: ["fake-pkg"],
            ambientCapabilities: ["dom"]
          }
        }
      })
    );

    const bad = await verifyArchitecture({ projectRoot: tmpDir });
    assert.equal(bad.ok, false);
    assert.ok(
      bad.externalDepViolations.some((v) => v.file.endsWith("Core.js") && v.rule.startsWith("enforce-vendor-adapters-only-")),
      "Expected Core.js npm import outside src/adapters/ to fail"
    );
    assert.ok(
      bad.externalDepViolations.some((v) => v.file.endsWith("contracts.js") && v.rule.startsWith("enforce-pure-contracts-external-")),
      "Expected contracts.js npm import to fail"
    );
    assert.ok(
      bad.ambientCapabilityViolations.some((v) => v.file.endsWith("contracts.js") && v.rule === "missing-capability-dom"),
      "Expected contracts.js ambient DOM usage to fail even when module allows dom"
    );

    // Fix contracts.js & Core.js so vendor stays only inside src/adapters/
    writeFile(path.join(tmpDir, "src", "modules", "tier-0", "codec", "contracts.js"), "export const C = 1;\n");
    writeFile(
      path.join(tmpDir, "src", "modules", "tier-0", "codec", "src", "Core.js"),
      `export const run = (adapter) => adapter();\n`
    );
    const fixed = await verifyArchitecture({ projectRoot: tmpDir });
    assert.equal(fixed.ok, true, fixed.errors.join("; "));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 9. AST improvements: timers does not imply browser-ui, local `win` param is not treated as window, dynamic import() & export-from caught
{
  assert.equal(
    resolvePresetName({
      version: 1,
      modules: { timerOnly: { tier: 0, ambientCapabilities: ["timers"] } }
    }),
    "generic"
  );

  const localWinRes = auditSourceWithTreeSitter({
    code: `export function score(win) { return win.setTimeout + win.fetch; }`,
    relPath: "src/domain.js",
    moduleName: "domain",
    capabilities: [],
    capabilityPreset: "browser-ui"
  });
  assert.deepEqual(localWinRes.ambientCapabilityViolations, []);

  const dynNodeRes = auditSourceWithTreeSitter({
    code: `
      export { readFileSync } from "node:fs";
      export async function load() { return import("node:child_process"); }
    `,
    relPath: "src/loader.mjs",
    moduleName: "loader",
    capabilities: [],
    capabilityPreset: "node-service"
  });
  const dynRules = new Set(dynNodeRes.ambientCapabilityViolations.map((v) => v.rule));
  assert.ok(dynRules.has("missing-capability-fs"));
  assert.ok(dynRules.has("missing-capability-child-process"));
}

console.log("architecture-guard.test.mjs: all assertions passed");
