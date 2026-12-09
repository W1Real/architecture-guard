import fs from "node:fs";
import path from "node:path";
import { Lang, parse } from "@ast-grep/napi";
import {
  escapeRegExp,
  normalizeArchitectureGraph,
  normalizeRelDir,
  resolvePresetName,
  toPosixPath
} from "../contracts.mjs";
import { BROWSER_UI_PRESET, getCapabilityPreset } from "../presets/index.mjs";

const CODE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"]);
const DEFAULT_REEXPORT_EXTENSIONS = [".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"];

function resolveAstLang(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return Lang.TypeScript ?? Lang.JavaScript;
  if (ext === ".tsx" || ext === ".jsx") return Lang.Tsx ?? Lang.JavaScript;
  return Lang.JavaScript;
}

function resolveReexportTarget(baseDir, spec, extensions = DEFAULT_REEXPORT_EXTENSIONS) {
  const raw = path.resolve(baseDir, spec);
  const codeExts = extensions.filter((e) => CODE_EXTENSIONS.has(String(e).toLowerCase()));
  const exts = codeExts.length > 0 ? codeExts : DEFAULT_REEXPORT_EXTENSIONS;
  const candidates = [
    raw,
    ...exts.map((e) => `${raw}${e}`),
    ...exts.map((e) => path.join(raw, `index${e}`))
  ];
  return candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile()) ?? null;
}

function unquoteString(raw) {
  const s = String(raw || "").trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith("`") && s.endsWith("`"))
  ) {
    return s.slice(1, -1);
  }
  return null;
}

function isFormalParam(node) {
  let cur = node?.parent();
  while (cur) {
    const k = cur.kind();
    if (k === "formal_parameters") return true;
    if (
      k === "statement_block" ||
      k === "function_declaration" ||
      k === "function_expression" ||
      k === "arrow_function" ||
      k === "method_definition" ||
      k === "program"
    ) {
      return false;
    }
    cur = cur.parent();
  }
  return false;
}

function isNonReferenceIdentifier(node) {
  const parent = node?.parent();
  if (!parent) return false;
  const pk = parent.kind();
  return (
    pk === "import_specifier" ||
    pk === "namespace_import" ||
    pk === "import_clause" ||
    pk === "export_specifier" ||
    pk === "labeled_statement" ||
    pk === "property_identifier"
  );
}

function locOf(node) {
  const rng = node.range();
  return {
    line: rng.start.line + 1,
    column: rng.start.column + 1
  };
}

function addUniqueViolation(list, seenSet, item) {
  const key = `${item.file}:${item.line}:${item.column}:${item.rule}:${item.snippet}`;
  if (seenSet.has(key)) return;
  seenSet.add(key);
  list.push(item);
}

function collectPatternNames(node, out) {
  if (!node) return;
  const k = node.kind();
  if (k === "identifier" || k === "shorthand_property_identifier_pattern") {
    out.add(node.text());
    return;
  }
  if (k === "pair_pattern") {
    collectPatternNames(node.field("value"), out);
    return;
  }
  if (k === "assignment_pattern") {
    collectPatternNames(node.field("left"), out);
    return;
  }
  if (k === "rest_pattern") {
    for (const ch of node.namedChildren()) collectPatternNames(ch, out);
    return;
  }
  for (const ch of node.namedChildren()) {
    collectPatternNames(ch, out);
  }
}

function hasShadowedLocalBinding(idNode, name) {
  let cur = idNode?.parent();
  while (cur) {
    const k = cur.kind();
    if (
      k === "statement_block" ||
      k === "function_declaration" ||
      k === "generator_function_declaration" ||
      k === "function_expression" ||
      k === "arrow_function" ||
      k === "method_definition" ||
      k === "program"
    ) {
      const params = cur.field?.("parameters") ?? cur.children().find((c) => c.kind() === "formal_parameters");
      if (params) {
        const paramNames = new Set();
        collectPatternNames(params, paramNames);
        if (paramNames.has(name)) return true;
      }

      if (k === "statement_block" || k === "program") {
        for (const stmt of cur.namedChildren()) {
          const sk = stmt.kind();
          if (sk === "lexical_declaration" || sk === "variable_declaration") {
            for (const decl of stmt.namedChildren()) {
              if (decl.kind() !== "variable_declarator") continue;
              const rhs = decl.field("value")?.text() || "";
              if (/^(?:window|globalThis|self)(?:\.|$)/.test(rhs)) continue;
              const bound = new Set();
              collectPatternNames(decl.field("name"), bound);
              if (bound.has(name)) return true;
            }
          } else if (
            (sk === "function_declaration" ||
              sk === "generator_function_declaration" ||
              sk === "class_declaration") &&
            stmt.field("name")?.text() === name
          ) {
            return true;
          }
        }
      }
    }
    cur = cur.parent();
  }
  return false;
}

export function extractExportsFromCode(code, filePath = null, visited = new Set(), extensions = DEFAULT_REEXPORT_EXTENSIONS) {
  const exports = new Set();
  const root = parse(resolveAstLang(filePath), code).root();
  const exportStmts = root.findAll({ rule: { kind: "export_statement" } });

  for (const stmt of exportStmts) {
    const children = stmt.children();
    const clause = children.find((c) => c.kind() === "export_clause");
    const nsExport = children.find((c) => c.kind() === "namespace_export");
    const sourceNode = stmt.field("source");
    const declNode = stmt.field("declaration");
    const isDefault = children.some((c) => c.kind() === "default" || c.text() === "default");

    if (clause) {
      for (const spec of clause.namedChildren()) {
        if (spec.kind() !== "export_specifier") continue;
        const alias = spec.field("alias");
        const name = spec.field("name");
        const raw = (alias ?? name)?.text() ?? "";
        const clean = unquoteString(raw) ?? raw;
        if (clean) exports.add(clean);
      }
      continue;
    }

    if (nsExport) {
      const idNode = nsExport.namedChildren().find((c) => c.kind() === "identifier");
      if (idNode) exports.add(idNode.text());
      continue;
    }

    if (sourceNode && filePath) {
      const spec = unquoteString(sourceNode.text());
      if (spec && spec.startsWith(".")) {
        const target = resolveReexportTarget(path.dirname(filePath), spec, extensions);
        if (target) {
          for (const sym of extractModuleExports(target, visited, extensions)) {
            exports.add(sym);
          }
        }
      }
      continue;
    }

    if (isDefault) {
      exports.add("default");
      continue;
    }

    if (declNode) {
      const dk = declNode.kind();
      if (
        dk === "function_declaration" ||
        dk === "generator_function_declaration" ||
        dk === "class_declaration" ||
        dk === "abstract_class_declaration" ||
        dk === "type_alias_declaration" ||
        dk === "interface_declaration" ||
        dk === "enum_declaration"
      ) {
        const nameNode = declNode.field("name");
        if (nameNode) exports.add(nameNode.text());
      } else if (dk === "ambient_declaration") {
        const inner = declNode.namedChildren().find((c) => c.field?.("name"));
        const nameNode = inner?.field?.("name");
        if (nameNode) exports.add(nameNode.text());
      } else if (dk === "lexical_declaration" || dk === "variable_declaration") {
        for (const ch of declNode.namedChildren()) {
          if (ch.kind() !== "variable_declarator") continue;
          collectPatternNames(ch.field("name"), exports);
        }
      }
      continue;
    }
  }

  return exports;
}

export function extractModuleExports(absEntryPath, visited = new Set(), extensions = DEFAULT_REEXPORT_EXTENSIONS) {
  const resolved = path.resolve(absEntryPath);
  if (visited.has(resolved) || !fs.existsSync(resolved)) {
    return new Set();
  }
  visited.add(resolved);
  const code = fs.readFileSync(resolved, "utf-8");
  return extractExportsFromCode(code, resolved, visited, extensions);
}

function compileTargetRegexes(patterns) {
  const list = Array.isArray(patterns) ? patterns : [];
  const compiled = [];
  for (const pat of list) {
    if (!pat) continue;
    compiled.push(pat instanceof RegExp ? pat : new RegExp(pat));
  }
  return compiled;
}

export function auditSourceWithTreeSitter({
  code,
  relPath,
  moduleName,
  capabilities = [],
  globalForbiddenApis = [],
  capabilityPreset = "browser-ui",
  enableBrowserCapabilities,
  customCapabilityGlobals = {},
  customCapabilityImports = {},
  globalListenerTargetPatterns = null
}) {
  const capSet = new Set(capabilities);
  const forbiddenSet = new Set(globalForbiddenApis);
  const root = parse(resolveAstLang(relPath), code).root();

  const resolvedPreset = enableBrowserCapabilities === false
    ? null
    : (enableBrowserCapabilities === true
        ? BROWSER_UI_PRESET
        : getCapabilityPreset(capabilityPreset));

  const forbiddenApiViolations = [];
  const ambientCapabilityViolations = [];
  const seen = new Set();

  if (forbiddenSet.size > 0) {
    const escaped = Array.from(forbiddenSet).map(escapeRegExp);
    const regex = `^(${escaped.join("|")})$`;

    const idNodes = root.findAll({
      rule: {
        any: [
          { kind: "identifier", regex },
          { kind: "property_identifier", regex },
          { kind: "shorthand_property_identifier_pattern", regex }
        ]
      }
    });

    for (const node of idNodes) {
      const apiName = node.text();
      if (!forbiddenSet.has(apiName)) continue;
      const { line, column } = locOf(node);
      addUniqueViolation(forbiddenApiViolations, seen, {
        file: relPath,
        module: moduleName,
        api: apiName,
        rule: `forbidden-api-${apiName}`,
        line,
        column,
        snippet: node.parent()?.text() || apiName
      });
    }

    for (const apiName of forbiddenSet) {
      const subMatches = [
        ...root.findAll(`$OBJ["${apiName}"]`),
        ...root.findAll(`$OBJ['${apiName}']`)
      ];
      for (const node of subMatches) {
        const { line, column } = locOf(node);
        addUniqueViolation(forbiddenApiViolations, seen, {
          file: relPath,
          module: moduleName,
          api: apiName,
          rule: `forbidden-api-${apiName}`,
          line,
          column,
          snippet: node.text()
        });
      }
    }
  }

  const globalToCapabilities = new Map();
  const registerGlobalsMap = (sourceMap) => {
    for (const [capName, globalsList] of Object.entries(sourceMap ?? {})) {
      for (const g of globalsList ?? []) {
        const key = String(g);
        if (!globalToCapabilities.has(key)) globalToCapabilities.set(key, new Set());
        globalToCapabilities.get(key).add(capName);
      }
    }
  };
  if (resolvedPreset) registerGlobalsMap(resolvedPreset.capabilityGlobals);
  registerGlobalsMap(customCapabilityGlobals);

  const checkGlobalIdentifier = (name, line, column, snippet) => {
    const caps = globalToCapabilities.get(name);
    if (!caps) return;
    for (const cap of caps) {
      if (!capSet.has(cap)) {
        addUniqueViolation(ambientCapabilityViolations, seen, {
          file: relPath,
          module: moduleName,
          capability: cap,
          rule: `missing-capability-${cap}`,
          line,
          column,
          snippet
        });
      }
    }
  };

  if (globalToCapabilities.size > 0) {
    const allIdentifiers = root.findAll({ rule: { kind: "identifier" } });
    for (const idNode of allIdentifiers) {
      const name = idNode.text();
      if (!globalToCapabilities.has(name)) continue;
      if (isFormalParam(idNode) || isNonReferenceIdentifier(idNode)) continue;

      const parent = idNode.parent();
      if (parent?.kind() === "variable_declarator" && parent.field("name")?.text() === name) {
        const rhs = parent.field("value")?.text() || "";
        if (!/^(?:window|globalThis|self)(?:\.|$)/.test(rhs)) continue;
      } else if (hasShadowedLocalBinding(idNode, name)) {
        continue;
      }

      const { line, column } = locOf(idNode);
      checkGlobalIdentifier(name, line, column, parent?.text() || name);
    }

    const globalMemberAccesses = root.findAll({
      rule: {
        any: [
          { pattern: "globalThis.$PROP" },
          { pattern: "globalThis?.$PROP" },
          { pattern: "window.$PROP" },
          { pattern: "window?.$PROP" },
          { pattern: "self.$PROP" },
          { pattern: "self?.$PROP" }
        ]
      }
    });

    for (const node of globalMemberAccesses) {
      const prop = node.getMatch("PROP")?.text() || "";
      if (!prop) continue;
      const { line, column } = locOf(node);
      checkGlobalIdentifier(prop, line, column, node.text());
    }

    const destructures = [
      ...root.findAll("const $PAT = globalThis"),
      ...root.findAll("const $PAT = window"),
      ...root.findAll("const $PAT = self"),
      ...root.findAll("let $PAT = globalThis"),
      ...root.findAll("let $PAT = window"),
      ...root.findAll("let $PAT = self")
    ];
    for (const node of destructures) {
      const pat = node.getMatch("PAT");
      if (!pat || pat.kind() !== "object_pattern") continue;
      const names = new Set();
      for (const child of pat.namedChildren()) {
        if (child.kind() === "shorthand_property_identifier_pattern") {
          names.add(child.text());
        } else if (child.kind() === "pair_pattern") {
          const keyNode = child.field("key");
          if (keyNode) names.add(keyNode.text());
        }
      }
      const { line, column } = locOf(node);
      for (const n of names) {
        checkGlobalIdentifier(n, line, column, node.text());
      }
    }
  }

  const importToCapabilities = new Map();
  const registerImportsMap = (sourceMap) => {
    for (const [capName, modsList] of Object.entries(sourceMap ?? {})) {
      for (const modSpec of modsList ?? []) {
        const key = String(modSpec);
        if (!importToCapabilities.has(key)) importToCapabilities.set(key, new Set());
        importToCapabilities.get(key).add(capName);
      }
    }
  };
  if (resolvedPreset) registerImportsMap(resolvedPreset.capabilityImports);
  registerImportsMap(customCapabilityImports);

  if (importToCapabilities.size > 0) {
    const checkImportSpec = (spec, node) => {
      const caps = importToCapabilities.get(spec);
      if (!caps) return;
      const { line, column } = locOf(node);
      for (const cap of caps) {
        if (!capSet.has(cap)) {
          addUniqueViolation(ambientCapabilityViolations, seen, {
            file: relPath,
            module: moduleName,
            capability: cap,
            rule: `missing-capability-${cap}`,
            line,
            column,
            snippet: node.text()
          });
        }
      }
    };

    for (const imp of root.findAll({ rule: { kind: "import_statement" } })) {
      const src = imp.field("source");
      const spec = src ? unquoteString(src.text()) : null;
      if (spec) checkImportSpec(spec, imp);
    }

    for (const exp of root.findAll({ rule: { kind: "export_statement" } })) {
      const src = exp.field("source");
      const spec = src ? unquoteString(src.text()) : null;
      if (spec) checkImportSpec(spec, exp);
    }

    for (const reqCall of root.findAll("require($MOD)")) {
      const modNode = reqCall.getMatch("MOD");
      const spec = modNode ? unquoteString(modNode.text()) : null;
      if (spec) checkImportSpec(spec, reqCall);
    }

    for (const dynImp of root.findAll("import($MOD)")) {
      const modNode = dynImp.getMatch("MOD");
      const spec = modNode ? unquoteString(modNode.text()) : null;
      if (spec) checkImportSpec(spec, dynImp);
    }
  }

  const targetRegexes = compileTargetRegexes(
    globalListenerTargetPatterns ?? resolvedPreset?.globalListenerTargetPatterns ?? []
  );

  if (targetRegexes.length > 0 && resolvedPreset) {
    const matchesGlobalTarget = (text) => targetRegexes.some((re) => re.test(text));
    const eventRules = resolvedPreset.eventCapabilityRules ?? [];
    const defaultCap = resolvedPreset.defaultGlobalListenerCapability ?? null;

    const listenerCalls = [
      ...root.findAll("$TARGET.addEventListener($EVENT, $$$ARGS)"),
      ...root.findAll("$TARGET?.addEventListener($EVENT, $$$ARGS)")
    ];
    for (const callNode of listenerCalls) {
      const targetText = callNode.getMatch("TARGET")?.text() || "";
      if (!matchesGlobalTarget(targetText)) continue;
      const evRaw = callNode.getMatch("EVENT")?.text() || "";
      const evName = unquoteString(evRaw);
      const { line, column } = locOf(callNode);

      let matchedRule = null;
      if (evName) {
        matchedRule = eventRules.find((r) => r.events.includes(evName)) ?? null;
      }

      if (matchedRule) {
        const hasRequired = matchedRule.requiredAny.some((cap) => capSet.has(cap));
        if (!hasRequired) {
          addUniqueViolation(ambientCapabilityViolations, seen, {
            file: relPath,
            module: moduleName,
            capability: matchedRule.requiredAny[0],
            rule: matchedRule.rule,
            line,
            column,
            snippet: callNode.text()
          });
        }
        continue;
      }

      if (defaultCap && !capSet.has(defaultCap)) {
        addUniqueViolation(ambientCapabilityViolations, seen, {
          file: relPath,
          module: moduleName,
          capability: defaultCap,
          rule: `missing-capability-${defaultCap}`,
          line,
          column,
          snippet: callNode.text()
        });
      }
    }

    for (const propRule of resolvedPreset.onPropertyCapabilityRules ?? []) {
      const assignments = root.findAll(`$TARGET.${propRule.property} = $HANDLER`);
      for (const node of assignments) {
        const targetText = node.getMatch("TARGET")?.text() || "";
        if (!matchesGlobalTarget(targetText)) continue;
        if (!capSet.has(propRule.capability)) {
          const { line, column } = locOf(node);
          addUniqueViolation(ambientCapabilityViolations, seen, {
            file: relPath,
            module: moduleName,
            capability: propRule.capability,
            rule: `missing-capability-${propRule.capability}`,
            line,
            column,
            snippet: node.text()
          });
        }
      }
    }
  }

  return {
    forbiddenApiViolations,
    ambientCapabilityViolations
  };
}

function compileExcludeRegexes(excludePaths) {
  const list = Array.isArray(excludePaths)
    ? excludePaths
    : typeof excludePaths === "string"
      ? [excludePaths]
      : ["^(dist|log|tmp|coverage)/"];
  return list.filter(Boolean).map((p) => (p instanceof RegExp ? p : new RegExp(p)));
}

function walkCodeFiles(dir, allowedCodeExts, projectRoot, excludeRegexes) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      const relPosix = toPosixPath(path.relative(projectRoot, full));
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
        if (excludeRegexes.some((re) => re.test(`${relPosix}/`) || re.test(relPosix))) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        if (entry.name.endsWith(".d.ts")) continue;
        if (excludeRegexes.some((re) => re.test(relPosix))) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (allowedCodeExts.has(ext)) out.push(full);
      }
    }
  }
  return out.sort();
}

function resolveModuleScopeForFile(relPath, graph) {
  const posix = toPosixPath(relPath);
  const enforcePureContracts = graph.rules?.enforcePureContracts === true;
  for (const [modId, mod] of Object.entries(graph.modules ?? {})) {
    const modPrefix = normalizeRelDir(mod.path) + "/";
    if (posix.startsWith(modPrefix)) {
      const isContractsFile = enforcePureContracts && mod.contracts && posix === normalizeRelDir(mod.contracts);
      return {
        moduleName: modId,
        capabilities: isContractsFile ? [] : (mod.ambientCapabilities ?? [])
      };
    }
  }
  for (const [rootId, rootSpec] of Object.entries(graph.roots ?? {})) {
    const rootPrefix = normalizeRelDir(rootSpec.path) + "/";
    if (posix.startsWith(rootPrefix)) {
      return {
        moduleName: rootId,
        capabilities: rootSpec.ambientCapabilities ?? []
      };
    }
  }
  return null;
}

export function runTreeSitterChecks({ projectRoot, graph: rawGraph }) {
  const graph = normalizeArchitectureGraph(rawGraph);
  const absRoot = path.resolve(projectRoot);
  const globalForbiddenApis = Array.isArray(graph.rules?.globalForbiddenApis)
    ? graph.rules.globalForbiddenApis
    : [];
  const capabilityPreset = resolvePresetName(graph);
  const customCapabilityGlobals = graph.rules?.customCapabilityGlobals ?? {};
  const customCapabilityImports = graph.rules?.customCapabilityImports ?? {};
  const globalListenerTargetPatterns = graph.rules?.globalListenerTargetPatterns ?? null;
  const excludeRegexes = compileExcludeRegexes(graph.rules?.excludePaths);

  const rawExtensions = Array.isArray(graph.rules?.extensions) && graph.rules.extensions.length > 0
    ? graph.rules.extensions
    : DEFAULT_REEXPORT_EXTENSIONS;
  const configuredCodeExts = rawExtensions.filter((ext) => CODE_EXTENSIONS.has(String(ext).toLowerCase()));
  const allowedCodeExts = configuredCodeExts.length > 0 ? new Set(configuredCodeExts) : CODE_EXTENSIONS;
  const reexportExts = configuredCodeExts.length > 0 ? configuredCodeExts : DEFAULT_REEXPORT_EXTENSIONS;

  const forbiddenApiViolations = [];
  const ambientCapabilityViolations = [];
  const moduleExports = {};

  for (const [modId, mod] of Object.entries(graph.modules ?? {})) {
    const entryAbs = path.join(absRoot, mod.entry);
    moduleExports[modId] = fs.existsSync(entryAbs)
      ? extractModuleExports(entryAbs, new Set(), reexportExts)
      : new Set();
  }

  const modulesRoot = normalizeRelDir(graph.rules?.modulesRoot || "");
  const sourceRoots = Array.isArray(graph.rules?.sourceRoots) && graph.rules.sourceRoots.length > 0
    ? graph.rules.sourceRoots
    : modulesRoot
      ? [modulesRoot.split("/")[0]].filter(Boolean)
      : [];

  const rawRoots = new Set([
    ...sourceRoots.map((r) => path.resolve(absRoot, r)),
    ...Object.values(graph.modules ?? {}).map((m) => path.resolve(absRoot, m.path)),
    ...Object.values(graph.roots ?? {}).map((r) => path.resolve(absRoot, r.path))
  ]);

  const scannedFiles = new Set();
  for (const rootDir of rawRoots) {
    for (const absFile of walkCodeFiles(rootDir, allowedCodeExts, absRoot, excludeRegexes)) {
      if (scannedFiles.has(absFile)) continue;
      scannedFiles.add(absFile);

      const relPath = toPosixPath(path.relative(absRoot, absFile));
      const scope = resolveModuleScopeForFile(relPath, graph);
      const code = fs.readFileSync(absFile, "utf-8");

      const fileAudit = auditSourceWithTreeSitter({
        code,
        relPath,
        moduleName: scope?.moduleName ?? "unscoped",
        capabilities: scope?.capabilities ?? [],
        globalForbiddenApis,
        capabilityPreset,
        customCapabilityGlobals,
        customCapabilityImports,
        globalListenerTargetPatterns
      });

      forbiddenApiViolations.push(...fileAudit.forbiddenApiViolations);
      if (scope) {
        ambientCapabilityViolations.push(...fileAudit.ambientCapabilityViolations);
      }
    }
  }

  return {
    forbiddenApiViolations,
    ambientCapabilityViolations,
    moduleExports,
    filesScanned: scannedFiles.size
  };
}
