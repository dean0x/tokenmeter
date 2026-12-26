import { createRequire } from "node:module";
import { asRow } from "./core.ts";

// Load package metadata without a JSON module warning on Node 22.0.
export function packageVersion(): string | null {
  const metadata: unknown = createRequire(import.meta.url)("../package.json");
  const version = asRow(metadata)?.["version"];
  return typeof version === "string" && version.length > 0 ? version : null;
}
