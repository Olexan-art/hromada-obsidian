// The Obsidian plugin, step 2.0: it loads, shows itself in the status bar and offers the self-check as a command.
// Nothing syncs yet; nothing touches the vault or the network until the command is run.
import { Notice, Plugin } from "obsidian";
import { nodeOk, selfCheck } from "../core/selfcheck.js";

export default class HromadaSyncPlugin extends Plugin {
  override async onload(): Promise<void> {
    const status = this.addStatusBarItem();
    status.setText(nodeOk() ? "Hromada: not set up" : "Hromada: Node too old");
    this.addCommand({
      id: "self-check",
      name: "Self-check (mesh and sync in a temporary folder)",
      callback: async () => {
        status.setText("Hromada: checking…");
        const r = await selfCheck();
        status.setText(r.ok ? "Hromada: self-check ok" : "Hromada: self-check failed");
        new Notice(`Hromada self-check ${r.ok ? "passed" : "failed"}\n${r.steps.join("\n")}${r.error ? `\n${r.error}` : ""}`, 15_000);
        console.log("[hromada-sync] self-check", r);
      },
    });
  }
}

export { selfCheck };
