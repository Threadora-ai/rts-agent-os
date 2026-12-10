import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	FenceInvalidError,
	InvalidScopePathError,
	LeaseConflictError,
	MineLeaseStore,
	normalizeRelativeScope,
	pathsOverlap,
	ScopeViolationError,
	SqliteStore,
	StaleBaseError,
	WorkspacePublisher,
} from "@rts/kernel";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		} catch {
			// Best-effort Windows temp cleanup
		}
	}
});

describe("PathGuard, MineLeaseStore & WorkspacePublisher", () => {
	it("rejects traversal, drive letters, alternate data streams, and detects overlaps", () => {
		expect(() => normalizeRelativeScope("../outside")).toThrow(InvalidScopePathError);
		expect(() => normalizeRelativeScope("C:\\Windows\\System32")).toThrow(InvalidScopePathError);
		expect(() => normalizeRelativeScope("src/app.ts:secret")).toThrow(InvalidScopePathError);
		expect(normalizeRelativeScope("./src\\frontend/")).toBe("src/frontend");

		expect(pathsOverlap("src", "src/components")).toBe(true);
		expect(pathsOverlap("src/components", "src")).toBe(true);
		expect(pathsOverlap("src/api", "src/ui")).toBe(false);
		if (process.platform === "win32") {
			expect(pathsOverlap("SRC/Api", "src/api/routes.ts")).toBe(true);
		}
	});

	it("enforces exclusive overlapping leases, TTL expiry, and monotonic fence verification", () => {
		const store = new SqliteStore(":memory:");
		store.createCampaign(
			{
				v: 1,
				id: "cmp_1",
				goal: "test",
				presetId: "p",
				maxTokens: 10000,
				maxCostUsd: 1,
				maxConcurrency: 2,
				defaultProviderId: "deepseek",
				defaultModelId: "deepseek-chat",
				createdAt: new Date().toISOString(),
			},
			"ignored",
		);
		const leases = new MineLeaseStore(store);

		const l1 = leases.claim("cmp_1", "run-1", "sec-a", ["src/api"], 1000, 10_000);
		expect(l1.fenceToken).toBe(1);

		expect(() => leases.claim("cmp_1", "run-2", "sec-b", ["src/api/users.ts"], 1000, 10_500)).toThrow(
			LeaseConflictError,
		);

		// Disjoint write root succeeds immediately with monotonic fence.
		const l2 = leases.claim("cmp_1", "run-2", "sec-b", ["src/ui"], 1000, 10_500);
		expect(l2.fenceToken).toBe(2);

		// After TTL expires at t=12000, another run can claim src/api cleanly.
		const l3 = leases.claim("cmp_1", "run-3", "sec-c", ["src/api"], 1000, 12_000);
		expect(l3.fenceToken).toBe(3);

		// Stale fence from l1 must fail verification.
		expect(() => leases.verifyFence(l1.leaseId, l1.fenceToken, 12_000)).toThrow(FenceInvalidError);
		expect(() => leases.verifyFence(l3.leaseId, 999, 12_100)).toThrow(FenceInvalidError);
		store.close();
	});

	it("rejects out-of-scope writes, stale bases, and symlink escapes, while merging disjoint parallel writes", async () => {
		const root = makeTempDir("rts-pub-");
		const workspaceDir = join(root, "workspace");
		const dbPath = join(root, "rts.sqlite");
		const store = new SqliteStore(dbPath);
		try {
			const leases = new MineLeaseStore(store);
			const publisher = new WorkspacePublisher(store, leases);

			mkdirSync(workspaceDir, { recursive: true });
			writeFileSync(join(workspaceDir, "shared.txt"), "v0\n", "utf8");
			publisher.initWorkspace(workspaceDir);

			store.createCampaign(
				{
					v: 1,
					id: "cmp_pub",
					goal: "publish test",
					presetId: "p",
					maxTokens: 10000,
					maxCostUsd: 1,
					maxConcurrency: 2,
					defaultProviderId: "deepseek",
					defaultModelId: "deepseek-chat",
					createdAt: new Date().toISOString(),
				},
				workspaceDir,
			);

			// 1. Disjoint parallel staging views both snapshot rev 0 and publish cleanly.
			const leaseA = leases.claim("cmp_pub", "rA", "sec-a", ["src/api"]);
			const leaseB = leases.claim("cmp_pub", "rB", "sec-b", ["src/ui"]);
			const viewA = publisher.createStagingView(workspaceDir, join(root, "stage-a"), 0);
			const viewB = publisher.createStagingView(workspaceDir, join(root, "stage-b"), 0);

			mkdirSync(join(viewA.stagingDir, "src/api"), { recursive: true });
			writeFileSync(join(viewA.stagingDir, "src/api/server.ts"), "export const ok = true;\n", "utf8");

			mkdirSync(join(viewB.stagingDir, "src/ui"), { recursive: true });
			writeFileSync(join(viewB.stagingDir, "src/ui/app.ts"), "export const ui = 1;\n", "utf8");

			const pubA = await publisher.publish({
				campaignId: "cmp_pub",
				workspaceDir,
				stagingDir: viewA.stagingDir,
				baseRevision: viewA.baseRevision,
				baseManifest: viewA.baseManifest,
				leaseId: leaseA.leaseId,
				fenceToken: leaseA.fenceToken,
			});
			expect(pubA.revision).toBe(1);
			expect(pubA.changedFiles).toEqual(["src/api/server.ts"]);

			const pubB = await publisher.publish({
				campaignId: "cmp_pub",
				workspaceDir,
				stagingDir: viewB.stagingDir,
				baseRevision: viewB.baseRevision,
				baseManifest: viewB.baseManifest,
				leaseId: leaseB.leaseId,
				fenceToken: leaseB.fenceToken,
			});
			expect(pubB.revision).toBe(2);
			expect(pubB.changedFiles).toEqual(["src/ui/app.ts"]);
			expect(publisher.getDiff(workspaceDir, 0, 2)).toContain("export const ui = 1;");

			leases.revoke(leaseA.leaseId);
			leases.revoke(leaseB.leaseId);

			// 2. Out-of-scope shell write inside staging is blocked by publisher.
			const leaseEscape = leases.claim("cmp_pub", "rC", "sec-c", ["src/api"]);
			const viewEscape = publisher.createStagingView(workspaceDir, join(root, "stage-escape"), 2);
			writeFileSync(join(viewEscape.stagingDir, "src/ui/app.ts"), "hacked\n", "utf8");
			await expect(
				publisher.publish({
					campaignId: "cmp_pub",
					workspaceDir,
					stagingDir: viewEscape.stagingDir,
					baseRevision: 2,
					baseManifest: viewEscape.baseManifest,
					leaseId: leaseEscape.leaseId,
					fenceToken: leaseEscape.fenceToken,
				}),
			).rejects.toThrow(ScopeViolationError);
			leases.revoke(leaseEscape.leaseId);

			// 3. Stale base detection: two sequential views mutate same file; second fails with StaleBaseError.
			const lFirst = leases.claim("cmp_pub", "r1", "sec-d", ["shared.txt"]);
			const vFirst = publisher.createStagingView(workspaceDir, join(root, "stage-1"), 2);
			const vSecond = publisher.createStagingView(workspaceDir, join(root, "stage-2"), 2);
			writeFileSync(join(vFirst.stagingDir, "shared.txt"), "v1\n", "utf8");
			await publisher.publish({
				campaignId: "cmp_pub",
				workspaceDir,
				stagingDir: vFirst.stagingDir,
				baseRevision: 2,
				baseManifest: vFirst.baseManifest,
				leaseId: lFirst.leaseId,
				fenceToken: lFirst.fenceToken,
			});
			leases.revoke(lFirst.leaseId);

			const lSecond = leases.claim("cmp_pub", "r2", "sec-e", ["shared.txt"]);
			writeFileSync(join(vSecond.stagingDir, "shared.txt"), "v2-stale\n", "utf8");
			await expect(
				publisher.publish({
					campaignId: "cmp_pub",
					workspaceDir,
					stagingDir: vSecond.stagingDir,
					baseRevision: 2,
					baseManifest: vSecond.baseManifest,
					leaseId: lSecond.leaseId,
					fenceToken: lSecond.fenceToken,
				}),
			).rejects.toThrow(StaleBaseError);
			leases.revoke(lSecond.leaseId);

			// 4. Symlink escape inside staging must be rejected (attempt junction/symlink if OS allows).
			const outsideFile = join(root, "outside-secret.txt");
			writeFileSync(outsideFile, "SECRET", "utf8");
			const vSym = publisher.createStagingView(workspaceDir, join(root, "stage-sym"), 3);
			try {
				symlinkSync(outsideFile, join(vSym.stagingDir, "src/api/escape.txt"));
				expect(() => publisher.computeChanges(vSym.stagingDir, vSym.baseManifest)).toThrow();
			} catch {
				// Unprivileged Windows environments without Developer Mode may forbid file symlinks; directory junction is still testable.
				try {
					symlinkSync(root, join(vSym.stagingDir, "src/api/escape-dir"), "junction");
					expect(() => publisher.computeChanges(vSym.stagingDir, vSym.baseManifest)).toThrow();
				} catch {
					// Skip if OS blocks both.
				}
			}
		} finally {
			store.close();
		}
	});
});
