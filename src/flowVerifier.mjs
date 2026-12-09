import fs from "node:fs";
import path from "node:path";
import { normalizeArchitectureGraph } from "./contracts.mjs";

function extractVerificationPaths(verification) {
  if (!verification) return [];
  if (Array.isArray(verification)) {
    return verification.filter((p) => typeof p === "string");
  }
  if (typeof verification === "object") {
    return Object.values(verification)
      .filter(Array.isArray)
      .flat()
      .filter((p) => typeof p === "string");
  }
  return [];
}

export function verifyArchitectureFlows({ projectRoot, graph, moduleExports, dependencyGraph }) {
  const normGraph = normalizeArchitectureGraph(graph);
  const flowViolations = [];
  const flowSummaries = {};
  const modules = normGraph.modules ?? {};

  if (graph.rules?.verifyDeclaredPorts !== false) {
    for (const [modId, modSpec] of Object.entries(modules)) {
      if (!Array.isArray(modSpec?.ports)) continue;
      const exportsSet = moduleExports[modId] ?? new Set();
      for (const portSym of modSpec.ports) {
        if (!exportsSet.has(portSym)) {
          flowViolations.push({
            flow: `module:${modId}.ports`,
            module: modId,
            symbol: portSym,
            reason: `Declared port "${portSym}" is not exported by "${modSpec.entry}"`
          });
        }
      }
    }
  }

  for (const [flowId, flow] of Object.entries(normGraph.flows ?? {})) {
    const hops = Array.isArray(flow.hops) ? flow.hops : [];
    const verifiedHops = [];

    for (let i = 0; i < hops.length; i++) {
      const hop = hops[i];
      const modId = hop.module;
      const modSpec = modules[modId];
      if (!modSpec) {
        flowViolations.push({
          flow: flowId,
          hopIndex: i,
          module: modId,
          reason: `Unknown module "${modId}" in flow "${flowId}"`
        });
        continue;
      }

      const exportsSet = moduleExports[modId] ?? new Set();
      const syms = hop.symbols ?? (hop.symbol ? [hop.symbol] : []);
      for (const sym of syms) {
        if (!exportsSet.has(sym)) {
          flowViolations.push({
            flow: flowId,
            hopIndex: i,
            module: modId,
            symbol: sym,
            reason: `Symbol "${sym}" is not exported by "${modSpec.entry}"`
          });
        }
      }

      if (i > 0) {
        const prevMod = hops[i - 1].module;
        const rel = hop.relation || "port-bridge";
        const prevDeps = dependencyGraph[prevMod] ?? [];
        const curDeps = dependencyGraph[modId] ?? [];

        if (rel === "this-imports-upstream") {
          if (prevMod !== modId && !prevDeps.includes(modId)) {
            flowViolations.push({
              flow: flowId,
              hopIndex: i,
              from: prevMod,
              to: modId,
              relation: rel,
              reason: `Expected "${prevMod}" to import "${modId}", but dependency edge does not exist`
            });
          }
        } else if (rel === "upstream-imports-this") {
          if (prevMod !== modId && !curDeps.includes(prevMod)) {
            flowViolations.push({
              flow: flowId,
              hopIndex: i,
              from: prevMod,
              to: modId,
              relation: rel,
              reason: `Expected "${modId}" to import "${prevMod}", but dependency edge does not exist`
            });
          }
        } else if (rel === "port-bridge") {
          if (!hop.port) {
            flowViolations.push({
              flow: flowId,
              hopIndex: i,
              module: modId,
              relation: rel,
              reason: `Port-bridge hop "${prevMod} -> ${modId}" must document "port"`
            });
          }
          if (hop.bridgeFile && !fs.existsSync(path.join(projectRoot, hop.bridgeFile))) {
            flowViolations.push({
              flow: flowId,
              hopIndex: i,
              module: modId,
              bridgeFile: hop.bridgeFile,
              reason: `Bridge file "${hop.bridgeFile}" does not exist`
            });
          }
        }
      }

      verifiedHops.push({ module: modId, symbols: syms, role: hop.role ?? null });
    }

    const allTests = extractVerificationPaths(flow.verification);
    for (const relTestPath of allTests) {
      if (!fs.existsSync(path.join(projectRoot, relTestPath))) {
        flowViolations.push({
          flow: flowId,
          testPath: relTestPath,
          reason: `Referenced verification test does not exist: ${relTestPath}`
        });
      }
    }

    flowSummaries[flowId] = {
      summary: flow.summary,
      hops: verifiedHops,
      testsCount: allTests.length
    };
  }

  return {
    flowViolations,
    flows: flowSummaries
  };
}
