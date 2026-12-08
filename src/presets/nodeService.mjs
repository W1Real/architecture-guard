export const NODE_SERVICE_PRESET = Object.freeze({
  id: "node-service",
  capabilities: Object.freeze(["fs", "process", "child-process", "timers", "ipc", "network"]),
  capabilityGlobals: Object.freeze({
    process: Object.freeze(["process"]),
    timers: Object.freeze([
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "setImmediate",
      "clearImmediate"
    ]),
    network: Object.freeze(["fetch", "WebSocket"])
  }),
  capabilityImports: Object.freeze({
    fs: Object.freeze(["fs", "fs/promises", "node:fs", "node:fs/promises"]),
    "child-process": Object.freeze(["child_process", "node:child_process"]),
    process: Object.freeze(["process", "node:process", "os", "node:os"]),
    ipc: Object.freeze(["worker_threads", "node:worker_threads", "cluster", "node:cluster", "dgram", "node:dgram"]),
    network: Object.freeze(["http", "https", "http2", "net", "tls", "node:http", "node:https", "node:http2", "node:net", "node:tls"]),
    timers: Object.freeze(["timers", "timers/promises", "node:timers", "node:timers/promises"])
  }),
  globalListenerTargetPatterns: Object.freeze(["^(?:process|globalThis)$"]),
  eventCapabilityRules: Object.freeze([]),
  defaultGlobalListenerCapability: "process",
  onPropertyCapabilityRules: Object.freeze([])
});
