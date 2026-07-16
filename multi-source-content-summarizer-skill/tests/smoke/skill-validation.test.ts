import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("Skill validation", () => {
  it("accepts CRLF files produced by Windows checkouts", () => {
    const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
    const directory = mkdtempSync(path.join(tmpdir(), "mscs-skill-validation-"));
    const skillRoot = path.join(directory, "skills", "multi-source-content-summarizer");
    try {
      mkdirSync(path.join(directory, "scripts"), { recursive: true });
      mkdirSync(path.join(skillRoot, "agents"), { recursive: true });
      mkdirSync(path.join(skillRoot, "references"), { recursive: true });
      copyFileSync(path.join(packageRoot, "scripts", "validate-skill.mjs"), path.join(directory, "scripts", "validate-skill.mjs"));
      copyFileSync(path.join(packageRoot, "skills", "multi-source-content-summarizer", "agents", "openai.yaml"), path.join(skillRoot, "agents", "openai.yaml"));
      copyFileSync(path.join(packageRoot, "skills", "multi-source-content-summarizer", "references", "setup.md"), path.join(skillRoot, "references", "setup.md"));
      const skill = readFileSync(path.join(packageRoot, "skills", "multi-source-content-summarizer", "SKILL.md"), "utf8");
      writeFileSync(path.join(skillRoot, "SKILL.md"), skill.replace(/\r?\n/g, "\r\n"), "utf8");

      const result = spawnSync(process.execPath, ["scripts/validate-skill.mjs"], { cwd: directory, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Skill validation passed");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
