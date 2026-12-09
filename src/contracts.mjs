import { BROWSER_UI_CAPABILITIES, BUILTIN_CAPABILITY_PRESETS } from "./presets/index.mjs";

export const VALID_CAPABILITIES = BROWSER_UI_CAPABILITIES;
export { BUILTIN_CAPABILITY_PRESETS };

const BROWSER_EXCLUSIVE_CAPABILITIES = new Set([
  "dom",
  "window-events",
  "global-pointer",
  "fallback-pointer-drag",
  "global-keyboard",
  "iframe-bridge"
]);

export const DEFAULT_GRAPH_SEARCH_PATHS = Object.freeze([
  "architecture.graph.json",
  "config/defaults/architecture.graph.json"
]);

export const DEFAULT_LOCAL_GRAPH_SEARCH_PATHS = Object.freeze([
  "architecture.graph.local.json",
  "config/local/architecture.graph.json"
]);

export const VALID_FLOW_RELATIONS = Object.freeze([
  "root-entry",
  "upstream-imports-this",
  "this-imports-upstream",
  "port-bridge"
]);

export function isSafeObjectKey(key) {
  return key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

export function getEffectiveCapabilities(graph) {
  const catalogKeys =
    graph?.capabilitiesCatalog && typeof graph.capabilitiesCatalog === "object"
      ? Object.keys(graph.capabilitiesCatalog)
      : [];
  const presetName = graph?.rules?.capabilityPreset;
  const presetCaps = presetName && BUILTIN_CAPABILITY_PRESETS[presetName]
    ? BUILTIN_CAPABILITY_PRESETS[presetName]
    : [];
  const customGlobalKeys =
    graph?.rules?.customCapabilityGlobals && typeof graph.rules.customCapabilityGlobals === "object"
      ? Object.keys(graph.rules.customCapabilityGlobals)
      : [];
  const customImportKeys =
    graph?.rules?.customCapabilityImports && typeof graph.rules.customCapabilityImports === "object"
      ? Object.keys(graph.rules.customCapabilityImports)
      : [];

  const merged = new Set([...catalogKeys, ...presetCaps, ...customGlobalKeys, ...customImportKeys]);
  if (merged.size === 0) {
    return new Set(VALID_CAPABILITIES);
  }
  return merged;
}

export function toPosixPath(p) {
  return String(p || "").replace(/\\/g, "/");
}

export function normalizeRelDir(p) {
  return toPosixPath(p).replace(/^\.\//, "").replace(/\/+$/, "");
}

export function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function resolvePresetName(graph) {
  const explicit = graph?.rules?.capabilityPreset;
  if (explicit) return explicit;
  for (const k of Object.keys(graph?.capabilitiesCatalog ?? {})) {
    if (BROWSER_EXCLUSIVE_CAPABILITIES.has(k)) return "browser-ui";
  }
  for (const mod of Object.values(graph?.modules ?? {})) {
    for (const cap of mod?.ambientCapabilities ?? []) {
      if (BROWSER_EXCLUSIVE_CAPABILITIES.has(cap)) return "browser-ui";
    }
  }
  return "generic";
}

function inferModulesRootAndLayout(rawGraph) {
  const rulesCfg = rawGraph?.rules ?? {};
  const tierPrefix = typeof rulesCfg.tierDirPrefix === "string" && rulesCfg.tierDirPrefix
    ? rulesCfg.tierDirPrefix
    : "tier-";
  const explicitRoot = typeof rulesCfg.modulesRoot === "string" ? normalizeRelDir(rulesCfg.modulesRoot) : "";
  const explicitLayout = rulesCfg.moduleLayout === "tiered" || rulesCfg.tierSubdirs === true
    ? "tiered"
    : rulesCfg.moduleLayout === "flat"
      ? "flat"
      : null;

  const modPaths = Object.values(rawGraph?.modules ?? {})
    .map((m) => (typeof m?.path === "string" ? normalizeRelDir(m.path) : ""))
    .filter(Boolean);

  let modulesRoot = explicitRoot;
  if (!modulesRoot && modPaths.length > 0) {
    const tierParentRe = new RegExp(`^(.+)/${escapeRegExp(tierPrefix)}\\d+/[^/]+$`);
    const tierBases = Array.from(
      new Set(
        modPaths
          .map((p) => p.match(tierParentRe)?.[1] ?? "")
          .filter(Boolean)
      )
    );
    if (tierBases.length === 1) {
      modulesRoot = tierBases[0];
    } else {
      const parents = Array.from(
        new Set(
          modPaths.map((p) => {
            const idx = p.lastIndexOf("/");
            return idx === -1 ? "" : p.slice(0, idx);
          })
        )
      );
      if (parents.length === 1 && parents[0]) {
        modulesRoot = parents[0];
      }
    }
  }
  if (!modulesRoot) modulesRoot = "src/libs";

  let moduleLayout = explicitLayout;
  if (!moduleLayout) {
    const tieredRe = new RegExp(`^${escapeRegExp(modulesRoot)}/${escapeRegExp(tierPrefix)}\\d+/[^/]+$`);
    moduleLayout = modPaths.some((p) => tieredRe.test(p)) ? "tiered" : "flat";
  }

  return { modulesRoot, moduleLayout, tierDirPrefix: tierPrefix };
}

export function resolveModuleLayout(graph) {
  return inferModulesRootAndLayout(graph);
}

export function normalizeArchitectureGraph(rawGraph) {
  if (!rawGraph || typeof rawGraph !== "object" || Array.isArray(rawGraph)) {
    return rawGraph;
  }

  const rulesCfg =
    rawGraph.rules && typeof rawGraph.rules === "object" && !Array.isArray(rawGraph.rules)
      ? { ...rawGraph.rules }
      : {};
  const { modulesRoot, moduleLayout, tierDirPrefix } = inferModulesRootAndLayout(rawGraph);
  const barrelFileName =
    typeof rulesCfg.barrelFileName === "string" && rulesCfg.barrelFileName
      ? rulesCfg.barrelFileName
      : "index.js";
  const contractsFileName =
    typeof rulesCfg.contractsFileName === "string" && rulesCfg.contractsFileName
      ? rulesCfg.contractsFileName
      : "contracts.js";
  const requireContracts = rulesCfg.requireContractsFile !== false;

  const normalizedModules = {};
  if (rawGraph.modules && typeof rawGraph.modules === "object" && !Array.isArray(rawGraph.modules)) {
    for (const [modId, mod] of Object.entries(rawGraph.modules)) {
      if (!mod || typeof mod !== "object" || Array.isArray(mod)) {
        normalizedModules[modId] = mod;
        continue;
      }

      let modPath = mod.path;
      if (modPath === undefined) {
        if (moduleLayout === "tiered" && Number.isInteger(mod.tier) && mod.tier >= 0) {
          modPath = `${modulesRoot}/${tierDirPrefix}${mod.tier}/${modId}`;
        } else {
          modPath = `${modulesRoot}/${modId}`;
        }
      } else if (typeof modPath === "string" && modPath) {
        modPath = normalizeRelDir(modPath);
      }

      const modEntry =
        mod.entry === undefined && typeof modPath === "string" && modPath
          ? `${modPath}/${barrelFileName}`
          : typeof mod.entry === "string"
            ? normalizeRelDir(mod.entry)
            : mod.entry;

      const modContracts =
        mod.contracts === undefined && requireContracts && typeof modPath === "string" && modPath
          ? `${modPath}/${contractsFileName}`
          : typeof mod.contracts === "string"
            ? normalizeRelDir(mod.contracts)
            : mod.contracts;

      normalizedModules[modId] = {
        ...mod,
        path: modPath,
        entry: modEntry,
        ...(modContracts !== undefined ? { contracts: modContracts } : {}),
        allowedInternalDeps: mod.allowedInternalDeps === undefined ? [] : mod.allowedInternalDeps,
        allowedExternalDeps: mod.allowedExternalDeps === undefined ? [] : mod.allowedExternalDeps,
        ambientCapabilities: mod.ambientCapabilities === undefined ? [] : mod.ambientCapabilities
      };
    }
  }

  return {
    ...rawGraph,
    rules: {
      ...rulesCfg,
      modulesRoot,
      moduleLayout,
      tierDirPrefix
    },
    modules: normalizedModules,
    flows: rawGraph.flows === undefined ? {} : rawGraph.flows
  };
}

export function detectGraphCycles(adjMap) {
  const cycles = [];
  const state = new Map();
  const stack = [];

  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    const nexts = adjMap[node] ?? [];
    for (const nxt of nexts) {
      const st = state.get(nxt) ?? 0;
      if (st === 1) {
        const idx = stack.indexOf(nxt);
        cycles.push([...stack.slice(idx), nxt]);
      } else if (st === 0 && Object.hasOwn(adjMap, nxt)) {
        dfs(nxt);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const node of Object.keys(adjMap).sort()) {
    if ((state.get(node) ?? 0) === 0) dfs(node);
  }
  return cycles;
}

function validateStringArray(val, fieldLabel, errors) {
  if (val === undefined) return;
  if (!Array.isArray(val) || val.some((x) => typeof x !== "string")) {
    errors.push(`${fieldLabel} must be an array of strings`);
  }
}

export function validateArchitectureGraph(graph) {
  const errors = [];
  if (!graph || typeof graph !== "object" || Array.isArray(graph)) {
    return ["architecture.graph.json must be a JSON object"];
  }
  if (graph.version !== 1) {
    errors.push(`Unsupported architecture.graph.json version "${graph.version}" (expected 1)`);
  }
  if (!graph.modules || typeof graph.modules !== "object" || Array.isArray(graph.modules)) {
    errors.push('architecture.graph.json missing "modules" object');
    return errors;
  }

  if (graph.rules !== undefined) {
    if (!graph.rules || typeof graph.rules !== "object" || Array.isArray(graph.rules)) {
      errors.push('architecture.graph.json "rules" must be an object');
    } else {
      const preset = graph.rules.capabilityPreset;
      if (preset !== undefined && preset !== "custom" && !Object.hasOwn(BUILTIN_CAPABILITY_PRESETS, preset)) {
        errors.push(`Unknown rules.capabilityPreset "${preset}"`);
      }
      if (
        graph.rules.moduleLayout !== undefined &&
        graph.rules.moduleLayout !== "flat" &&
        graph.rules.moduleLayout !== "tiered"
      ) {
        errors.push(`Unknown rules.moduleLayout "${graph.rules.moduleLayout}" (expected "flat" or "tiered")`);
      }
      for (const strRule of ["modulesRoot", "tierDirPrefix", "barrelFileName", "contractsFileName", "vendorAdaptersDir", "tsConfig"]) {
        if (graph.rules[strRule] !== undefined && (typeof graph.rules[strRule] !== "string" || !graph.rules[strRule])) {
          errors.push(`rules.${strRule} must be a non-empty string`);
        }
      }
      for (const boolRule of [
        "strictTierMonotonicity",
        "requireContractsFile",
        "forbidUnregisteredModuleDirs",
        "requireBarrelImports",
        "forbidCircular",
        "forbidUnresolvable",
        "forbidUpwardSrcToDemos",
        "forbidUpwardSourceToConsumers",
        "forbidRuntimeDevDeps",
        "forbidRuntimeNodeCore",
        "forbidNonLibsInSrc",
        "strictSourceRootsContainOnlyModulesRoot",
        "requireVendorInAdapters",
        "enforcePureContracts",
        "verifyDeclaredPorts"
      ]) {
        if (graph.rules[boolRule] !== undefined && typeof graph.rules[boolRule] !== "boolean") {
          errors.push(`rules.${boolRule} must be a boolean`);
        }
      }
      validateStringArray(graph.rules.globalForbiddenApis, "rules.globalForbiddenApis", errors);
      validateStringArray(graph.rules.excludePaths, "rules.excludePaths", errors);
      validateStringArray(graph.rules.runtimeExcludePaths, "rules.runtimeExcludePaths", errors);
      validateStringArray(graph.rules.extensions, "rules.extensions", errors);
      validateStringArray(graph.rules.sourceRoots, "rules.sourceRoots", errors);
      validateStringArray(graph.rules.consumerRoots, "rules.consumerRoots", errors);
      validateStringArray(graph.rules.runtimeRoots, "rules.runtimeRoots", errors);
      validateStringArray(graph.rules.scanDirs, "rules.scanDirs", errors);
      validateStringArray(graph.rules.globalListenerTargetPatterns, "rules.globalListenerTargetPatterns", errors);
      if (graph.rules.forbiddenLayerEdges !== undefined) {
        if (!Array.isArray(graph.rules.forbiddenLayerEdges)) {
          errors.push("rules.forbiddenLayerEdges must be an array");
        } else {
          graph.rules.forbiddenLayerEdges.forEach((edge, idx) => {
            if (!edge || typeof edge.name !== "string" || typeof edge.from !== "string" || typeof edge.to !== "string") {
              errors.push(`rules.forbiddenLayerEdges[${idx}] requires string "name", "from", and "to"`);
            }
          });
        }
      }
      for (const mapField of ["customCapabilityGlobals", "customCapabilityImports"]) {
        const obj = graph.rules[mapField];
        if (obj !== undefined) {
          if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
            errors.push(`rules.${mapField} must be an object`);
          } else {
            for (const [cap, items] of Object.entries(obj)) {
              validateStringArray(items, `rules.${mapField}.${cap}`, errors);
            }
          }
        }
      }
    }
  }

  const norm = normalizeArchitectureGraph(graph);
  const validCapSet = getEffectiveCapabilities(norm);
  const strictTierMonotonicity = norm.rules?.strictTierMonotonicity !== false;
  const declaredAdj = {};

  for (const [modId, rawMod] of Object.entries(graph.modules)) {
    if (!rawMod || typeof rawMod !== "object" || Array.isArray(rawMod)) {
      errors.push(`Module "${modId}" must be an object`);
      continue;
    }
    if (!Number.isInteger(rawMod.tier) || rawMod.tier < 0) {
      errors.push(`Module "${modId}" must have non-negative integer "tier"`);
    }
    for (const optStr of ["path", "entry", "contracts"]) {
      if (rawMod[optStr] !== undefined && (typeof rawMod[optStr] !== "string" || !rawMod[optStr])) {
        errors.push(`Module "${modId}" field "${optStr}" must be a non-empty string`);
      }
    }
    if (rawMod.allowedInternalDeps !== undefined && !Array.isArray(rawMod.allowedInternalDeps)) {
      errors.push(`Module "${modId}" field "allowedInternalDeps" must be an array`);
    }
    if (rawMod.allowedExternalDeps !== undefined && !Array.isArray(rawMod.allowedExternalDeps)) {
      errors.push(`Module "${modId}" field "allowedExternalDeps" must be an array`);
    }
    if (rawMod.ambientCapabilities !== undefined && !Array.isArray(rawMod.ambientCapabilities)) {
      errors.push(`Module "${modId}" field "ambientCapabilities" must be an array`);
    }

    const mod = norm.modules[modId];
    if (!Array.isArray(mod.allowedInternalDeps)) {
      declaredAdj[modId] = [];
    } else {
      declaredAdj[modId] = mod.allowedInternalDeps.slice();
      for (const depId of mod.allowedInternalDeps) {
        if (!Object.hasOwn(norm.modules, depId)) {
          errors.push(`Module "${modId}" references unknown internal dep "${depId}"`);
          continue;
        }
        const targetTier = norm.modules[depId].tier;
        if (strictTierMonotonicity && Number.isInteger(mod.tier) && Number.isInteger(targetTier) && targetTier >= mod.tier) {
          errors.push(
            `Graph definition violates strict tier monotonicity: "${modId}" (T${mod.tier}) -> "${depId}" (T${targetTier})`
          );
        }
      }
    }
    if (Array.isArray(mod.ambientCapabilities)) {
      for (const cap of mod.ambientCapabilities) {
        if (!validCapSet.has(cap)) {
          errors.push(`Module "${modId}" declares unknown capability "${cap}"`);
        }
      }
    }
    validateStringArray(rawMod.ports, `Module "${modId}".ports`, errors);
  }

  for (const cycle of detectGraphCycles(declaredAdj)) {
    errors.push(`Declared module graph contains cycle: ${cycle.join(" -> ")}`);
  }

  if (graph.roots !== undefined) {
    if (!graph.roots || typeof graph.roots !== "object" || Array.isArray(graph.roots)) {
      errors.push('architecture.graph.json "roots" must be an object');
    } else {
      for (const [rootId, rootSpec] of Object.entries(graph.roots)) {
        if (!rootSpec || typeof rootSpec !== "object" || Array.isArray(rootSpec)) {
          errors.push(`Root "${rootId}" must be an object`);
          continue;
        }
        if (typeof rootSpec.path !== "string" || !rootSpec.path) {
          errors.push(`Root "${rootId}" missing string "path"`);
        }
        if (rootSpec.allowedInternalDeps !== undefined && rootSpec.allowedInternalDeps !== "*") {
          if (!Array.isArray(rootSpec.allowedInternalDeps)) {
            errors.push(`Root "${rootId}".allowedInternalDeps must be "*" or an array of module IDs`);
          } else {
            for (const depId of rootSpec.allowedInternalDeps) {
              if (!Object.hasOwn(graph.modules, depId)) {
                errors.push(`Root "${rootId}" references unknown internal dep "${depId}"`);
              }
            }
          }
        }
        validateStringArray(rootSpec.allowedExternalDeps, `Root "${rootId}".allowedExternalDeps`, errors);
        if (rootSpec.ambientCapabilities !== undefined) {
          if (!Array.isArray(rootSpec.ambientCapabilities)) {
            errors.push(`Root "${rootId}".ambientCapabilities must be an array`);
          } else {
            for (const cap of rootSpec.ambientCapabilities) {
              if (!validCapSet.has(cap)) {
                errors.push(`Root "${rootId}" declares unknown capability "${cap}"`);
              }
            }
          }
        }
      }
    }
  }

  if (graph.flows !== undefined) {
    if (!graph.flows || typeof graph.flows !== "object" || Array.isArray(graph.flows)) {
      errors.push('architecture.graph.json "flows" must be an object');
    } else {
      const validRelSet = new Set(VALID_FLOW_RELATIONS);
      for (const [flowId, flow] of Object.entries(graph.flows)) {
      if (!flow || typeof flow !== "object") {
        errors.push(`Flow "${flowId}" must be an object`);
        continue;
      }
      if (typeof flow.summary !== "string" || !flow.summary.trim()) {
        errors.push(`Flow "${flowId}" missing non-empty "summary"`);
      }
      if (!Array.isArray(flow.hops) || flow.hops.length === 0) {
        errors.push(`Flow "${flowId}" must define a non-empty "hops" array`);
      } else {
        flow.hops.forEach((hop, idx) => {
          if (!hop || typeof hop !== "object") {
            errors.push(`Flow "${flowId}" hop[${idx}] must be an object`);
            return;
          }
          if (typeof hop.module !== "string" || !hop.module) {
            errors.push(`Flow "${flowId}" hop[${idx}] missing "module"`);
          }
          const hasSym = typeof hop.symbol === "string" && hop.symbol.length > 0;
          const hasSyms = Array.isArray(hop.symbols) && hop.symbols.length > 0;
          if (!hasSym && !hasSyms) {
            errors.push(`Flow "${flowId}" hop[${idx}] requires "symbol" or "symbols"`);
          }
          if (hop.relation && !validRelSet.has(hop.relation)) {
            errors.push(`Flow "${flowId}" hop[${idx}] has invalid relation "${hop.relation}"`);
          }
        });
      }
    }
    }
  }

  return errors;
}
