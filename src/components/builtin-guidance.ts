import type { FabricConfig } from "../config.js";
import type { FabricOwnedModelGuidance } from "./model-guidance.js";

// Built-in provider guidance stays empty so Turn-1 system guidance avoids
// static Jev lectures; callers inspect jev.* schemas via tools.describe().
export const builtinModelGuidance = (
  _config: Pick<FabricConfig, "jev" | "schema">,
): FabricOwnedModelGuidance[] => [];
