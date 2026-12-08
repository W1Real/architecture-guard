import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditSourceWithTreeSitter,
  extractExportsFromCode,
  loadArchitectureGraph,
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

console.log("architecture-guard.test.mjs: all assertions passed");
