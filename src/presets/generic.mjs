export const GENERIC_PRESET = Object.freeze({
  id: "generic",
  capabilities: Object.freeze(["timers", "network", "storage", "ipc"]),
  capabilityGlobals: Object.freeze({
    timers: Object.freeze(["setTimeout", "clearTimeout", "setInterval", "clearInterval"]),
    network: Object.freeze(["fetch", "WebSocket"]),
    storage: Object.freeze(["localStorage", "sessionStorage", "indexedDB"]),
    ipc: Object.freeze(["BroadcastChannel"])
  }),
  capabilityImports: Object.freeze({}),
  globalListenerTargetPatterns: Object.freeze([]),
  eventCapabilityRules: Object.freeze([]),
  defaultGlobalListenerCapability: null,
  onPropertyCapabilityRules: Object.freeze([])
});
