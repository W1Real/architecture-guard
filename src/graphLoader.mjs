import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_GRAPH_SEARCH_PATHS,
  DEFAULT_LOCAL_GRAPH_SEARCH_PATHS,
  isSafeObjectKey,
  normalizeArchitectureGraph,
  validateArchitectureGraph
} from "./contracts.mjs";

function deepMerge(base, override) {
  const out = { ...base };
  for (const [k, v] of Object.entries(override ?? {})) {
    if (!isSafeObjectKey(k)) continue;
    if (
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      out[k] &&
      typeof out[k] === "object" &&
      !Array.isArray(out[k])
    ) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function resolveSearchList(projectRoot, candidates) {
  return candidates.map((p) => path.resolve(projectRoot, p));
}

export function loadArchitectureGraph({
  projectRoot = process.cwd(),
  graphPath = null,
  localGraphPath = null,
  searchPaths = DEFAULT_GRAPH_SEARCH_PATHS,
  localSearchPaths = DEFAULT_LOCAL_GRAPH_SEARCH_PATHS
} = {}) {
  const absRoot = path.resolve(projectRoot);
  const candidatePaths = resolveSearchList(
    absRoot,
    Array.isArray(searchPaths) && searchPaths.length > 0 ? searchPaths : DEFAULT_GRAPH_SEARCH_PATHS
  );

  const resolvedDefault = graphPath
    ? path.resolve(absRoot, graphPath)
    : (candidatePaths.find((p) => fs.existsSync(p)) ?? candidatePaths[0]);

  if (!fs.existsSync(resolvedDefault)) {
    throw new Error(`Architecture graph file not found: ${resolvedDefault}`);
  }

  let graph = JSON.parse(fs.readFileSync(resolvedDefault, "utf-8"));
  let resolvedLocal = null;

  if (localGraphPath !== false) {
    if (typeof localGraphPath === "string" && localGraphPath.length > 0) {
      const explicitLocal = path.resolve(absRoot, localGraphPath);
      if (fs.existsSync(explicitLocal)) {
        resolvedLocal = explicitLocal;
      }
    } else if (!graphPath) {
      const localCandidates = resolveSearchList(
        absRoot,
        Array.isArray(localSearchPaths) && localSearchPaths.length > 0
          ? localSearchPaths
          : DEFAULT_LOCAL_GRAPH_SEARCH_PATHS
      );
      resolvedLocal = localCandidates.find((p) => fs.existsSync(p)) ?? null;
    } else {
      const parsed = path.parse(resolvedDefault);
      const siblingLocal = path.join(parsed.dir, `${parsed.name}.local${parsed.ext || ".json"}`);
      if (fs.existsSync(siblingLocal)) {
        resolvedLocal = siblingLocal;
      }
    }

    if (resolvedLocal) {
      const localOverride = JSON.parse(fs.readFileSync(resolvedLocal, "utf-8"));
      graph = deepMerge(graph, localOverride);
    }
  }

  const schemaErrors = validateArchitectureGraph(graph);
  if (schemaErrors.length > 0) {
    throw new Error(`Invalid architecture.graph.json:\n- ${schemaErrors.join("\n- ")}`);
  }

  return {
    graph: normalizeArchitectureGraph(graph),
    graphPath: resolvedDefault,
    localGraphPath: resolvedLocal
  };
}
