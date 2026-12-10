import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ThreadMessageRecord, TurnDeliveryFileRecord } from "../src/renderer/types.ts";
import {
	buildPreviewCandidateGroups,
	extractLatestTurnArtifacts,
	extractSessionArtifacts,
	extractTurnToolFallbackFiles,
	normalizeRelArtifactPath,
	partitionWorkbenchFiles,
} from "../src/renderer/utils/artifact-scope.ts";
import { createThreadFenceTracker } from "../src/renderer/utils/thread-fence.ts";

function makeAssistantMessage(params: {
	id: string;
	turnId?: string;
	changedFiles?: TurnDeliveryFileRecord[];
	turnArtifacts?: TurnDeliveryFileRecord[];
	toolCalls?: ThreadMessageRecord["toolCalls"];
}): ThreadMessageRecord {
	return {
		messageId: params.id,
		threadId: "thr_test",
		turnId: params.turnId,
		role: "assistant",
		content: "done",
		createdAt: "2026-12-10T11:00:00.000Z",
		...(params.toolCalls ? { toolCalls: params.toolCalls } : {}),
		...(params.changedFiles || params.turnArtifacts
			? {
					delivery: {
						turnId: params.turnId ?? params.id,
						outcome: "completed",
						directAnswer: "done",
						changedFiles: params.changedFiles ?? [],
						...(params.turnArtifacts ? { turnArtifacts: params.turnArtifacts } : {}),
						totalPendingFilesCount: 0,
						checks: [],
						writeState: "written_to_workspace",
						completedAt: "2026-12-10T11:00:01.000Z",
					},
				}
			: {}),
	};
}

function makeUserMessage(id: string): ThreadMessageRecord {
	return {
		messageId: id,
		threadId: "thr_test",
		role: "user",
		content: "do something",
		createdAt: "2026-12-10T11:00:00.000Z",
	};
}

describe("ThreadFenceTracker", () => {
	it("rejects delayed out-of-order responses across 100 A->B switches", () => {
		const fence = createThreadFenceTracker();
		let staleWrites = 0;

		for (let i = 0; i < 100; i += 1) {
			const tokenA = fence.enter(`thr_a_${i}`, "ws_1");
			const tokenB = fence.enter(`thr_b_${i}`, "ws_1");
			// Delayed response from A arrives after switching to B.
			if (fence.isCurrent(tokenA)) {
				staleWrites += 1;
			}
			assert.equal(fence.isCurrent(tokenB), true);
		}

		assert.equal(staleWrites, 0);
	});

	it("rejects ABA stale responses from first visit after A->B->A across 100 iterations", () => {
		const fence = createThreadFenceTracker();
		let staleWrites = 0;

		for (let i = 0; i < 100; i += 1) {
			const tokenA1 = fence.enter("thr_a", "ws_1");
			const subA1 = fence.beginSubOp("files", "thr_a");
			assert.ok(subA1);
			fence.enter("thr_b", "ws_1");
			const tokenA2 = fence.enter("thr_a", "ws_1");

			// Delayed snapshot or sub-op from first visit to thr_a must be rejected even though active threadId is thr_a again.
			if (fence.isCurrent(tokenA1) || fence.isSubOpCurrent(subA1)) {
				staleWrites += 1;
			}
			assert.equal(fence.isCurrent(tokenA2), true);
		}

		assert.equal(staleWrites, 0);
	});

	it("invalidates pre-bind tokens when workspace changes and supersedes slower same-thread sub-ops", () => {
		const fence = createThreadFenceTracker();
		const unbound = fence.enter("thr_1", "__unbound__");
		const filesOp1 = fence.beginSubOp("files", "thr_1");
		assert.ok(filesOp1);

		const filesOp2 = fence.beginSubOp("files", "thr_1");
		assert.ok(filesOp2);
		assert.equal(fence.isSubOpCurrent(filesOp1), false);
		assert.equal(fence.isSubOpCurrent(filesOp2), true);

		const bound = fence.updateWorkspace("thr_1", "ws_project");
		assert.ok(bound);
		assert.equal(fence.isCurrent(unbound), false);
		assert.equal(fence.isSubOpCurrent(filesOp2), false);
		assert.equal(fence.isCurrent(bound), true);

		fence.reset();
		assert.equal(fence.isCurrent(bound), false);
		assert.equal(fence.beginSubOp("preview", "thr_1"), null);
	});
});

describe("artifact-scope isolation", () => {
	it("returns zero turn/session artifacts and empty auto preview on zero-write new thread in dirty repo", () => {
		const projectFiles = [
			{ path: "old.html", size: 1200 },
			{ path: "pelican.svg", size: 850 },
			{ path: "README.md", size: 300 },
		];
		const turnArtifacts = extractLatestTurnArtifacts([], "E:\\repo");
		const sessionArtifacts = extractSessionArtifacts({
			snapshotSessionArtifacts: [],
			messages: [],
			workingDir: "E:\\repo",
		});
		const preview = buildPreviewCandidateGroups({
			turnArtifacts,
			sessionArtifacts,
			projectFiles,
		});

		assert.deepEqual(turnArtifacts, []);
		assert.deepEqual(sessionArtifacts, []);
		assert.deepEqual(preview.turnPaths, []);
		assert.deepEqual(preview.sessionPaths, []);
		assert.deepEqual(preview.projectPaths, ["old.html", "pelican.svg"]);
		assert.equal(preview.recommendedAutoEntry, "");
	});

	it("tracks turn -> session progression strictly without promoting historical project files", () => {
		const projectFiles = [
			{ path: "old.html", size: 1200 },
			{ path: "new.html", size: 900 },
			{ path: "style.css", size: 400 },
		];

		// Turn 1 wrote new.html
		const turn1Msgs: ThreadMessageRecord[] = [
			makeUserMessage("u1"),
			makeAssistantMessage({
				id: "a1",
				turnId: "t1",
				changedFiles: [{ path: "new.html", action: "added", location: "workspace" }],
				turnArtifacts: [{ path: "new.html", action: "added", location: "workspace" }],
			}),
		];

		const afterT1Turn = extractLatestTurnArtifacts(turn1Msgs, "E:\\repo");
		const afterT1Session = extractSessionArtifacts({ messages: turn1Msgs, workingDir: "E:\\repo" });
		const previewT1 = buildPreviewCandidateGroups({
			turnArtifacts: afterT1Turn,
			sessionArtifacts: afterT1Session,
			projectFiles,
		});
		assert.deepEqual(previewT1.turnPaths, ["new.html"]);
		assert.deepEqual(previewT1.sessionPaths, []);
		assert.deepEqual(previewT1.projectPaths, ["old.html"]);
		assert.equal(previewT1.recommendedAutoEntry, "new.html");

		// Turn 2 edited style.css only; new.html moves to sessionPaths, old.html remains projectPaths only
		const turn2Msgs: ThreadMessageRecord[] = [
			...turn1Msgs,
			makeUserMessage("u2"),
			makeAssistantMessage({
				id: "a2",
				turnId: "t2",
				changedFiles: [{ path: "style.css", action: "modified", location: "workspace" }],
				turnArtifacts: [{ path: "style.css", action: "modified", location: "workspace" }],
			}),
		];

		const afterT2Turn = extractLatestTurnArtifacts(turn2Msgs, "E:\\repo");
		const afterT2Session = extractSessionArtifacts({ messages: turn2Msgs, workingDir: "E:\\repo" });
		const previewT2 = buildPreviewCandidateGroups({
			turnArtifacts: afterT2Turn,
			sessionArtifacts: afterT2Session,
			projectFiles,
		});
		assert.deepEqual(previewT2.turnPaths, []);
		assert.deepEqual(previewT2.sessionPaths, ["new.html"]);
		assert.deepEqual(previewT2.projectPaths, ["old.html"]);
		assert.equal(previewT2.recommendedAutoEntry, "new.html");

		// Switch to brand-new Thread B with empty snapshot sessionArtifacts
		const threadBTurn = extractLatestTurnArtifacts([], "E:\\repo");
		const threadBSession = extractSessionArtifacts({
			snapshotSessionArtifacts: [],
			messages: [],
			workingDir: "E:\\repo",
		});
		const previewThreadB = buildPreviewCandidateGroups({
			turnArtifacts: threadBTurn,
			sessionArtifacts: threadBSession,
			projectFiles,
		});
		assert.deepEqual(previewThreadB.turnPaths, []);
		assert.deepEqual(previewThreadB.sessionPaths, []);
		assert.equal(previewThreadB.recommendedAutoEntry, "");
	});

	it("handles legacy tool fallback for write, edit, and patch_files while skipping errors", () => {
		const files = extractTurnToolFallbackFiles(
			[
				{
					toolCallId: "1",
					toolName: "write",
					status: "completed",
					args: { path: "E:\\repo\\src\\app.ts" },
				},
				{
					toolCallId: "2",
					toolName: "edit",
					status: "completed",
					args: { path: ".\\old-errored.ts" },
					isError: true,
				},
				{
					toolCallId: "3",
					toolName: "patch_files",
					status: "completed",
					args: {
						operations: [
							{ kind: "create", path: "ui/card.tsx" },
							{ kind: "delete", path: "ui/legacy.tsx" },
						],
					},
				},
			],
			"E:\\repo",
			"direct",
		);

		assert.deepEqual(
			files.map((f) => ({ path: f.path, action: f.action })),
			[
				{ path: "src/app.ts", action: "modified" },
				{ path: "ui/card.tsx", action: "added" },
				{ path: "ui/legacy.tsx", action: "deleted" },
			],
		);
		assert.equal(normalizeRelArtifactPath("E:\\repo\\a\\b.html", "E:\\repo"), "a/b.html");
	});

	it("partitions Workbench files cleanly across turn, session, and project scopes", () => {
		const res = partitionWorkbenchFiles({
			turnArtifacts: [{ path: "new.ts", action: "added", location: "workspace" }],
			sessionArtifacts: [
				{ path: "new.ts", action: "added", location: "workspace" },
				{ path: "app.ts", action: "modified", location: "workspace" },
			],
			projectFiles: [
				{ path: "new.ts", size: 10 },
				{ path: "app.ts", size: 20 },
				{ path: "old.html", size: 30 },
			],
			scope: "turn",
			filter: "",
		});
		assert.deepEqual(res.counts, { turn: 1, session: 2, project: 3 });
		assert.deepEqual(res.items, [{ path: "new.ts", action: "added", size: 10, scope: "turn" }]);

		const filteredProj = partitionWorkbenchFiles({
			turnArtifacts: [],
			sessionArtifacts: [],
			projectFiles: [
				{ path: "old.html", size: 30 },
				{ path: "README.md", size: 40 },
			],
			scope: "project",
			filter: "html",
		});
		assert.deepEqual(filteredProj.items, [{ path: "old.html", size: 30, scope: "project" }]);
	});
});
