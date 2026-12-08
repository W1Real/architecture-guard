export const BROWSER_UI_CAPABILITIES = Object.freeze([
  "dom",
  "window-events",
  "global-pointer",
  "fallback-pointer-drag",
  "global-keyboard",
  "iframe-bridge",
  "timers",
  "ipc",
  "storage",
  "network"
]);

export const BROWSER_UI_PRESET = Object.freeze({
  id: "browser-ui",
  capabilities: BROWSER_UI_CAPABILITIES,
  capabilityGlobals: Object.freeze({
    dom: Object.freeze([
      "document",
      "DOMParser",
      "HTMLElement",
      "HTMLInputElement",
      "HTMLTextAreaElement",
      "HTMLSelectElement",
      "HTMLButtonElement",
      "HTMLIFrameElement",
      "DocumentFragment",
      "MouseEvent",
      "KeyboardEvent",
      "PointerEvent",
      "CustomEvent",
      "Blob",
      "FileReader",
      "getComputedStyle"
    ]),
    storage: Object.freeze(["localStorage", "sessionStorage", "indexedDB"]),
    ipc: Object.freeze(["BroadcastChannel"]),
    timers: Object.freeze([
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "requestAnimationFrame",
      "cancelAnimationFrame"
    ]),
    network: Object.freeze(["fetch", "XMLHttpRequest", "WebSocket"])
  }),
  capabilityImports: Object.freeze({}),
  globalListenerTargetPatterns: Object.freeze([
    "^(?:(?:this\\.)?(?:[\\w$]+\\.)*(?:win|targetWin|boundWin|doc)|window|globalThis|self|document)(?:\\.(?:document|defaultView))?$"
  ]),
  eventCapabilityRules: Object.freeze([
    Object.freeze({
      events: Object.freeze(["keydown", "keyup", "keypress"]),
      requiredAny: Object.freeze(["global-keyboard"]),
      rule: "missing-capability-global-keyboard"
    }),
    Object.freeze({
      events: Object.freeze(["pointermove", "pointerup", "pointercancel"]),
      requiredAny: Object.freeze(["global-pointer", "fallback-pointer-drag"]),
      rule: "missing-capability-pointer-drag"
    }),
    Object.freeze({
      events: Object.freeze(["click", "dragend", "drop"]),
      requiredAny: Object.freeze(["global-pointer"]),
      rule: "missing-capability-global-pointer"
    }),
    Object.freeze({
      events: Object.freeze(["storage"]),
      requiredAny: Object.freeze(["ipc"]),
      rule: "missing-capability-ipc"
    })
  ]),
  defaultGlobalListenerCapability: "window-events",
  onPropertyCapabilityRules: Object.freeze([
    Object.freeze({ property: "onkeydown", capability: "global-keyboard" }),
    Object.freeze({ property: "onkeyup", capability: "global-keyboard" }),
    Object.freeze({ property: "onkeypress", capability: "global-keyboard" }),
    Object.freeze({ property: "onpointermove", capability: "global-pointer" })
  ])
});
