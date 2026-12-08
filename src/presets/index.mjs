import { BROWSER_UI_PRESET } from "./browserUi.mjs";
import { GENERIC_PRESET } from "./generic.mjs";
import { NODE_SERVICE_PRESET } from "./nodeService.mjs";

export { BROWSER_UI_PRESET, BROWSER_UI_CAPABILITIES } from "./browserUi.mjs";
export { GENERIC_PRESET } from "./generic.mjs";
export { NODE_SERVICE_PRESET } from "./nodeService.mjs";

export const CAPABILITY_PRESETS = Object.freeze({
  "browser-ui": BROWSER_UI_PRESET,
  "node-service": NODE_SERVICE_PRESET,
  generic: GENERIC_PRESET
});

export const BUILTIN_CAPABILITY_PRESETS = Object.freeze({
  "browser-ui": BROWSER_UI_PRESET.capabilities,
  "node-service": NODE_SERVICE_PRESET.capabilities,
  generic: GENERIC_PRESET.capabilities
});

export function getCapabilityPreset(presetName) {
  if (!presetName) return null;
  return CAPABILITY_PRESETS[presetName] ?? null;
}
