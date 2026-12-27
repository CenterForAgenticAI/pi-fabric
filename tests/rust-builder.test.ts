import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/build-native-proxy.mjs", import.meta.url));

describe("Rust builder", () => {
  it("changes the UI host identity for a shared chunk upgrade with the same server entry", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-stamp-"));
    try {
      const host = path.join(dir, "cli", "host");
      fs.mkdirSync(host, { recursive: true });
      fs.writeFileSync(path.join(host, "server.js"), 'import "../../shared.js";');
      const build = (source: string) => {
        fs.writeFileSync(path.join(dir, "shared.js"), source);
        const result = spawnSync(process.execPath, [script, "--outdir", dir, "--host-only"], {
          env: { PATH: dir, HOME: dir, SystemRoot: process.env.SystemRoot }, encoding: "utf8",
        });
        expect(result.status, result.stderr).toBe(0);
        return fs.readFileSync(path.join(host, "build-hash.txt"), "utf8").trim();
      };
      const first = build("export const n = 1;");
      expect(build("export const n = 1;")).toBe(first);
      expect(build("export const n = 2;")).not.toBe(first);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  function withoutToolchain(...args: string[]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-rust-builder-"));
    try {
      return spawnSync(process.execPath, [script, "--outdir", path.join(dir, "dist"), ...args], {
        env: { PATH: dir, HOME: dir, SystemRoot: process.env.SystemRoot },
        encoding: "utf8",
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("keeps the Node fallback available for local builds without Cargo", () => {
    const result = withoutToolchain("--host-only");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("using Node fallback");
  });

  it("requires cargo-portable for a release build", () => {
    const result = withoutToolchain("--require-all-targets");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cargo-portable");
  });
});
