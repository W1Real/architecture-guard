# @w1real/architecture-guard

Machine-verifiable architecture guard combining **dependency-cruiser** (Layer A import DAG, barrels, tiers, vendor isolation) with **@ast-grep/napi** Tree-sitter AST checks (ambient capabilities, forbidden globals, barrel export verification) and optional **Layer B flow verification**.

## Quick Start

Minimal `architecture.graph.json` (or `config/defaults/architecture.graph.json`) using convention defaults:

```json
{
  "version": 1,
  "rules": {
    "modulesRoot": "src/modules",
    "moduleLayout": "tiered",
    "capabilityPreset": "node-service",
    "requireVendorInAdapters": true,
    "enforcePureContracts": true
  },
  "modules": {
    "logger": { "tier": 0 },
    "sync": {
      "tier": 1,
      "allowedInternalDeps": ["logger"],
      "ambientCapabilities": ["timers"]
    }
  }
}
```

Run via CLI:

```sh
npx arch-guard --root . --json
```

## Module Layouts

- **`"flat"` (default):** `<modulesRoot>/<module>/` (e.g., `src/libs/logger/`).
- **`"tiered"`:** `<modulesRoot>/tier-<N>/<module>/` (e.g., `src/modules/tier-0/logger/`). Automatically verifies directory tier matches `module.tier` and treats `tier-<N>/` directories as tier containers.

When omitted on a module, `path`, `entry` (`barrelFileName`, default `index.js`), `contracts` (`contractsFileName`, default `contracts.js`), and empty dependency/capability arrays are inferred automatically. Layer B `flows` is optional.

## Presets & Optional Rules

- **Presets (`rules.capabilityPreset`):** `"generic"` (default), `"browser-ui"`, `"node-service"`, `"custom"`.
- **`rules.requireVendorInAdapters` (`false`):** When `true`, external npm dependencies may only be imported inside `<module>/<vendorAdaptersDir>/` (default `src/adapters`).
- **`rules.enforcePureContracts` (`false`):** When `true`, `contracts.*` files cannot import npm packages, module `src/` internals, or use ambient capabilities.

## Programmatic API

```js
import { verifyArchitecture, loadArchitectureGraph } from "@w1real/architecture-guard";

const report = await verifyArchitecture({ projectRoot: process.cwd() });
if (!report.ok) {
  console.error(report.errors);
  process.exitCode = 1;
}
```
