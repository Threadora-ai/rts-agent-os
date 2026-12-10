import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { auditPortableZipEntries } from "../scripts/zip-audit.mjs";
import { formatCostWithCny } from "../src/renderer/utils/format.ts";

describe("Sprint C cost formatting & portable ZIP privacy audit", () => {
	it("formats priced, zero, partial, and unknown model costs honestly", () => {
		assert.equal(formatCostWithCny(0), "");
		assert.equal(formatCostWithCny(0, 7.2, { hasTokens: true }), "费率未知");
		assert.equal(formatCostWithCny(0.005, 7.2, { hasTokens: true, costStatus: "unknown" }), "费率未知");

		const priced = formatCostWithCny(0.01, 7.2, { hasTokens: true, costStatus: "priced" });
		assert.equal(priced, "≈¥0.07 ($0.010)");

		const partial = formatCostWithCny(0.01, 7.2, { hasTokens: true, costStatus: "partial" });
		assert.equal(partial, "≈¥0.07 ($0.010) · 含未知费率");

		assert.equal(formatCostWithCny(0, 7.2, { hasTokens: true, costStatus: "priced" }), "免费 (¥0)");
		assert.equal(formatCostWithCny(0, 7.2, { hasTokens: true, costStatus: "partial" }), "¥0 · 含未知费率");
	});

	it("passes clean portable archive entries and rejects sensitive or internal paths", () => {
		const clean = auditPortableZipEntries([
			"RTS-Agent-OS-v0.3.0-win-x64/Start-RTS-Agent-OS.cmd",
			"RTS-Agent-OS-v0.3.0-win-x64/app/dist/renderer/index.html",
			"RTS-Agent-OS-v0.3.0-win-x64/app/packages/rts-kernel/builtin-ecosystem/skills/frontend-craft-aesthetic/SKILL.md",
			"RTS-Agent-OS-v0.3.0-win-x64/resources/app/node_modules/openai/resources/admin/organization/users/index.js",
		]);
		assert.equal(clean.ok, true);
		assert.equal(clean.checkedCount, 4);
		assert.deepEqual(clean.violations, []);

		const dirty = auditPortableZipEntries([
			"RTS-Agent-OS-v0.3.0-win-x64/Start-RTS-Agent-OS.cmd",
			"RTS-Agent-OS-v0.3.0-win-x64/vault.v1.json",
			"RTS-Agent-OS-v0.3.0-win-x64/.env.local",
			"RTS-Agent-OS-v0.3.0-win-x64/data/state.sqlite-wal",
			"RTS-Agent-OS-v0.3.0-win-x64/RTS对话重构评审.md",
			"RTS-Agent-OS-v0.3.0-win-x64/packages/rts-kernel/docs/v3-sprint-b-backend-acceptance.md",
			"RTS-Agent-OS-v0.3.0-win-x64/Users/alice/secret.txt",
			"../outside.txt",
		]);
		assert.equal(dirty.ok, false);
		assert.equal(dirty.violations.length, 7);
	});
});
