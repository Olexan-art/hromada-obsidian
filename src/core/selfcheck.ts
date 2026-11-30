// The first technical risk of the plugin: do hromada and @hromada/sync, bundled into one CommonJS main.js, run inside
// Obsidian's Electron? This walks the real path once - a mesh, a synced folder, a pass, closing both - in a temporary
// folder, and reports what ran. The plugin offers it as a command; scripts/load-check.mjs runs it from the built bundle.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMesh } from "hromada/mesh";
import { SyncFolder } from "@hromada/sync";

export interface SelfCheck {
  ok: boolean;
  node: string;
  electron?: string;
  platform: string;
  steps: string[];
  error?: string;
}

/** The oldest Node.js the libraries are built and tested for (@hromada/sync's engines). */
export const MIN_NODE = [22, 15] as const;

export function nodeOk(version = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

export async function selfCheck(): Promise<SelfCheck> {
  const report: SelfCheck = {
    ok: false,
    node: process.versions.node,
    ...(process.versions.electron ? { electron: process.versions.electron } : {}),
    platform: `${process.platform} ${process.arch}`,
    steps: [],
  };
  const root = await mkdtemp(join(tmpdir(), "hromada-selfcheck-"));
  try {
    report.steps.push(nodeOk() ? `node ${report.node}: ok` : `node ${report.node}: older than ${MIN_NODE.join(".")}, which the libraries are tested on`);
    const mesh = await createMesh({ dir: join(root, "mesh"), name: "self-check" });
    report.steps.push(`hromada mesh created (${mesh.id.slice(0, 8)}…)`);
    const vault = await mkdtemp(join(root, "vault-"));
    await writeFile(join(vault, "note.md"), "hello from the self-check\n");
    const folder = await SyncFolder.create(vault, { meshId: new TextEncoder().encode(mesh.id), stateDir: join(root, "state") });
    const pass = await folder.sync();
    report.steps.push(`@hromada/sync pass: ${pass.recorded.length} recorded, ${folder.replica.view().size} in the view`);
    await folder.close();
    await mesh.stop();
    report.steps.push("closed cleanly");
    report.ok = pass.recorded.includes("note.md");
  } catch (e) {
    report.error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
  return report;
}
