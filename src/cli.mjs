import path from "node:path";
import { verifyArchitecture } from "./verifyArchitecture.mjs";

export function parseCliArgs(argv) {
  const opts = {
    json: false,
    help: false,
    error: null,
    root: null,
    graph: null,
    localGraph: null,
    noLocal: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
      return opts;
    }
    if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--no-local") {
      opts.noLocal = true;
    } else if (arg === "--root") {
      if (!argv[i + 1]) return { ...opts, error: "Missing value for --root" };
      opts.root = argv[++i];
    } else if (arg.startsWith("--root=")) {
      opts.root = arg.slice("--root=".length);
    } else if (arg === "--graph") {
      if (!argv[i + 1]) return { ...opts, error: "Missing value for --graph" };
      opts.graph = argv[++i];
    } else if (arg.startsWith("--graph=")) {
      opts.graph = arg.slice("--graph=".length);
    } else if (arg === "--local-graph") {
      if (!argv[i + 1]) return { ...opts, error: "Missing value for --local-graph" };
      opts.localGraph = argv[++i];
    } else if (arg.startsWith("--local-graph=")) {
      opts.localGraph = arg.slice("--local-graph=".length);
    } else {
      return { ...opts, error: `Unknown argument: ${arg}` };
    }
  }
  return opts;
}

export async function runCli(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv);
  if (args.help) {
    process.stdout.write(
      "Usage: arch-guard [--root <dir>] [--graph <path>] [--local-graph <path> | --no-local] [--json]\n"
    );
    return 0;
  }
  if (args.error) {
    if (args.json) {
      process.stdout.write(JSON.stringify({ ok: false, errors: [args.error] }, null, 2) + "\n");
    } else {
      process.stderr.write(`ERROR: ${args.error}\n`);
    }
    return 2;
  }

  const projectRoot = args.root ? path.resolve(args.root) : process.cwd();
  const localGraphPath = args.noLocal ? false : args.localGraph;

  try {
    const report = await verifyArchitecture({
      projectRoot,
      graphPath: args.graph,
      localGraphPath
    });
    if (args.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else if (report.ok) {
      process.stdout.write(
        `Architecture OK: ${report.stats.modulesCount} modules, ${report.stats.flowsCount} flows, ` +
          `${report.stats.depcruiseModulesVisited} graph modules, ${report.stats.treeSitterFilesScanned} AST files.\n`
      );
    } else {
      for (const err of report.errors) {
        process.stderr.write(`ERROR: ${err}\n`);
      }
    }
    return report.ok ? 0 : 1;
  } catch (err) {
    if (args.json) {
      process.stdout.write(JSON.stringify({ ok: false, errors: [err.message] }, null, 2) + "\n");
    } else {
      process.stderr.write(`ERROR: ${err.stack || err.message}\n`);
    }
    return 1;
  }
}
