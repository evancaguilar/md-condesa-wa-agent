// Adds the one fs call the eval-case loader test needs; merges with the
// "node:fs" declaration in node-shims.d.ts.
declare module "node:fs" {
  export function readdirSync(path: string): string[];
}
