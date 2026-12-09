import fs from "node:fs";
import path from "node:path";
import { cruise } from "dependency-cruiser";
import {
  escapeRegExp,
  normalizeArchitectureGraph,
  normalizeRelDir,
  resolveModuleLayout,
  resolvePresetName,
  toPosixPath
} from "../contracts.mjs";

const NPM_DEP_TYPES = ["npm", "npm-dev", "npm-optional", "npm-peer", "npm-bundled", "npm-no-pkg", "npm-unknown"];

let cruiseQueue = Promise.resolve();

function withSerializedCruise(task) {
  const next = cruiseQueue.then(task, task);
  cruiseQueue = next.catch(() => {});
  return next;
}

function buildModulePathMatchers(graph) {
  return Object.entries(graph.modules ?? {})
    .map(([modId, mod]) => ({
      modId,
      prefix: `${normalizeRelDir(mod.path)}/`
    }))
    .sort((a, b) => b.prefix.length - a.prefix.length);
}

function extractModuleIdFromPath(relPath, moduleMatchers, layout) {
  const p = toPosixPath(relPath).replace(/^\.\//, "");
  for (const m of moduleMatchers) {
    if (p.startsWith(m.prefix)) return m.modId;
  }
  const fallbackPrefix = layout?.modulesRoot ? `${layout.modulesRoot}/` : "";
  if (fallbackPrefix && p.startsWith(fallbackPrefix)) {
    const rest = p.slice(fallbackPrefix.length);
    const parts = rest.split("/");
    if (layout.moduleLayout === "tiered") {
      const tierRe = new RegExp(`^${escapeRegExp(layout.tierDirPrefix)}\\d+$`);
      if (parts.length >= 3 && tierRe.test(parts[0])) {
        return parts[1];
      }
      return null;
    }
    return parts.length >= 2 ? parts[0] : null;
  }
  return null;
}

export function resolveLayoutRules(graph) {
  const norm = normalizeArchitectureGraph(graph);
  const rulesCfg = norm.rules ?? {};
  const { modulesRoot, moduleLayout, tierDirPrefix } = resolveModuleLayout(norm);
  const capabilityPreset = resolvePresetName(norm);
  const rootTopDirs = Array.from(
    new Set(
      Object.values(norm.roots ?? {})
        .map((r) => normalizeRelDir(r?.path || "").split("/")[0])
        .filter(Boolean)
    )
  );
  const sourceRoots = Array.isArray(rulesCfg.sourceRoots)
    ? rulesCfg.sourceRoots.map(normalizeRelDir).filter(Boolean)
    : [modulesRoot.split("/")[0]].filter(Boolean);
  const consumerRoots = Array.isArray(rulesCfg.consumerRoots)
    ? rulesCfg.consumerRoots.map(normalizeRelDir).filter(Boolean)
    : rootTopDirs;
  const runtimeRoots = Array.isArray(rulesCfg.runtimeRoots)
    ? rulesCfg.runtimeRoots.map(normalizeRelDir).filter(Boolean)
    : Array.from(new Set([...sourceRoots, ...consumerRoots]));
  const scanDirs = Array.isArray(rulesCfg.scanDirs)
    ? rulesCfg.scanDirs.map(normalizeRelDir).filter(Boolean)
    : Array.from(
        new Set([
          ...sourceRoots,
          ...consumerRoots,
          modulesRoot.split("/")[0],
          ...Object.values(norm.modules ?? {}).map((m) => normalizeRelDir(m?.path || "").split("/")[0])
        ].filter(Boolean))
      );

  const barrelFileName = String(rulesCfg.barrelFileName || "index.js");
  const contractsFileName = String(rulesCfg.contractsFileName || "contracts.js");
  const runtimeExcludePaths = Array.isArray(rulesCfg.runtimeExcludePaths)
    ? rulesCfg.runtimeExcludePaths
    : [];
  const excludePaths = Array.isArray(rulesCfg.excludePaths)
    ? rulesCfg.excludePaths
    : ["^(dist|log|tmp|coverage)/"];
  const extensions = Array.isArray(rulesCfg.extensions) && rulesCfg.extensions.length > 0
    ? rulesCfg.extensions
    : [".js", ".mjs", ".cjs", ".json"];

  const forbidRuntimeNodeCore = rulesCfg.forbidRuntimeNodeCore ?? (capabilityPreset === "browser-ui");

  let forbiddenLayerEdges = [];
  if (Array.isArray(rulesCfg.forbiddenLayerEdges)) {
    forbiddenLayerEdges = rulesCfg.forbiddenLayerEdges.filter((e) => e && e.name && e.from && e.to);
  } else if (rulesCfg.forbidUpwardSourceToConsumers !== false && rulesCfg.forbidUpwardSrcToDemos !== false) {
    const disjointConsumers = consumerRoots.filter((c) => !sourceRoots.includes(c));
    if (sourceRoots.length > 0 && disjointConsumers.length > 0) {
      forbiddenLayerEdges = [
        {
          name: "no-source-to-consumers",
          from: `^(${sourceRoots.map(escapeRegExp).join("|")})/`,
          to: `^(${disjointConsumers.map(escapeRegExp).join("|")})/`,
          comment: `Core modules under [${sourceRoots.join(", ")}] must never import consumer roots [${disjointConsumers.join(", ")}].`
        }
      ];
    }
  }

  return {
    graph: norm,
    rulesCfg,
    capabilityPreset,
    forbidRuntimeNodeCore,
    modulesRoot,
    moduleLayout,
    tierDirPrefix,
    sourceRoots,
    consumerRoots,
    runtimeRoots,
    scanDirs,
    barrelFileName,
    contractsFileName,
    runtimeExcludePaths,
    excludePaths,
    extensions,
    forbiddenLayerEdges
  };
}

export function extractNpmPackageName(dep) {
  const raw = String(dep?.module || dep?.unresolvedTo || "");
  if (raw && !raw.startsWith(".") && !raw.startsWith("/") && !raw.startsWith("node:")) {
    const parts = raw.split("/");
    return raw.startsWith("@") && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
  }
  const resolved = toPosixPath(dep?.resolved || dep?.to || "");
  const matches = Array.from(resolved.matchAll(/(?:^|\/)node_modules\/(@[^/]+\/[^/]+|[^/]+)/g));
  for (let i = matches.length - 1; i >= 0; i--) {
    const pkg = matches[i][1];
    if (pkg && !pkg.startsWith(".")) return pkg;
  }
  return raw;
}

export function buildDepcruiseConfig(rawGraph) {
  const layout = resolveLayoutRules(rawGraph);
  const {
    graph,
    rulesCfg,
    forbidRuntimeNodeCore,
    modulesRoot,
    moduleLayout,
    tierDirPrefix,
    sourceRoots,
    consumerRoots,
    runtimeRoots,
    barrelFileName,
    runtimeExcludePaths,
    excludePaths,
    extensions,
    forbiddenLayerEdges
  } = layout;

  const escModulesRoot = escapeRegExp(modulesRoot);
  const escTierPrefix = escapeRegExp(tierDirPrefix);
  const escBarrel = escapeRegExp(barrelFileName);
  const modulesMap = graph.modules ?? {};
  const forbidden = [];

  if (rulesCfg.forbidCircular !== false) {
    forbidden.push({
      name: "no-circular",
      comment: "Circular dependencies are forbidden across the DAG.",
      severity: "error",
      from: { pathNot: "^node_modules" },
      to: { circular: true }
    });
  }

  if (rulesCfg.forbidUnresolvable !== false) {
    forbidden.push({
      name: "not-to-unresolvable",
      comment: "Every import must resolve to an existing file or installed package.",
      severity: "error",
      from: { pathNot: "^node_modules" },
      to: { couldNotResolve: true }
    });
  }

  forbidden.push({
    name: "no-non-package-json",
    comment: "External npm packages must be declared in package.json.",
    severity: "error",
    from: { pathNot: "^node_modules" },
    to: { dependencyTypes: ["unknown", "undetermined", "npm-no-pkg", "npm-unknown"] }
  });

  if (runtimeRoots.length > 0) {
    const runtimeFrom = {
      path: `^(${runtimeRoots.map(escapeRegExp).join("|")})/`,
      ...(runtimeExcludePaths.length > 0 ? { pathNot: runtimeExcludePaths } : {})
    };

    if (rulesCfg.forbidRuntimeDevDeps !== false) {
      forbidden.push({
        name: "not-to-dev-dep-from-runtime",
        comment: "Runtime code must not depend on devDependencies.",
        severity: "error",
        from: runtimeFrom,
        to: { dependencyTypes: ["npm-dev"] }
      });
    }

    if (forbidRuntimeNodeCore) {
      forbidden.push({
        name: "no-node-core-from-runtime",
        comment: "Browser/sandboxed runtime modules must not depend on Node core modules.",
        severity: "error",
        from: runtimeFrom,
        to: { dependencyTypes: ["core"] }
      });
    }
  }

  for (const edge of forbiddenLayerEdges) {
    forbidden.push({
      name: edge.name,
      comment: edge.comment || `Forbidden layer dependency: ${edge.from} -> ${edge.to}`,
      severity: "error",
      from: { path: edge.from },
      to: { path: edge.to }
    });
  }

  const strictSourceRootOnly =
    rulesCfg.forbidNonLibsInSrc !== false && rulesCfg.strictSourceRootsContainOnlyModulesRoot !== false;
  if (strictSourceRootOnly && modulesRoot) {
    for (const srcRoot of sourceRoots) {
      if (modulesRoot === srcRoot || !modulesRoot.startsWith(`${srcRoot}/`)) continue;
      forbidden.push({
        name: "no-non-modules-in-source-root",
        comment: `${srcRoot}/ must contain strictly ${modulesRoot}/; applications and composition roots belong in configured roots.`,
        severity: "error",
        from: { pathNot: "^node_modules" },
        to: {
          path: `^${escapeRegExp(srcRoot)}/`,
          pathNot: `^${escModulesRoot}/`
        }
      });
    }
  }

  const declaredPrefixes = Object.values(modulesMap)
    .map((m) => normalizeRelDir(m?.path || ""))
    .filter(Boolean)
    .map((p) => `^${escapeRegExp(p)}/`);
  const targetModulesPatterns = Array.from(
    new Set([
      ...(modulesRoot ? [`^${escModulesRoot}/`] : []),
      ...declaredPrefixes
    ])
  );
  const targetModulesRegex = targetModulesPatterns.length === 1
    ? targetModulesPatterns[0]
    : `(${targetModulesPatterns.join("|")})`;

  const declaredEntries = Object.values(modulesMap)
    .map((m) => normalizeRelDir(m?.entry || ""))
    .filter(Boolean)
    .map((e) => `^${escapeRegExp(e)}$`);
  const wildcardBarrelPattern = modulesRoot
    ? (moduleLayout === "tiered"
        ? `^${escModulesRoot}/${escTierPrefix}[0-9]+/[^/]+/${escBarrel}$`
        : `^${escModulesRoot}/[^/]+/${escBarrel}$`)
    : null;
  const allBarrelPatterns = Array.from(
    new Set([
      ...declaredEntries,
      ...(wildcardBarrelPattern ? [wildcardBarrelPattern] : [])
    ])
  );

  if (rulesCfg.requireBarrelImports !== false && targetModulesPatterns.length > 0) {
    for (const [modId, mod] of Object.entries(modulesMap)) {
      const modPrefix = normalizeRelDir(mod.path);
      forbidden.push({
        name: `no-cross-module-bypass-barrel--${modId}`,
        comment: `Cross-module imports from "${modId}" must enter through declared barrel entry files.`,
        severity: "error",
        from: { path: `^${escapeRegExp(modPrefix)}/` },
        to: {
          path: targetModulesRegex,
          pathNot: [`^${escapeRegExp(modPrefix)}/`, ...allBarrelPatterns]
        }
      });
    }

    if (modulesRoot) {
      const modSegmentGroup = moduleLayout === "tiered"
        ? `(${escTierPrefix}[0-9]+/[^/]+)`
        : "([^/]+)";
      forbidden.push({
        name: "no-cross-module-bypass-barrel",
        comment: `Cross-module imports inside ${modulesRoot}/ must enter through <module>/${barrelFileName}.`,
        severity: "error",
        from: {
          path: `^${escModulesRoot}/${modSegmentGroup}/`,
          ...(declaredPrefixes.length > 0 ? { pathNot: declaredPrefixes } : {})
        },
        to: {
          path: targetModulesRegex,
          pathNot: [`^${escModulesRoot}/$1/`, ...allBarrelPatterns]
        }
      });
    }

    if (consumerRoots.length > 0) {
      forbidden.push({
        name: "no-external-bypass-barrel",
        comment: `Consumers under [${consumerRoots.join(", ")}] must import modules only through their barrel entry.`,
        severity: "error",
        from: { path: `^(${consumerRoots.map(escapeRegExp).join("|")})/` },
        to: {
          path: targetModulesRegex,
          pathNot: allBarrelPatterns
        }
      });
    }
  }

  const requireVendorInAdapters = rulesCfg.requireVendorInAdapters === true;
  const vendorAdaptersDir = normalizeRelDir(rulesCfg.vendorAdaptersDir || "src/adapters");
  const enforcePureContracts = rulesCfg.enforcePureContracts === true;

  for (const [modId, mod] of Object.entries(modulesMap)) {
    const modPrefix = normalizeRelDir(mod.path);
    const allowedInternal = Array.isArray(mod.allowedInternalDeps) ? mod.allowedInternalDeps : [];
    const allowedInternalPatterns = [
      `^${escapeRegExp(modPrefix)}/`,
      ...allowedInternal.map((depId) => {
        const depEntry = modulesMap[depId]?.entry
          ? normalizeRelDir(modulesMap[depId].entry)
          : `${modulesRoot}/${depId}/${barrelFileName}`;
        return `^${escapeRegExp(depEntry)}$`;
      })
    ];

    if (targetModulesPatterns.length > 0) {
      forbidden.push({
        name: `enforce-internal-deps-${modId}`,
        comment: `Module "${modId}" (T${mod.tier}) may only depend on declared lower-tier modules: [${allowedInternal.join(", ")}].`,
        severity: "error",
        from: { path: `^${escapeRegExp(modPrefix)}/` },
        to: {
          path: targetModulesRegex,
          pathNot: allowedInternalPatterns
        }
      });
    }

    const allowedExt = Array.isArray(mod.allowedExternalDeps) ? mod.allowedExternalDeps : [];
    forbidden.push({
      name: `enforce-vendor-isolation-${modId}`,
      comment: `Module "${modId}" external npm imports are restricted to [${allowedExt.join(", ")}].`,
      severity: "error",
      from: { path: `^${escapeRegExp(modPrefix)}/` },
      to: allowedExt.length > 0
        ? {
            dependencyTypes: NPM_DEP_TYPES,
            pathNot: allowedExt.map(
              (pkg) => `(?:^|/)node_modules/${escapeRegExp(pkg)}(?:/|$)`
            )
          }
        : { dependencyTypes: NPM_DEP_TYPES }
    });

    if (requireVendorInAdapters && allowedExt.length > 0) {
      forbidden.push({
        name: `enforce-vendor-adapters-only-${modId}`,
        comment: `Module "${modId}" may only import external npm packages inside "${vendorAdaptersDir}/".`,
        severity: "error",
        from: {
          path: `^${escapeRegExp(modPrefix)}/`,
          pathNot: `^${escapeRegExp(modPrefix)}/${escapeRegExp(vendorAdaptersDir)}/`
        },
        to: { dependencyTypes: NPM_DEP_TYPES }
      });
    }

    if (enforcePureContracts && mod.contracts) {
      const escContracts = escapeRegExp(normalizeRelDir(mod.contracts));
      forbidden.push({
        name: `enforce-pure-contracts-external-${modId}`,
        comment: `Contracts file "${mod.contracts}" must not import external npm packages.`,
        severity: "error",
        from: { path: `^${escContracts}$` },
        to: { dependencyTypes: NPM_DEP_TYPES }
      });
      forbidden.push({
        name: `enforce-pure-contracts-internal-${modId}`,
        comment: `Contracts file "${mod.contracts}" must stay pure and must not import "${modPrefix}/src/".`,
        severity: "error",
        from: { path: `^${escContracts}$` },
        to: { path: `^${escapeRegExp(modPrefix)}/src/` }
      });
    }
  }

  const rootTargetRegex = sourceRoots.length > 0
    ? `^(${sourceRoots.map(escapeRegExp).join("|")})/`
    : targetModulesRegex;

  for (const [rootKey, rootSpec] of Object.entries(graph.roots ?? {})) {
    const rootPrefix = normalizeRelDir(rootSpec.path || rootKey);
    const escRoot = escapeRegExp(rootPrefix);
    const safeRuleKey = rootKey.replace(/[^a-zA-Z0-9_-]+/g, "-");

    if (Array.isArray(rootSpec.allowedInternalDeps) && rootTargetRegex) {
      const allowedRootInternal = [
        `^${escRoot}/`,
        ...rootSpec.allowedInternalDeps.map((depId) => {
          const depEntry = modulesMap[depId]?.entry
            ? normalizeRelDir(modulesMap[depId].entry)
            : `${modulesRoot}/${depId}/${barrelFileName}`;
          return `^${escapeRegExp(depEntry)}$`;
        })
      ];
      forbidden.push({
        name: `enforce-internal-deps-${safeRuleKey}`,
        comment: `${rootKey} may only depend on declared modules: [${rootSpec.allowedInternalDeps.join(", ")}].`,
        severity: "error",
        from: { path: `^${escRoot}/` },
        to: {
          path: rootTargetRegex,
          pathNot: allowedRootInternal
        }
      });
    }

    const allowedRootExt = Array.isArray(rootSpec.allowedExternalDeps) ? rootSpec.allowedExternalDeps : [];
    forbidden.push({
      name: `enforce-vendor-isolation-${safeRuleKey}`,
      comment: `${rootKey} external npm imports are restricted to [${allowedRootExt.join(", ")}].`,
      severity: "error",
      from: { path: `^${escRoot}/` },
      to: allowedRootExt.length > 0
        ? {
            dependencyTypes: NPM_DEP_TYPES,
            pathNot: allowedRootExt.map(
              (pkg) => `(?:^|/)node_modules/${escapeRegExp(pkg)}(?:/|$)`
            )
          }
        : { dependencyTypes: NPM_DEP_TYPES }
    });
  }

  const options = {
    doNotFollow: { path: "node_modules" },
    exclude: { path: excludePaths.length === 1 ? excludePaths[0] : excludePaths },
    moduleSystems: ["es6", "cjs"],
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "browser", "require", "node", "default"],
      extensions
    }
  };

  if (rulesCfg.tsConfig) {
    options.tsConfig = { fileName: rulesCfg.tsConfig };
  }

  return {
    forbidden,
    allowed: [],
    options
  };
}

export async function runDepcruiseCheck({ projectRoot, graph: rawGraph }) {
  const absRoot = path.resolve(projectRoot);
  const layout = resolveLayoutRules(rawGraph);
  const { graph } = layout;
  const existingScanDirs = layout.scanDirs.filter((d) => fs.existsSync(path.join(absRoot, d)));
  const config = buildDepcruiseConfig(graph);
  const moduleMatchers = buildModulePathMatchers(graph);
  const layerBoundaryNames = new Set(layout.forbiddenLayerEdges.map((e) => e.name));

  const depGraphSets = {};
  for (const modId of Object.keys(graph.modules ?? {})) {
    depGraphSets[modId] = new Set();
  }

  if (existingScanDirs.length === 0) {
    return {
      dependencyGraph: Object.fromEntries(Object.keys(depGraphSets).sort().map((k) => [k, []])),
      barrelViolations: [],
      tierViolations: [],
      cycleViolations: [],
      allowlistViolations: [],
      externalDepViolations: [],
      layerBoundaryViolations: [],
      depcruiseViolations: [],
      modulesVisited: 0
    };
  }

  const cruiseResult = await withSerializedCruise(async () => {
    const prevCwd = process.cwd();
    const needsChdir = path.resolve(prevCwd) !== absRoot;
    if (needsChdir) process.chdir(absRoot);
    try {
      return await cruise(existingScanDirs, {
        ...config.options,
        baseDir: absRoot,
        validate: true,
        ruleSet: {
          forbidden: config.forbidden,
          allowed: config.allowed
        }
      });
    } finally {
      if (needsChdir) process.chdir(prevCwd);
    }
  });

  const output = typeof cruiseResult.output === "string"
    ? JSON.parse(cruiseResult.output)
    : cruiseResult.output;

  const modules = Array.isArray(output?.modules) ? output.modules : [];
  const violations = Array.isArray(output?.summary?.violations) ? output.summary.violations : [];

  const tierViolations = [];
  const seenTierPairs = new Set();

  for (const modEntry of modules) {
    const srcMod = extractModuleIdFromPath(modEntry.source, moduleMatchers, layout);
    if (!srcMod || !depGraphSets[srcMod]) continue;
    for (const dep of modEntry.dependencies ?? []) {
      const dstMod = extractModuleIdFromPath(dep.resolved, moduleMatchers, layout);
      if (!dstMod || dstMod === srcMod || !Object.hasOwn(graph.modules, dstMod)) continue;
      depGraphSets[srcMod].add(dstMod);

      if (graph.rules?.strictTierMonotonicity !== false) {
        const srcTier = graph.modules[srcMod].tier;
        const dstTier = graph.modules[dstMod].tier;
        if (dstTier >= srcTier) {
          const pairKey = `${modEntry.source}=>${dstMod}`;
          if (!seenTierPairs.has(pairKey)) {
            seenTierPairs.add(pairKey);
            tierViolations.push({
              file: toPosixPath(modEntry.source),
              fromModule: srcMod,
              fromTier: srcTier,
              toModule: dstMod,
              toTier: dstTier
            });
          }
        }
      }
    }
  }

  const barrelViolations = [];
  const cycleViolations = [];
  const allowlistViolations = [];
  const externalDepViolations = [];
  const layerBoundaryViolations = [];
  const depcruiseViolations = [];

  for (const v of violations) {
    const ruleName = v.rule?.name || "unknown";
    const severity = v.rule?.severity || "error";
    if (severity === "ignore" || severity === "info") continue;

    const fromPath = toPosixPath(v.from || "");
    const toPath = toPosixPath(v.to || "");

    if (
      ruleName === "no-cross-module-bypass-barrel" ||
      ruleName.startsWith("no-cross-module-bypass-barrel--") ||
      ruleName === "no-external-bypass-barrel"
    ) {
      const targetModule = extractModuleIdFromPath(toPath, moduleMatchers, layout) || toPath;
      barrelViolations.push({
        file: fromPath,
        specifier: toPath,
        targetModule,
        rule: ruleName
      });
    } else if (ruleName === "no-circular") {
      const cycleNodes = Array.isArray(v.cycle)
        ? [fromPath, ...v.cycle.map((c) => toPosixPath(c.name ?? c))]
        : [fromPath, toPath];
      cycleViolations.push(cycleNodes);
    } else if (layerBoundaryNames.has(ruleName)) {
      layerBoundaryViolations.push({
        file: fromPath,
        target: toPath,
        rule: ruleName
      });
    } else if (
      ruleName.startsWith("enforce-internal-deps-") ||
      ruleName.startsWith("enforce-pure-contracts-internal-") ||
      ruleName === "no-non-modules-in-source-root"
    ) {
      allowlistViolations.push({
        file: fromPath,
        fromModule: extractModuleIdFromPath(fromPath, moduleMatchers, layout) || fromPath,
        to: toPath,
        toModule: extractModuleIdFromPath(toPath, moduleMatchers, layout),
        rule: ruleName
      });
    } else if (
      ruleName.startsWith("enforce-vendor-isolation-") ||
      ruleName.startsWith("enforce-vendor-adapters-only-") ||
      ruleName.startsWith("enforce-pure-contracts-external-") ||
      ruleName === "not-to-dev-dep-from-runtime" ||
      ruleName === "no-node-core-from-runtime" ||
      ruleName === "no-node-core-from-browser-runtime" ||
      ruleName === "no-non-package-json"
    ) {
      const bareModuleHint = v.unresolvedTo ?? (!toPath.includes("node_modules/") && !toPath.includes("/") ? toPath : undefined);
      externalDepViolations.push({
        file: fromPath,
        module: extractModuleIdFromPath(fromPath, moduleMatchers, layout) || fromPath,
        packageName: extractNpmPackageName({ resolved: toPath, module: bareModuleHint }),
        resolved: toPath,
        dependencyTypes: v.dependencyTypes ?? [],
        rule: ruleName
      });
    } else {
      depcruiseViolations.push({
        rule: ruleName,
        severity,
        from: fromPath,
        to: toPath,
        type: v.type ?? "dependency"
      });
    }
  }

  const dependencyGraph = Object.fromEntries(
    Object.keys(depGraphSets)
      .sort()
      .map((k) => [k, Array.from(depGraphSets[k]).sort()])
  );

  return {
    dependencyGraph,
    barrelViolations,
    tierViolations,
    cycleViolations,
    allowlistViolations,
    externalDepViolations,
    layerBoundaryViolations,
    depcruiseViolations,
    modulesVisited: modules.length
  };
}
