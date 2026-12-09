import fs from "node:fs";
import path from "node:path";
import { escapeRegExp, normalizeRelDir, toPosixPath } from "./contracts.mjs";
import { resolveLayoutRules, runDepcruiseCheck } from "./adapters/depcruiseAdapter.mjs";
import { verifyArchitectureFlows } from "./flowVerifier.mjs";
import { loadArchitectureGraph } from "./graphLoader.mjs";
import { runTreeSitterChecks } from "./adapters/treeSitterAdapter.mjs";

function formatViolationErrors(report) {
  const errors = [];

  for (const v of report.unregisteredModuleViolations) {
    errors.push(v.reason);
  }
  if (report.forbiddenApiViolations.length > 0) {
    errors.push(
      "Forbidden global API usage detected in: " +
        report.forbiddenApiViolations.map((v) => `${v.file}:${v.line} (${v.api})`).join(", ")
    );
  }
  if (report.layerBoundaryViolations.length > 0) {
    errors.push(
      "Layer boundary violations detected: " +
        report.layerBoundaryViolations.map((v) => `[${v.rule}] ${v.file} -> ${v.target}`).join(", ")
    );
  }
  if (report.barrelViolations.length > 0) {
    errors.push(
      "Cross-module deep imports bypassing barrel entry: " +
        report.barrelViolations.map((v) => `${v.file} -> ${v.specifier}`).join(", ")
    );
  }
  if (report.tierViolations.length > 0) {
    errors.push(
      "Clean Architecture tier violations: " +
        report.tierViolations
          .map((v) => `${v.fromModule}(T${v.fromTier}) -> ${v.toModule}(T${v.toTier})`)
          .join(", ")
    );
  }
  if (report.allowlistViolations.length > 0) {
    errors.push(
      "Undeclared internal dependency edge(s): " +
        report.allowlistViolations.map((v) => `${v.file} (${v.fromModule} -> ${v.to})`).join(", ")
    );
  }
  if (report.externalDepViolations.length > 0) {
    errors.push(
      "Vendor isolation / external dependency violations: " +
        report.externalDepViolations
          .map((v) => `${v.file} -> ${v.packageName || v.resolved} (${v.rule})`)
          .join(", ")
    );
  }
  if (report.cycleViolations.length > 0) {
    errors.push(
      "Circular module dependencies detected: " +
        report.cycleViolations.map((c) => c.join(" -> ")).join(", ")
    );
  }
  if (report.ambientCapabilityViolations.length > 0) {
    errors.push(
      "Ambient capability violations: " +
        report.ambientCapabilityViolations
          .map((v) => `${v.file}:${v.line} [${v.module}] (${v.rule})`)
          .join(", ")
    );
  }
  if (report.flowViolations.length > 0) {
    errors.push(
      "End-to-end flow contract violations: " +
        report.flowViolations.map((v) => `[${v.flow}] ${v.reason}`).join("; ")
    );
  }
  if (report.depcruiseViolations.length > 0) {
    errors.push(
      "Dependency-cruiser rule violations: " +
        report.depcruiseViolations.map((v) => `${v.rule}: ${v.from} -> ${v.to}`).join(", ")
    );
  }

  return errors;
}

function verifyFilesystemLayout({ absRoot, layout }) {
  const {
    graph,
    rulesCfg,
    modulesRoot,
    moduleLayout,
    tierDirPrefix,
    sourceRoots,
    barrelFileName,
    contractsFileName,
    excludePaths
  } = layout;

  const excludeRegexes = excludePaths.filter(Boolean).map((p) => (p instanceof RegExp ? p : new RegExp(p)));
  const isExcludedRel = (relPosix, isDir = false) =>
    excludeRegexes.some((re) => re.test(relPosix) || (isDir && re.test(`${relPosix}/`)));

  const requireContracts = rulesCfg.requireContractsFile !== false;
  const modulesDir = path.join(absRoot, modulesRoot);
  const unregisteredModuleViolations = [];
  const declaredMods = graph.modules ?? {};

  if (
    rulesCfg.forbidNonLibsInSrc !== false &&
    rulesCfg.strictSourceRootsContainOnlyModulesRoot !== false &&
    modulesRoot
  ) {
    for (const srcRoot of sourceRoots) {
      if (modulesRoot === srcRoot || !modulesRoot.startsWith(`${srcRoot}/`)) continue;
      const segments = modulesRoot.slice(srcRoot.length + 1).split("/").filter(Boolean);
      let curRel = srcRoot;
      for (const expectedChild of segments) {
        const curAbs = path.join(absRoot, curRel);
        if (!fs.existsSync(curAbs)) break;
        for (const entry of fs.readdirSync(curAbs, { withFileTypes: true })) {
          const entryRel = `${curRel}/${entry.name}`;
          if (isExcludedRel(entryRel, entry.isDirectory())) continue;
          if (entry.name !== expectedChild || !entry.isDirectory()) {
            unregisteredModuleViolations.push({
              module: entry.name,
              reason: `${srcRoot}/ must contain strictly ${modulesRoot}/; unexpected entry "${entryRel}"`
            });
          }
        }
        curRel = `${curRel}/${expectedChild}`;
      }
    }
  }

  const declaredPaths = new Set(
    Object.values(declaredMods).map((m) => normalizeRelDir(m.path))
  );
  const tierDirRegex = new RegExp(`^${escapeRegExp(tierDirPrefix)}(\\d+)$`);

  if (rulesCfg.forbidUnregisteredModuleDirs !== false && modulesRoot && fs.existsSync(modulesDir)) {
    const topEntries = fs
      .readdirSync(modulesDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    if (moduleLayout === "tiered") {
      for (const entry of topEntries) {
        const tierRel = `${modulesRoot}/${entry.name}`;
        if (isExcludedRel(tierRel, entry.isDirectory())) continue;
        if (!entry.isDirectory() || !tierDirRegex.test(entry.name)) {
          unregisteredModuleViolations.push({
            module: entry.name,
            reason: `Tiered modules root "${modulesRoot}" must contain only "${tierDirPrefix}<N>/" directories; unexpected entry "${tierRel}"`
          });
          continue;
        }
        const tierAbs = path.join(modulesDir, entry.name);
        const modEntries = fs
          .readdirSync(tierAbs, { withFileTypes: true })
          .sort((a, b) => a.name.localeCompare(b.name));
        for (const sub of modEntries) {
          const candidateRel = `${tierRel}/${sub.name}`;
          if (isExcludedRel(candidateRel, sub.isDirectory())) continue;
          if (!sub.isDirectory()) {
            unregisteredModuleViolations.push({
              module: sub.name,
              reason: `Tier directory "${tierRel}" must contain only module directories; unexpected file "${candidateRel}"`
            });
            continue;
          }
          if (!declaredPaths.has(candidateRel)) {
            unregisteredModuleViolations.push({
              module: sub.name,
              reason: `Module directory "${candidateRel}" is not registered in architecture.graph.json`
            });
          }
        }
      }
    } else {
      for (const entry of topEntries) {
        if (!entry.isDirectory()) continue;
        const candidateRel = `${modulesRoot}/${entry.name}`;
        if (isExcludedRel(candidateRel, true)) continue;
        if (!Object.hasOwn(declaredMods, entry.name) && !declaredPaths.has(candidateRel)) {
          unregisteredModuleViolations.push({
            module: entry.name,
            reason: `Module directory "${candidateRel}" is not registered in architecture.graph.json`
          });
        }
      }
    }
  }

  const moduleFileStatus = {};
  const modTierPathRe = new RegExp(`^${escapeRegExp(modulesRoot)}/${escapeRegExp(tierDirPrefix)}(\\d+)/[^/]+$`);
  for (const [modId, mod] of Object.entries(declaredMods)) {
    const modRel = normalizeRelDir(mod.path);
    const modDir = path.join(absRoot, modRel);
    const hasDir = fs.existsSync(modDir) && fs.statSync(modDir).isDirectory();
    const hasEntry = fs.existsSync(path.join(absRoot, mod.entry));
    const hasContracts = mod.contracts ? fs.existsSync(path.join(absRoot, mod.contracts)) : true;
    moduleFileStatus[modId] = { hasDir, hasEntry, hasContracts };

    if (moduleLayout === "tiered") {
      const m = modRel.match(modTierPathRe);
      if (m && Number(m[1]) !== mod.tier) {
        unregisteredModuleViolations.push({
          module: modId,
          reason: `Module "${modId}" resides in "${modRel}" (tier ${m[1]}) but declares tier ${mod.tier}`
        });
      }
    }

    if (!hasDir) {
      unregisteredModuleViolations.push({
        module: modId,
        reason: `Registered module "${modId}" directory missing: ${mod.path}`
      });
    }
    if (!hasEntry) {
      unregisteredModuleViolations.push({
        module: modId,
        reason: `Missing ${barrelFileName} in module ${modId} (${mod.entry})`
      });
    }
    if ((requireContracts || mod.contracts) && !hasContracts) {
      unregisteredModuleViolations.push({
        module: modId,
        reason: `Missing ${contractsFileName} in module ${modId} (${mod.contracts})`
      });
    }
  }

  return { unregisteredModuleViolations, moduleFileStatus, declaredMods };
}

export async function verifyArchitecture({
  projectRoot = process.cwd(),
  graphPath = null,
  localGraphPath = null,
  searchPaths = undefined,
  localSearchPaths = undefined
} = {}) {
  const absRoot = path.resolve(projectRoot);
  const { graph, graphPath: resolvedGraphPath, localGraphPath: resolvedLocalPath } = loadArchitectureGraph({
    projectRoot: absRoot,
    graphPath,
    localGraphPath,
    searchPaths,
    localSearchPaths
  });

  const layout = resolveLayoutRules(graph);
  const { unregisteredModuleViolations, moduleFileStatus, declaredMods } = verifyFilesystemLayout({
    absRoot,
    layout
  });

  const depRes = await runDepcruiseCheck({ projectRoot: absRoot, graph });
  const tsRes = runTreeSitterChecks({ projectRoot: absRoot, graph });
  const flowRes = verifyArchitectureFlows({
    projectRoot: absRoot,
    graph,
    moduleExports: tsRes.moduleExports,
    dependencyGraph: depRes.dependencyGraph
  });

  const modules = Object.keys(declaredMods)
    .sort()
    .map((modId) => {
      const mod = declaredMods[modId];
      const st = moduleFileStatus[modId] ?? { hasEntry: false, hasContracts: false };
      return {
        id: modId,
        tier: mod.tier,
        kind: mod.kind,
        path: mod.path,
        entry: mod.entry,
        contracts: mod.contracts ?? null,
        hasEntry: st.hasEntry,
        hasContracts: st.hasContracts,
        deps: depRes.dependencyGraph[modId] ?? [],
        allowedInternalDeps: mod.allowedInternalDeps,
        allowedExternalDeps: mod.allowedExternalDeps,
        ambientCapabilities: mod.ambientCapabilities
      };
    });

  const report = {
    ok: false,
    graphPath: toPosixPath(path.relative(absRoot, resolvedGraphPath)),
    localGraphPath: resolvedLocalPath ? toPosixPath(path.relative(absRoot, resolvedLocalPath)) : null,
    verifierEngine: {
      graphParser: "dependency-cruiser",
      astParser: "@ast-grep/napi (tree-sitter)"
    },
    stats: {
      modulesCount: modules.length,
      flowsCount: Object.keys(flowRes.flows).length,
      depcruiseModulesVisited: depRes.modulesVisited,
      treeSitterFilesScanned: tsRes.filesScanned
    },
    modules,
    dependencyGraph: depRes.dependencyGraph,
    flows: flowRes.flows,
    unregisteredModuleViolations,
    forbiddenApiViolations: tsRes.forbiddenApiViolations,
    layerBoundaryViolations: depRes.layerBoundaryViolations,
    barrelViolations: depRes.barrelViolations,
    tierViolations: depRes.tierViolations,
    allowlistViolations: depRes.allowlistViolations,
    externalDepViolations: depRes.externalDepViolations,
    cycleViolations: depRes.cycleViolations,
    ambientCapabilityViolations: tsRes.ambientCapabilityViolations,
    flowViolations: flowRes.flowViolations,
    depcruiseViolations: depRes.depcruiseViolations,
    errors: []
  };

  report.errors = formatViolationErrors(report);
  report.ok = report.errors.length === 0;
  return report;
}
