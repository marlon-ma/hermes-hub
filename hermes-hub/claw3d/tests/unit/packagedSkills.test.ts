import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { buildPackagedSkillStatusEntry, listPackagedSkills } from "@/lib/skills/catalog";
import { resolveSkillMarketplaceMetadata } from "@/lib/skills/marketplace";
import { readPackagedSkillFiles } from "@/lib/skills/packaged";

const resolveAssetDir = (packageId: string) => path.join(process.cwd(), "assets/skills", packageId);
const normalizeLineEndings = (value: string) => value.replace(/\r\n/g, "\n");

describe("packaged skills", () => {
  it("keeps packaged skill files synchronized with the asset source files", () => {
    for (const packagedSkill of listPackagedSkills()) {
      const assetDir = resolveAssetDir(packagedSkill.packageId);
      const expectedFiles = readdirSync(assetDir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort();
      const packagedFiles = readPackagedSkillFiles(packagedSkill.packageId);
      const packagedRelativePaths = packagedFiles.map((file) => file.relativePath).sort();

      expect(packagedRelativePaths).toEqual(expectedFiles);

      for (const file of packagedFiles) {
        const assetContent = readFileSync(path.join(assetDir, file.relativePath), "utf8");
        expect(normalizeLineEndings(file.content)).toBe(normalizeLineEndings(assetContent));
      }
    }
  });

  it("exposes creator attribution without fabricated popularity stats for packaged skills", () => {
    for (const packagedSkill of listPackagedSkills()) {
      expect(packagedSkill.creatorName).toBeTruthy();
      expect(packagedSkill.creatorUrl).toBeTruthy();

      const metadata = resolveSkillMarketplaceMetadata(buildPackagedSkillStatusEntry(packagedSkill));

      expect(metadata.poweredByName).toBe(packagedSkill.creatorName);
      expect(metadata.poweredByUrl).toBe(packagedSkill.creatorUrl);
      expect(metadata.rating).toBeUndefined();
      expect(metadata.installs).toBeUndefined();
    }
  });

  it("never fabricates rating or install counts for curated or fallback skills", () => {
    const baseSkill = {
      description: "",
      bundled: false,
      filePath: "",
      baseDir: "",
      always: false,
      disabled: false,
      blockedByAllowlist: false,
      eligible: true,
      requirements: { bins: [], anyBins: [], env: [], config: [], os: [] },
      missing: { bins: [], anyBins: [], env: [], config: [], os: [] },
      configChecks: [],
      install: [],
    };
    const entries = [
      { ...baseSkill, name: "github", skillKey: "github", source: "openclaw-bundled" },
      { ...baseSkill, name: "slack", skillKey: "slack", source: "openclaw-bundled" },
      { ...baseSkill, name: "mystery", skillKey: "mystery-skill", source: "openclaw-extra" },
    ];
    for (const entry of entries) {
      const metadata = resolveSkillMarketplaceMetadata(entry);
      expect(metadata.rating).toBeUndefined();
      expect(metadata.installs).toBeUndefined();
      expect(metadata.category).toBeTruthy();
      expect(metadata.tagline).toBeTruthy();
    }
  });
});
