import { createRequire } from "node:module";

// Use the YAML parser pinned by the existing Pi SDK dependency, including its own installation path.
const requireFromPi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { parse } = requireFromPi("yaml");

export function parseNpmReleaseWorkflow(source) {
  return parse(source, { uniqueKeys: true, maxAliasCount: 0 });
}
