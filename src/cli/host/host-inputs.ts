import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

function stamp(file: string): string | undefined {
  try {
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return undefined;
  }
}

/** Keep the first observation for the lifetime of the module cache, even after
 * a window closes. Only stat loaded entries and manifests on a new attach. */
export class HostInputs {
  readonly #files = new Map<string, string | undefined>();

  trackSdk(): void {
    // A global Pi update can replace the executable without changing Fabric.
    // Never execute it, and keep its symlink name as well as the package path.
    const bins = process.platform === "win32" ? ["pi.exe", "pi.cmd", "pi"] : ["pi"];
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!path.isAbsolute(dir)) continue;
      const bin = bins.map((name) => path.join(dir, name)).find((file) => fs.existsSync(file));
      if (!bin) continue;
      this.#files.set(bin, stamp(bin));
      try {
        this.#trackPackage(fs.realpathSync(bin));
      } catch {
        // A concurrent replacement is caught by the executable stamp.
      }
      break;
    }
    // Keep the logical path: Bun can retarget the alias and leave the old
    // package in its store. The build stamp covers the declared SDK pin.
    for (const dir of createRequire(import.meta.url).resolve.paths("pi-fabric-worker-sdk") ?? []) {
      const manifest = path.join(dir, "pi-fabric-worker-sdk", "package.json");
      if (fs.existsSync(manifest)) {
        this.#files.set(manifest, stamp(manifest));
        break;
      }
    }
  }

  trackExtension(entry: string): void {
    if (!path.isAbsolute(entry) || this.#files.has(entry)) return;
    this.#files.set(entry, stamp(entry));
    this.#trackPackage(entry);
  }

  #trackPackage(entry: string): void {
    let dir = path.dirname(entry);
    for (;;) {
      const manifest = path.join(dir, "package.json");
      if (this.#files.has(manifest)) break;
      if (fs.existsSync(manifest)) {
        this.#files.set(manifest, stamp(manifest));
        break;
      }
      if (dir === path.dirname(dir) || path.basename(dir) === "node_modules") break;
      dir = path.dirname(dir);
    }
  }

  changed(): boolean {
    for (const [file, original] of this.#files) {
      if (stamp(file) !== original) return true;
    }
    return false;
  }
}
