import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BarracksRegistry } from "../barracks/registry.ts";
import {
	CampaignEventLog,
	type CampaignSubscriptionHandle,
	type CampaignSubscriptionSink,
} from "../campaign-event-log.ts";
import type {
	BattlefieldEventEnvelope,
	BattlefieldUnitState,
	CampaignApplyResult,
	CampaignMountRevisionRecord,
	CampaignRecord,
	CampaignRollbackPreview,
	CampaignRollbackReceipt,
	CampaignSnapshot,
	CampaignSpec,
	CampaignTurnRecord,
	CampaignUsageSummary,
	NormalVsRtsComparison,
	PendingCampaignMountConflictRecord,
	SectorBlueprint,
	SectorBlueprintInput,
	SquadMemberProfile,
	ThreadDiffFile,
	TurnDeliveryCheckRecord,
	TurnDeliveryFileRecord,
	TurnDeliverySummary,
	TurnDeliveryWriteState,
	VerificationFinding,
} from "../contracts/types.ts";
import type { EcosystemRegistry } from "../ecosystem/ecosystem-registry.ts";
import type { EcosystemStore } from "../ecosystem/ecosystem-store.ts";
import type { CommanderDecisionGate } from "../gate/decision-gate.ts";
import type { EconomyPowerGovernor } from "../governor/economy-power.ts";
import type { PreviewManager } from "../preview/preview-manager.ts";
import type { RuntimeKeyStore } from "../providers/presets.ts";
import { StaleOwnerError } from "../state/owner-lock.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";
import {
	HP_DAMAGE_BY_SEVERITY,
	RedBlueArena,
	type RedBlueVerificationResult,
	type RedBlueVerifyCallbacks,
	reconcileFindingsClearance,
} from "../verification/red-blue-arena.ts";
import type { RuntimeBrowserProbe } from "../verification/runtime-browser-probe.ts";
import { ExternalCliWorkerAdapter } from "../workers/mcp-cli-adapters.ts";
import { PiWorkerAdapter, type WorkerRunner, type WorkerRunResult } from "../workers/pi-worker.ts";
import {
	computeCampaignStructuredDiff,
	matchesSkippedOrExcluded,
	seedCampaignFromMount,
} from "../workspace/campaign-baseline.ts";
import {
	CampaignMountTransactionManager,
	type CampaignMountTxTestHooks,
} from "../workspace/campaign-mount-transaction.ts";
import type { EventEmitterFn, MineLeaseStore } from "../workspace/mine-leases.ts";
import { normalizeRelativeScope, pathsOverlap, resolveCandidateToRelativeScope } from "../workspace/path-guard.ts";
import type { WorkspacePublisher } from "../workspace/publisher.ts";

export class BlueprintValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BlueprintValidationError";
	}
}

export class CampaignBusyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CampaignBusyError";
	}
}

export interface ParallelSectorsExecutionResult {
	status: "completed" | "failed" | "cancelled";
	campaignId: string;
	revision: number;
	campaignWorkspaceDir: string;
	baselineManifest: Record<string, { hash: string; size: number }>;
	skippedPaths: string[];
	sectors: SectorBlueprint[];
	diff: ThreadDiffFile[];
	usage: CampaignUsageSummary;
	errorMessage?: string;
}

export interface CreateCampaignInput {
	includeOptimizations?: boolean;
	enableForbiddenIp?: boolean;
	goal: string;
	presetId?: string;
	workspaceId?: string;
	maxTokens?: number;
	maxCostUsd?: number;
	maxConcurrency?: number;
	defaultProviderId?: string;
	defaultModelId?: string;
	requireBlueprintApproval?: boolean;
	maxRepairRounds?: number;
	enableLlmRedCritic?: boolean;
}

export interface ContinueCampaignInput {
	campaignId: string;
	text: string;
	clientTurnId?: string;
	expectedBaseRevision?: number;
}

export type FollowUpConfirmAction = "confirm_write" | "switch_to_question" | "cancel";

const WRITE_INTENT_PATTERN =
	/(修改|改一下|改下|改成|改为|加上|加一个|加个|添加|新增|删除|删掉|去掉|移除|修复|修一下|修好|重画|重做|重新做|重构|调整|换个|换成|增加|补充|实现|写一个|弄一个|做一个|画一个|补上|取消|优化|完善|提升|润色|\b(?:fix|add|change|edit|update|remove|delete|refactor|adjust|replace|create|rewrite|implement|rename|draw|render|improve|optimize|make\s+it|move\s+the)\b)/i;

const QUESTION_INTENT_PATTERN =
	/(?:[？?]\s*$|^(?:为什么|为何|怎么回事|啥情况|什么原因|请问|能否解释|帮我看看|解释|说明|分析|总结|查看|看一下|花了多少|用了多少|多少钱|多少\s*token|哪里出问题|还有哪些|有什么区别|评估)|(?:为什么|为何|怎么回事|多少\s*token|花了多少|原因是什么|是什么意思)|\b(?:what|why|how\s+(?:does|did|many|much)|where|which|explain|summarize|describe|tell\s+me|show\s+me|list\s+the)\b)/i;

export function classifyFollowUpIntent(text: string): "question" | "change" {
	const trimmed = text.trim();
	if (!trimmed) return "question";
	if (WRITE_INTENT_PATTERN.test(trimmed)) {
		return "change";
	}
	if (QUESTION_INTENT_PATTERN.test(trimmed)) {
		return "question";
	}
	return "change";
}

export interface CoordinatorDependencies {
	runtimeBrowserProbe?: RuntimeBrowserProbe;
	campaignsRoot: string;
	store: SqliteStore;
	leaseStore: MineLeaseStore;
	publisher: WorkspacePublisher;
	governor: EconomyPowerGovernor;
	barracks: BarracksRegistry;
	keyStore: RuntimeKeyStore;
	decisionGate?: CommanderDecisionGate;
	campaignEventLog?: CampaignEventLog;
	ecosystemRegistry?: EcosystemRegistry;
	ecosystemStore?: EcosystemStore;
	mountTx?: CampaignMountTransactionManager;
	protectedDirs?: readonly string[];
	journalsDir?: string;
	locksDir?: string;
	mountTxTestHooks?: CampaignMountTxTestHooks;
	runtimeOwnerId?: string;
	enableLlmRedCritic?: boolean;
	autoResolveEscalations?: boolean;
	workerFactory?: (member: SquadMemberProfile) => WorkerRunner;
}

function hasPathReachability(from: string, to: string, edges: Map<string, string[]>): boolean {
	const visited = new Set<string>();
	const stack = [...(edges.get(from) ?? [])];
	while (stack.length > 0) {
		const next = stack.pop()!;
		if (next === to) return true;
		if (visited.has(next)) continue;
		visited.add(next);
		for (const dep of edges.get(next) ?? []) {
			stack.push(dep);
		}
	}
	return false;
}

export function sectorsHaveOverlappingWriteRoots(
	a: Pick<SectorBlueprintInput, "writeRoots">,
	b: Pick<SectorBlueprintInput, "writeRoots">,
): boolean {
	for (const rawA of a.writeRoots) {
		const normA = normalizeRelativeScope(rawA);
		for (const rawB of b.writeRoots) {
			const normB = normalizeRelativeScope(rawB);
			if (pathsOverlap(normA, normB)) {
				return true;
			}
		}
	}
	return false;
}

export function validateBlueprint(
	rawSectors: readonly SectorBlueprintInput[],
	options?: { allowOverlappingUnordered?: boolean },
): SectorBlueprintInput[] {
	if (!Array.isArray(rawSectors) || rawSectors.length === 0) {
		throw new BlueprintValidationError("Blueprint must include at least one sector");
	}
	if (rawSectors.length > 12) {
		throw new BlueprintValidationError(`Too many sectors (${rawSectors.length}); max supported is 12`);
	}

	const ids = new Set<string>();
	const normalized: SectorBlueprintInput[] = [];
	for (const sec of rawSectors) {
		if (!sec.sectorId?.trim() || !sec.name?.trim() || !sec.objective?.trim()) {
			throw new BlueprintValidationError("Every sector requires non-empty sectorId, name, and objective");
		}
		const sectorId = sec.sectorId.trim();
		if (ids.has(sectorId)) {
			throw new BlueprintValidationError(`Duplicate sectorId "${sectorId}"`);
		}
		ids.add(sectorId);

		if (!Array.isArray(sec.writeRoots) || sec.writeRoots.length === 0) {
			throw new BlueprintValidationError(`Sector "${sectorId}" requires at least one writeRoot`);
		}
		const writeRoots = [...new Set<string>(sec.writeRoots.map((r: string) => normalizeRelativeScope(r)))];
		const readRoots = [...new Set<string>((sec.readRoots ?? []).map((r: string) => normalizeRelativeScope(r)))];

		normalized.push({
			sectorId,
			name: sec.name.trim(),
			role: sec.role?.trim() || "builder",
			objective: sec.objective.trim(),
			dependsOn: Array.isArray(sec.dependsOn)
				? [...new Set<string>(sec.dependsOn.map((d: string) => d.trim()).filter(Boolean))]
				: [],
			readRoots,
			writeRoots,
			contracts: Array.isArray(sec.contracts) ? sec.contracts.map((c: unknown) => String(c)) : [],
			acceptanceChecks: Array.isArray(sec.acceptanceChecks)
				? sec.acceptanceChecks.map((a: unknown) => String(a))
				: [],
			...(sec.assignedMemberId ? { assignedMemberId: sec.assignedMemberId } : {}),
		});
	}

	// Validate dependency existence & acyclicity via Kahn's algorithm.
	const inDegree = new Map<string, number>();
	const dependents = new Map<string, string[]>();
	const dependsOnMap = new Map<string, string[]>();
	for (const sec of normalized) {
		inDegree.set(sec.sectorId, 0);
		dependents.set(sec.sectorId, []);
		dependsOnMap.set(sec.sectorId, sec.dependsOn);
	}
	for (const sec of normalized) {
		for (const dep of sec.dependsOn) {
			if (!ids.has(dep)) {
				throw new BlueprintValidationError(`Sector "${sec.sectorId}" depends on unknown sector "${dep}"`);
			}
			if (dep === sec.sectorId) {
				throw new BlueprintValidationError(`Sector "${sec.sectorId}" cannot depend on itself`);
			}
			inDegree.set(sec.sectorId, (inDegree.get(sec.sectorId) ?? 0) + 1);
			dependents.get(dep)!.push(sec.sectorId);
		}
	}

	const queue = normalized.filter((s) => (inDegree.get(s.sectorId) ?? 0) === 0).map((s) => s.sectorId);
	let visitedCount = 0;
	while (queue.length > 0) {
		const id = queue.shift()!;
		visitedCount += 1;
		for (const child of dependents.get(id) ?? []) {
			const next = (inDegree.get(child) ?? 0) - 1;
			inDegree.set(child, next);
			if (next === 0) queue.push(child);
		}
	}
	if (visitedCount !== normalized.length) {
		throw new BlueprintValidationError("Sector dependency graph contains a cycle");
	}

	// Any two sectors that are not ordered by dependency must have disjoint writeRoots unless runtime overlap serialization is explicitly allowed.
	if (!options?.allowOverlappingUnordered) {
		for (let i = 0; i < normalized.length; i += 1) {
			for (let j = i + 1; j < normalized.length; j += 1) {
				const a = normalized[i];
				const b = normalized[j];
				const ordered =
					hasPathReachability(a.sectorId, b.sectorId, dependsOnMap) ||
					hasPathReachability(b.sectorId, a.sectorId, dependsOnMap);
				if (ordered) continue;
				for (const ra of a.writeRoots) {
					for (const rb of b.writeRoots) {
						if (pathsOverlap(ra, rb)) {
							throw new BlueprintValidationError(
								`Unordered sectors "${a.sectorId}" and "${b.sectorId}" have overlapping writeRoots ("${ra}" vs "${rb}")`,
							);
						}
					}
				}
			}
		}
	}

	return normalized;
}

function firstNonEmptyString(...values: unknown[]): string {
	for (const val of values) {
		if (typeof val === "string" && val.trim().length > 0) {
			return val.trim();
		}
	}
	return "";
}

function requireStringArrayField(value: unknown, fieldName: string, sectorLabel: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new BlueprintValidationError(`Sector "${sectorLabel}" field "${fieldName}" must be an array of strings`);
	}
	return value;
}

function normalizeBlueprintScopePath(raw: string, options?: { mountRootPath?: string; workspaceDir?: string }): string {
	const trimmed = raw.trim();
	const looksAbsolute = /^([a-zA-Z]:[\\/]|[\\/]{2}|\/)/.test(trimmed);
	if (!looksAbsolute) {
		return normalizeRelativeScope(trimmed);
	}
	if (options?.mountRootPath) {
		try {
			return resolveCandidateToRelativeScope(options.mountRootPath, trimmed);
		} catch {
			// Fall through to workspaceDir or fail-closed rejection.
		}
	}
	if (options?.workspaceDir) {
		try {
			return resolveCandidateToRelativeScope(options.workspaceDir, trimmed);
		} catch {
			// Fall through to fail-closed rejection.
		}
	}
	return normalizeRelativeScope(trimmed);
}

export function extractBlueprintJson(
	assistantText: string,
	options?: { mountRootPath?: string; workspaceDir?: string; allowOverlappingUnordered?: boolean },
): SectorBlueprintInput[] {
	const trimmed = assistantText.trim();
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidate = fenced ? fenced[1].trim() : trimmed;
	const firstBrace = candidate.indexOf("{");
	const firstBracket = candidate.indexOf("[");

	let jsonSlice = candidate;
	if (firstBrace >= 0 && (firstBracket < 0 || firstBrace < firstBracket)) {
		const lastBrace = candidate.lastIndexOf("}");
		if (lastBrace > firstBrace) jsonSlice = candidate.slice(firstBrace, lastBrace + 1);
	} else if (firstBracket >= 0) {
		const lastBracket = candidate.lastIndexOf("]");
		if (lastBracket > firstBracket) jsonSlice = candidate.slice(firstBracket, lastBracket + 1);
	}

	const parsed = JSON.parse(jsonSlice) as unknown;
	const rawSectors = Array.isArray(parsed)
		? (parsed as unknown[])
		: parsed && typeof parsed === "object" && Array.isArray((parsed as { sectors?: unknown }).sectors)
			? (parsed as { sectors: unknown[] }).sectors
			: null;
	if (!rawSectors) {
		throw new BlueprintValidationError("Recon output JSON must contain a sectors array");
	}
	const canonicalInputs: SectorBlueprintInput[] = rawSectors.map((item) => {
		if (!item || typeof item !== "object") {
			return {
				sectorId: "",
				name: "",
				role: "builder",
				objective: "",
				dependsOn: [],
				readRoots: [],
				writeRoots: [],
				contracts: [],
				acceptanceChecks: [],
			};
		}
		const rec = item as Record<string, unknown>;
		const sectorId = firstNonEmptyString(rec.sectorId, rec.id, rec.sector_id);
		const name = firstNonEmptyString(rec.name, rec.title);
		const role = firstNonEmptyString(rec.role) || "builder";
		const objective = firstNonEmptyString(rec.objective, rec.goal, rec.scope, rec.description);
		const dependsOnRaw = rec.dependsOn ?? rec.depends_on;
		const readRootsRaw = rec.readRoots ?? rec.read_roots;
		const writeRootsRaw = rec.writeRoots ?? rec.write_roots;
		const contractsRaw = rec.contracts ?? rec.deliverables;
		const acceptanceRaw = rec.acceptanceChecks ?? rec.acceptance_checks ?? rec.acceptance;
		const assignedMemberId = firstNonEmptyString(rec.assignedMemberId, rec.assigned_member_id);
		const label = sectorId || name || "?";

		const dependsOnList = requireStringArrayField(dependsOnRaw, "dependsOn", label);
		const readRootsList = requireStringArrayField(readRootsRaw, "readRoots", label);
		const writeRootsList = requireStringArrayField(writeRootsRaw, "writeRoots", label);

		return {
			sectorId,
			name,
			role,
			objective,
			dependsOn: dependsOnList.map((d) => d.trim()).filter(Boolean),
			readRoots: readRootsList.map((r) => normalizeBlueprintScopePath(r, options)),
			writeRoots: writeRootsList.map((r) => normalizeBlueprintScopePath(r, options)),
			contracts: Array.isArray(contractsRaw) ? contractsRaw.map((c) => String(c)) : [],
			acceptanceChecks: Array.isArray(acceptanceRaw) ? acceptanceRaw.map((a) => String(a)) : [],
			...(assignedMemberId ? { assignedMemberId } : {}),
		};
	});
	return validateBlueprint(canonicalInputs, {
		allowOverlappingUnordered: options?.allowOverlappingUnordered,
	});
}

export class CampaignCoordinator {
	private readonly deps: CoordinatorDependencies;
	private readonly runtimeOwnerId: string;
	private readonly ownedCampaignGenerations = new Map<string, number>();
	private readonly redBlueArena: RedBlueArena;
	private readonly eventLog: CampaignEventLog;
	private readonly runningCampaigns = new Map<
		string,
		{ controller: AbortController; promise: Promise<CampaignRecord> }
	>();
	private readonly mountTx: CampaignMountTransactionManager;
	private readonly unitsByCampaign = new Map<string, Map<string, BattlefieldUnitState>>();
	private readonly sectorChangeCallbacks = new Map<string, (sector: SectorBlueprint) => void>();
	private shuttingDown = false;

	constructor(deps: CoordinatorDependencies) {
		this.deps = deps;
		this.runtimeOwnerId = deps.runtimeOwnerId ?? `rts_${process.pid}_${randomUUID().slice(0, 8)}`;
		this.eventLog = deps.campaignEventLog ?? new CampaignEventLog({ store: deps.store });
		this.mountTx =
			deps.mountTx ??
			new CampaignMountTransactionManager({
				opsDir: join(deps.campaignsRoot, "campaign-mount-ops"),
				locksDir: join(deps.campaignsRoot, "locks"),
				store: deps.store,
				protectedDirs: [deps.campaignsRoot, ...(deps.protectedDirs ?? [])],
				testHooks: deps.mountTxTestHooks,
			});
		this.redBlueArena = new RedBlueArena({
			runtimeBrowserProbe: deps.runtimeBrowserProbe,
			store: deps.store,
			publisher: deps.publisher,
			barracks: deps.barracks,
			governor: deps.governor,
			keyStore: deps.keyStore,
			createWorker: (member) => this.createWorker(member),
			onEvent: (env) => this.emit(env),
		});
	}

	getEventLog(): CampaignEventLog {
		return this.eventLog;
	}

	subscribeCampaignEvents(
		campaignId: string,
		afterSeq: number,
		sink: CampaignSubscriptionSink,
	): CampaignSubscriptionHandle {
		return this.eventLog.subscribeCampaign(campaignId, afterSeq, sink);
	}

	subscribeEvents(listener: EventEmitterFn): () => void {
		return this.eventLog.subscribeLive(listener);
	}

	emit(event: BattlefieldEventEnvelope): void {
		if (event.kind === "unit.state" && event.data && typeof event.data === "object" && "unit" in event.data) {
			const unit = (event.data as { unit: BattlefieldUnitState }).unit;
			let map = this.unitsByCampaign.get(event.campaignId);
			if (!map) {
				map = new Map();
				this.unitsByCampaign.set(event.campaignId, map);
			}
			map.set(unit.unitId, unit);
		}
		this.eventLog.notifyCommitted(event);
	}

	private isCampaignBusy(campaignId: string): boolean {
		const campaign = this.deps.store.getCampaign(campaignId);
		return (
			this.runningCampaigns.has(campaignId) ||
			Boolean(campaign && ["scouting", "awaiting_blueprint", "running", "verifying"].includes(campaign.status))
		);
	}

	private resolveEffectiveMember(member: SquadMemberProfile, campaign: CampaignRecord): SquadMemberProfile {
		const isThreadParallel = Boolean(this.deps.store.getCampaignM2Meta(campaign.id)?.hiddenFromList);
		if (member.inheritDefaultModel || (isThreadParallel && member.faction === "blue")) {
			return {
				...member,
				providerId: campaign.defaultProviderId,
				modelId: campaign.defaultModelId,
			};
		}
		return member;
	}

	private createWorker(member: SquadMemberProfile): WorkerRunner {
		if (this.deps.workerFactory) {
			return this.deps.workerFactory(member);
		}
		if (member.adapterType === "external-cli") {
			return new ExternalCliWorkerAdapter({
				store: this.deps.store,
				onEvent: (env) => this.emit(env),
			});
		}
		return new PiWorkerAdapter({
			store: this.deps.store,
			leaseStore: this.deps.leaseStore,
			governor: this.deps.governor,
			keyStore: this.deps.keyStore,
			decisionGate: this.deps.decisionGate,
			ecosystemRegistry: this.deps.ecosystemRegistry,
			ecosystemStore: this.deps.ecosystemStore,
			protectedDirs: [
				...(this.deps.protectedDirs ?? [
					join(this.deps.campaignsRoot, "patch-journals"),
					join(this.deps.campaignsRoot, "locks"),
					join(this.deps.campaignsRoot, "threads"),
					join(this.deps.campaignsRoot, "agent-isolation"),
					join(this.deps.campaignsRoot, "ecosystem"),
					join(this.deps.campaignsRoot, "attachments"),
					join(this.deps.campaignsRoot, "checkpoints"),
					join(this.deps.campaignsRoot, "campaign-mount-ops"),
				]),
				join(this.deps.campaignsRoot, "kernel.sqlite"),
			],
			journalsDir: this.deps.journalsDir ?? join(this.deps.campaignsRoot, "patch-journals"),
			locksDir: this.deps.locksDir ?? join(this.deps.campaignsRoot, "locks"),
			autoResolveEscalations: this.deps.autoResolveEscalations,
			onEvent: (env) => this.emit(env),
		});
	}

	createCampaign(input: CreateCampaignInput): CampaignRecord {
		if (!input.goal?.trim()) {
			throw new Error("Campaign goal must not be empty");
		}
		const workspaceId = input.workspaceId?.trim() || undefined;
		const mountedWs = workspaceId ? this.deps.store.getWorkspace(workspaceId) : undefined;
		if (workspaceId && !mountedWs) {
			throw new Error(`Mounted workspace not found: ${workspaceId}`);
		}

		mkdirSync(this.deps.campaignsRoot, { recursive: true });
		let id = "";
		let campaignRootDir = "";
		for (let attempt = 0; attempt < 8; attempt += 1) {
			const candidateId = `cmp_${randomUUID().replace(/-/g, "")}`;
			const candidateDir = resolve(this.deps.campaignsRoot, candidateId);
			try {
				mkdirSync(candidateDir, { recursive: false });
				id = candidateId;
				campaignRootDir = candidateDir;
				break;
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code === "EEXIST" && attempt < 7) {
					continue;
				}
				throw err;
			}
		}
		const workspaceDir = resolve(campaignRootDir, "workspace");

		let record: CampaignRecord;
		try {
			let seededMeta:
				| {
						source: CampaignRecord["source"];
						baselineManifest: Record<string, { hash: string; size: number }>;
						skippedPaths: string[];
				  }
				| undefined;
			if (mountedWs) {
				const seeded = seedCampaignFromMount({
					mountRoot: mountedWs.rootPath,
					campaignWorkspaceDir: workspaceDir,
					managedRoots: [this.deps.campaignsRoot],
				});
				seededMeta = {
					source: {
						kind: "mount",
						workspaceId: mountedWs.workspaceId,
						workspaceName: mountedWs.name,
						rootPath: mountedWs.rootPath,
						baselineId: seeded.baselineId,
					},
					baselineManifest: seeded.baselineManifest,
					skippedPaths: seeded.skippedPaths,
				};
			}

			this.deps.publisher.initWorkspace(workspaceDir, { campaignId: id, goal: input.goal.trim() });

			const maxCostUsd = Math.max(0.01, Number(input.maxCostUsd ?? 2.0));
			const defaultMaxTokens = Math.max(2_000_000, Math.round(maxCostUsd * 5_000_000));
			const spec: CampaignSpec = {
				v: 1,
				id,
				goal: input.goal.trim(),
				includeOptimizations: input.includeOptimizations === true,
				enableForbiddenIp: input.enableForbiddenIp === true,
				presetId: input.presetId?.trim() || "rts-opc-standard-v1",
				...(workspaceId ? { workspaceId } : {}),
				maxTokens: input.maxTokens !== undefined ? Math.max(1_000, Math.round(input.maxTokens)) : defaultMaxTokens,
				maxCostUsd,
				maxConcurrency: Math.max(1, Math.min(8, Math.round(input.maxConcurrency ?? 3))),
				defaultProviderId: input.defaultProviderId?.trim() || "deepseek",
				defaultModelId: input.defaultModelId?.trim() || "deepseek-chat",
				requireBlueprintApproval: Boolean(input.requireBlueprintApproval),
				...(input.maxRepairRounds !== undefined
					? { maxRepairRounds: Math.max(0, Math.round(input.maxRepairRounds)) }
					: {}),
				...(input.enableLlmRedCritic !== undefined ? { enableLlmRedCritic: input.enableLlmRedCritic } : {}),
				createdAt: new Date().toISOString(),
			};

			record = this.deps.store.createCampaign(spec, workspaceDir, "draft");
			if (seededMeta) {
				this.deps.store.setCampaignM2Meta(id, seededMeta);
			} else {
				this.deps.store.setCampaignM2Meta(id, {
					source: { kind: "sandbox" },
					baselineManifest: {},
					skippedPaths: [],
				});
			}
			record = this.deps.store.getCampaign(id) ?? record;
			this.emit(this.deps.store.appendEvent(id, "campaign.state", { status: record.status, campaign: record }));
			return record;
		} catch (err) {
			rmSync(campaignRootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			throw err;
		}
	}

	getSnapshot(campaignId: string): CampaignSnapshot | undefined {
		const snap = this.deps.store.getSnapshot(campaignId, this.deps.governor.getActiveSlots(campaignId));
		if (!snap) return undefined;
		const units = [...(this.unitsByCampaign.get(campaignId)?.values() ?? [])];
		return {
			...snap,
			units,
		};
	}

	getStructuredDiff(campaignId: string): ThreadDiffFile[] {
		const campaign = this.deps.store.getCampaign(campaignId);
		if (!campaign) {
			throw new Error(`Campaign not found: ${campaignId}`);
		}
		const m2Meta = this.deps.store.getCampaignM2Meta(campaignId);
		return computeCampaignStructuredDiff(campaign.workspaceDir, m2Meta?.baselineManifest ?? {});
	}

	async applyCampaignToMount(
		campaignId: string,
		options?: { selectedPaths?: string[]; force?: boolean; expectedMountBase?: string; operationId?: string },
	): Promise<CampaignApplyResult> {
		const campaign = this.deps.store.getCampaign(campaignId);
		if (!campaign) {
			throw new Error(`Campaign not found: ${campaignId}`);
		}
		if (this.isCampaignBusy(campaignId)) {
			throw new CampaignBusyError(`Cannot apply campaign "${campaignId}" while status is ${campaign.status}`);
		}
		const m2Meta = this.deps.store.getCampaignM2Meta(campaignId);
		const source = m2Meta?.source;
		if (!source || source.kind !== "mount") {
			throw new Error(`Campaign "${campaignId}" is an isolated sandbox and is not bound to a mounted workspace`);
		}
		const ws = this.deps.store.getWorkspace(source.workspaceId);
		if (!ws) {
			throw new Error(`Mounted workspace no longer exists: ${source.workspaceId}`);
		}

		const result = await this.mountTx.applyCampaignRevision({
			campaignId,
			selectedPaths: options?.selectedPaths,
			force: options?.force,
			expectedMountBase: options?.expectedMountBase,
			operationId: options?.operationId,
			isCampaignBusy: () => this.isCampaignBusy(campaignId),
		});

		const updatedCampaign = this.deps.store.getCampaign(campaignId) ?? campaign;
		const sectors = this.deps.store.listSectors(campaignId);
		if (result.appliedPaths.length > 0) {
			this.syncPublishedBuildings(updatedCampaign, sectors, result.appliedPaths, result.revision);
		}
		this.emit(this.deps.store.appendEvent(campaignId, "campaign.applied", result));
		return result;
	}

	listCampaignMountRevisions(campaignId: string, options?: { activeOnly?: boolean }): CampaignMountRevisionRecord[] {
		return this.deps.store.listCampaignMountRevisions(campaignId, options);
	}

	previewCampaignRollback(campaignId: string, firstRevisionOrApplyId: string | number): CampaignRollbackPreview {
		if (this.isCampaignBusy(campaignId)) {
			return {
				kind: "blocked",
				campaignId,
				reason: "campaign_busy",
				detail: "Cannot preview rollback while campaign is active",
				paths: [],
			};
		}
		return this.mountTx.previewRollback(campaignId, firstRevisionOrApplyId);
	}

	async rollbackCampaignApply(
		campaignId: string,
		previewId: string,
		operationId?: string,
	): Promise<CampaignRollbackReceipt> {
		const receipt = await this.mountTx.executeRollback(campaignId, previewId, operationId, () =>
			this.isCampaignBusy(campaignId),
		);
		this.emit(this.deps.store.appendEvent(campaignId, "campaign.rolled_back", receipt));
		return receipt;
	}

	listPendingMountConflicts(campaignId?: string): PendingCampaignMountConflictRecord[] {
		return this.deps.store.listPendingCampaignMountConflicts(campaignId ? { campaignId } : undefined);
	}

	resolveCampaignMountConflict(campaignId: string, opId: string): boolean {
		return this.deps.store.resolvePendingCampaignMountConflict(opId, campaignId);
	}

	async deleteCampaign(campaignId: string, previewManager?: PreviewManager): Promise<boolean> {
		const campaign = this.deps.store.getCampaign(campaignId);
		if (!campaign) return false;
		if (
			this.runningCampaigns.has(campaignId) ||
			["scouting", "awaiting_blueprint", "running", "verifying"].includes(campaign.status)
		) {
			throw new CampaignBusyError(
				`Cannot delete active campaign "${campaignId}" (status=${campaign.status}); cancel first`,
			);
		}
		await previewManager?.stopPreview(campaignId).catch(() => {});
		this.unitsByCampaign.delete(campaignId);
		const deleted = this.deps.store.deleteCampaign(campaignId);
		const relCampaignDir = resolveCandidateToRelativeScope(this.deps.campaignsRoot, campaignId);
		if (relCampaignDir && relCampaignDir !== ".") {
			rmSync(join(this.deps.campaignsRoot, relCampaignDir), {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 60,
			});
		}
		return deleted;
	}

	compareWithThread(campaignId: string, threadId: string): NormalVsRtsComparison {
		const snap = this.getSnapshot(campaignId);
		if (!snap) {
			throw new Error(`Campaign not found: ${campaignId}`);
		}
		const thread = this.deps.store.getThread(threadId);
		if (!thread) {
			throw new Error(`Thread not found: ${threadId}`);
		}
		const rtsUsage = snap.usage ?? this.deps.store.getCampaignUsageSummary(campaignId);
		const sameWorkspace = Boolean(snap.source?.kind === "mount" && snap.source.workspaceId === thread.workspaceId);
		const rtsWall = rtsUsage.wallDurationMs ?? rtsUsage.totalDurationMs;
		const normalDur = thread.usage.totalDurationMs ?? 0;
		const normalCacheEligible =
			thread.usage.inputTokens + thread.usage.cacheReadTokens + thread.usage.cacheWriteTokens;
		const rtsCacheEligible = rtsUsage.inputTokens + rtsUsage.cacheReadTokens + rtsUsage.cacheWriteTokens;
		const completedSectorCount = snap.sectors.filter((s) => s.status === "completed").length;
		const uniqueFindings = new Map<string, VerificationFinding>();
		for (const f of snap.findings) {
			uniqueFindings.set(f.fingerprint || f.findingId, f);
		}
		const findingList = [...uniqueFindings.values()];
		const verifiedDefectsCount = findingList.filter((f) => f.severity === "P0" || f.severity === "P1").length;
		const repairedDefectsCount = findingList.filter((f) => f.status === "repaired").length;
		const openBlockingDefectsCount = findingList.filter(
			(f) => f.status === "open" && (f.severity === "P0" || f.severity === "P1"),
		).length;
		const speedupRatio = normalDur > 0 && rtsWall > 0 ? Number((normalDur / rtsWall).toFixed(2)) : null;

		return {
			sameWorkspace,
			...(sameWorkspace && snap.source?.kind === "mount" ? { workspaceId: snap.source.workspaceId } : {}),
			normal: {
				threadId: thread.threadId,
				title: thread.title,
				mainProviderId: thread.mainProviderId,
				mainModelId: thread.mainModelId,
				strategy: thread.strategy,
				permissionLevel: thread.permissionLevel,
				usage: thread.usage,
				completed: thread.status === "idle",
				wallDurationMs: normalDur,
				cacheEligibleInputTokens: normalCacheEligible,
			},
			rts: {
				campaignId: snap.campaign.id,
				goal: snap.campaign.goal,
				status: snap.campaign.status,
				defaultProviderId: snap.campaign.defaultProviderId,
				defaultModelId: snap.campaign.defaultModelId,
				sectorCount: snap.sectors.length,
				findingsCount: snap.findings.length,
				usage: rtsUsage,
				fog: snap.fog,
				completedSectorCount,
				verifiedDefectsCount,
				repairedDefectsCount,
				openBlockingDefectsCount,
				wallDurationMs: rtsWall,
				cacheEligibleInputTokens: rtsCacheEligible,
			},
			deltas: {
				costDeltaUsd: Number((rtsUsage.totalCostUsd - thread.usage.totalCostUsd).toFixed(6)),
				tokenDelta: rtsUsage.totalTokens - thread.usage.totalTokens,
				cacheHitDeltaPct: Number((rtsUsage.cacheHitPct - thread.usage.cacheHitPct).toFixed(1)),
				durationDeltaMs: rtsWall - normalDur,
				fogSavedEstimatedTokens: snap.fog.netSavedEstimatedTokens,
				fogSavingsPct: snap.fog.netSavingsPct,
				speedupRatio,
			},
		};
	}

	startCampaign(campaignId: string): Promise<CampaignRecord> {
		if (this.shuttingDown) {
			throw new CampaignBusyError("CampaignCoordinator is shutting down");
		}
		const existing = this.runningCampaigns.get(campaignId);
		if (existing) {
			return existing.promise;
		}
		const campaign = this.deps.store.getCampaign(campaignId);
		if (!campaign) {
			throw new Error(`Campaign not found: ${campaignId}`);
		}
		const controller = new AbortController();
		const promise = this.executeCampaign(campaignId, controller.signal).finally(() => {
			this.runningCampaigns.delete(campaignId);
		});
		this.runningCampaigns.set(campaignId, { controller, promise });
		return promise;
	}

	private emitTurnChanged(campaignId: string, turn: CampaignTurnRecord): void {
		this.emit(this.deps.store.appendEvent(campaignId, "turn.changed", { turn }));
	}

	async continueCampaign(
		input: ContinueCampaignInput,
	): Promise<{ turn: CampaignTurnRecord; idempotentReplay: boolean }> {
		if (this.shuttingDown) {
			throw new CampaignBusyError("CampaignCoordinator is shutting down");
		}
		const text = input.text?.trim();
		if (!text) {
			throw new Error("Follow-up message must not be empty");
		}
		const campaign = this.deps.store.getCampaign(input.campaignId);
		if (!campaign) {
			throw new Error(`Campaign not found: ${input.campaignId}`);
		}

		if (input.clientTurnId) {
			const existingTurn = this.deps.store.getCampaignTurnByClientId(input.campaignId, input.clientTurnId);
			if (existingTurn) {
				return { turn: existingTurn, idempotentReplay: true };
			}
		}

		if (campaign.status === "draft") {
			throw new CampaignBusyError(
				`Campaign "${input.campaignId}" has not been started yet; start the campaign before sending follow-ups`,
			);
		}
		if (
			this.runningCampaigns.has(input.campaignId) ||
			["scouting", "awaiting_blueprint", "running", "verifying"].includes(campaign.status)
		) {
			throw new CampaignBusyError(`Campaign "${input.campaignId}" is currently busy (${campaign.status})`);
		}

		const existingTurns = this.deps.store.listCampaignTurns(input.campaignId);
		const pendingTurn = existingTurns.find((t) => t.status === "running" || t.status === "awaiting_confirmation");
		if (pendingTurn) {
			throw new CampaignBusyError(
				`Turn "${pendingTurn.turnId}" is still ${pendingTurn.status}; resolve it before starting another turn`,
			);
		}

		if (input.expectedBaseRevision !== undefined && input.expectedBaseRevision !== campaign.revision) {
			throw new CampaignBusyError(
				`Campaign revision changed (expected rev-${input.expectedBaseRevision}, current rev-${campaign.revision})`,
			);
		}

		this.deps.store.ensureInitialCampaignTurn(campaign);
		const currentTurns = this.deps.store.listCampaignTurns(input.campaignId);
		const nextIndex = (currentTurns[currentTurns.length - 1]?.turnIndex ?? 1) + 1;
		const detectedIntent = classifyFollowUpIntent(text);
		const turnId = `trn_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const now = new Date().toISOString();

		if (detectedIntent === "question") {
			const turn = this.deps.store.insertCampaignTurn({
				turnId,
				campaignId: input.campaignId,
				...(input.clientTurnId ? { clientTurnId: input.clientTurnId } : {}),
				turnIndex: nextIndex,
				intent: "question",
				detectedIntent,
				text,
				baseRevision: campaign.revision,
				resultRevision: campaign.revision,
				status: "running",
				createdAt: now,
			});
			this.emitTurnChanged(input.campaignId, turn);

			const controller = new AbortController();
			const promise = this.executeQuestionTurn(input.campaignId, turn.turnId, controller.signal)
				.then(() => this.deps.store.getCampaign(input.campaignId)!)
				.finally(() => {
					this.runningCampaigns.delete(input.campaignId);
				});
			this.runningCampaigns.set(input.campaignId, { controller, promise });
			return { turn, idempotentReplay: false };
		}

		const awaitingTurn = this.deps.store.insertCampaignTurn({
			turnId,
			campaignId: input.campaignId,
			...(input.clientTurnId ? { clientTurnId: input.clientTurnId } : {}),
			turnIndex: nextIndex,
			intent: "change",
			detectedIntent,
			text,
			baseRevision: campaign.revision,
			status: "awaiting_confirmation",
			createdAt: now,
		});
		this.emitTurnChanged(input.campaignId, awaitingTurn);
		return { turn: awaitingTurn, idempotentReplay: false };
	}

	async resolveFollowUpTurn(
		campaignId: string,
		turnId: string,
		action: FollowUpConfirmAction,
	): Promise<CampaignTurnRecord> {
		if (this.shuttingDown) {
			throw new CampaignBusyError("CampaignCoordinator is shutting down");
		}
		const campaign = this.deps.store.getCampaign(campaignId);
		if (!campaign) {
			throw new Error(`Campaign not found: ${campaignId}`);
		}
		const turn = this.deps.store.getCampaignTurn(turnId);
		if (!turn || turn.campaignId !== campaignId) {
			throw new Error(`Turn not found: ${turnId}`);
		}
		if (turn.status !== "awaiting_confirmation") {
			throw new CampaignBusyError(`Turn "${turnId}" is already ${turn.status}`);
		}
		if (this.runningCampaigns.has(campaignId)) {
			throw new CampaignBusyError(`Campaign "${campaignId}" already has an active run`);
		}

		if (action === "cancel") {
			const cancelled = this.deps.store.updateCampaignTurn(turnId, {
				status: "cancelled",
				completedAt: new Date().toISOString(),
			});
			this.emitTurnChanged(campaignId, cancelled);
			return cancelled;
		}

		if (action === "switch_to_question") {
			const runningQa = this.deps.store.updateCampaignTurn(turnId, {
				intent: "question",
				status: "running",
				resultRevision: campaign.revision,
			});
			this.emitTurnChanged(campaignId, runningQa);

			const controller = new AbortController();
			const promise = this.executeQuestionTurn(campaignId, turnId, controller.signal)
				.then(() => this.deps.store.getCampaign(campaignId)!)
				.finally(() => {
					this.runningCampaigns.delete(campaignId);
				});
			this.runningCampaigns.set(campaignId, { controller, promise });
			return runningQa;
		}

		if (action === "confirm_write") {
			if (turn.baseRevision !== campaign.revision) {
				throw new CampaignBusyError(
					`Campaign revision changed since confirmation was requested (expected rev-${turn.baseRevision}, current rev-${campaign.revision}); cancel and resend against current revision`,
				);
			}
			const runningChange = this.deps.store.updateCampaignTurn(turnId, {
				intent: "change",
				status: "running",
			});
			this.emitTurnChanged(campaignId, runningChange);

			const controller = new AbortController();
			const promise = this.executeFollowUpChangeTurn(campaignId, turnId, controller.signal).finally(() => {
				this.runningCampaigns.delete(campaignId);
			});
			this.runningCampaigns.set(campaignId, { controller, promise });
			return runningChange;
		}

		throw new Error(`Unsupported follow-up confirmation action: ${String(action)}`);
	}

	async cancelCampaign(campaignId: string): Promise<CampaignRecord> {
		const active = this.runningCampaigns.get(campaignId);
		if (active) {
			active.controller.abort();
		}
		this.deps.decisionGate?.cancelCampaignDecisions(campaignId, "cancelled");
		for (const turn of this.deps.store.listCampaignTurns(campaignId)) {
			if (turn.status === "awaiting_confirmation") {
				const cancelled = this.deps.store.updateCampaignTurn(turn.turnId, {
					status: "cancelled",
					completedAt: new Date().toISOString(),
				});
				this.emitTurnChanged(campaignId, cancelled);
			}
		}
		if (active) {
			try {
				return await active.promise;
			} catch {
				// Return persisted state below.
			}
		}
		const updated = this.setCampaignStatus(campaignId, "cancelled", "Cancelled by commander");
		return updated;
	}

	private buildCampaignVerifyCallbacks(campaignId: string): RedBlueVerifyCallbacks {
		return {
			onCheckRun: (checkRun) => {
				const saved = this.deps.store.upsertRedBlueCheckRun(checkRun);
				this.emit(this.deps.store.appendEvent(campaignId, "redblue.check", { checkRun: saved }));
			},
			onArenaMessage: (arenaMessage) => {
				const saved = this.deps.store.appendRedBlueMessage(arenaMessage);
				this.emit(this.deps.store.appendEvent(campaignId, "redblue.message", { message: saved }));
			},
		};
	}

	async runManualVerification(campaignId: string): Promise<RedBlueVerificationResult> {
		const campaign = this.deps.store.getCampaign(campaignId);
		if (!campaign) {
			throw new Error(`Campaign not found: ${campaignId}`);
		}
		const campaignRoot = resolve(this.deps.campaignsRoot, campaignId);
		const sectors = this.deps.store.listSectors(campaignId);
		const controller = new AbortController();
		return await this.redBlueArena.verifyRevision({
			campaign,
			sectors,
			verifyRoot: join(campaignRoot, "verify"),
			sessionsRoot: join(campaignRoot, "sessions"),
			agentDir: join(campaignRoot, "agent-isolation"),
			round: 1,
			enableLlmRedCritic: campaign.enableLlmRedCritic ?? this.deps.enableLlmRedCritic,
			callbacks: this.buildCampaignVerifyCallbacks(campaignId),
			signal: controller.signal,
		});
	}

	private setCampaignStatus(
		campaignId: string,
		status: CampaignRecord["status"],
		errorMessage?: string,
	): CampaignRecord {
		let updated: CampaignRecord;
		if (status === "scouting") {
			this.deps.store.setCampaignM2Meta(campaignId, {
				startedAt: new Date().toISOString(),
				completedAt: undefined,
			});
			const claimed = this.deps.store.claimCampaignOwnership(campaignId, {
				ownerId: this.runtimeOwnerId,
				ownerPid: process.pid,
				status,
				runPhase: status,
				recoveryNote: null,
				errorMessage: errorMessage ?? null,
			});
			this.ownedCampaignGenerations.set(campaignId, claimed.ownerGeneration);
			updated = claimed.campaign;
		} else if (status === "awaiting_blueprint" || status === "running" || status === "verifying") {
			const gen = this.ownedCampaignGenerations.get(campaignId);
			if (gen === undefined) {
				const claimed = this.deps.store.claimCampaignOwnership(campaignId, {
					ownerId: this.runtimeOwnerId,
					ownerPid: process.pid,
					status,
					runPhase: status,
					errorMessage: errorMessage ?? null,
				});
				this.ownedCampaignGenerations.set(campaignId, claimed.ownerGeneration);
				updated = claimed.campaign;
			} else {
				const ok = this.deps.store.updateOwnedCampaign(campaignId, this.runtimeOwnerId, gen, {
					status,
					runPhase: status,
					errorMessage: errorMessage ?? null,
				});
				if (!ok) {
					this.ownedCampaignGenerations.delete(campaignId);
					throw new StaleOwnerError(`Lost ownership generation on campaign ${campaignId}`);
				}
				updated = this.deps.store.getCampaign(campaignId)!;
			}
		} else if (status === "completed" || status === "failed" || status === "cancelled" || status === "interrupted") {
			const completedAt = new Date().toISOString();
			const gen = this.ownedCampaignGenerations.get(campaignId);
			if (gen !== undefined) {
				const released = this.deps.store.releaseOwnedCampaign(campaignId, this.runtimeOwnerId, gen, {
					status,
					runPhase: status,
					errorMessage: errorMessage ?? null,
					completedAt,
				});
				this.ownedCampaignGenerations.delete(campaignId);
				if (!released) {
					throw new StaleOwnerError(`Lost ownership generation releasing campaign ${campaignId}`);
				}
				updated = this.deps.store.getCampaign(campaignId)!;
			} else {
				const cur = this.deps.store.getCampaign(campaignId);
				if (!cur) {
					throw new Error(`Campaign not found: ${campaignId}`);
				}
				if (cur.ownerId && cur.ownerId !== this.runtimeOwnerId) {
					throw new StaleOwnerError(`Campaign ${campaignId} is owned by ${cur.ownerId}`);
				}
				if (cur.ownerId === this.runtimeOwnerId) {
					const released = this.deps.store.releaseOwnedCampaign(
						campaignId,
						this.runtimeOwnerId,
						cur.ownerGeneration ?? 0,
						{
							status,
							runPhase: status,
							errorMessage: errorMessage ?? null,
							completedAt,
						},
					);
					if (!released) {
						throw new StaleOwnerError(`Lost ownership generation on campaign ${campaignId}`);
					}
					updated = this.deps.store.getCampaign(campaignId)!;
				} else {
					const fenced = this.deps.store.transitionUnownedCampaignStatus(
						campaignId,
						cur.ownerGeneration ?? 0,
						status,
						errorMessage,
						completedAt,
					);
					if (!fenced) {
						throw new StaleOwnerError(`Campaign ${campaignId} ownership changed concurrently`);
					}
					updated = fenced;
				}
			}
		} else {
			updated = this.deps.store.updateCampaignStatus(campaignId, status, errorMessage);
		}
		this.emit(this.deps.store.appendEvent(campaignId, "campaign.state", { status, campaign: updated }));
		return updated;
	}

	async closeAll(): Promise<{ unsettledIds: string[]; settledAll: Promise<void> }> {
		this.shuttingDown = true;
		const active = [...this.runningCampaigns.entries()];
		const settledCampaigns = new Set<string>();
		const drains = new Map<string, Promise<void>>();
		for (const [campaignId, entry] of active) {
			entry.controller.abort();
			this.deps.decisionGate?.cancelCampaignDecisions(campaignId, "cancelled");
			drains.set(
				campaignId,
				entry.promise
					.then(
						() => undefined,
						() => undefined,
					)
					.finally(() => {
						settledCampaigns.add(campaignId);
					}),
			);
		}
		const allDrains = Promise.allSettled([...drains.values()]).then(() => undefined);
		if (drains.size > 0) {
			await Promise.race([allDrains, new Promise<void>((r) => setTimeout(r, 4000))]);
		}
		const releaseCampaignClaim = (campaignId: string, gen: number): void => {
			try {
				this.deps.store.releaseOwnedCampaign(campaignId, this.runtimeOwnerId, gen, {
					status: "interrupted",
					runPhase: "interrupted",
				});
			} catch {
				// Ignore release errors during shutdown.
			}
			if (this.ownedCampaignGenerations.get(campaignId) === gen) {
				this.ownedCampaignGenerations.delete(campaignId);
			}
		};
		const unsettledSet = new Set<string>();
		const deferredReleases: Promise<void>[] = [];
		for (const [campaignId, drain] of drains.entries()) {
			if (!settledCampaigns.has(campaignId)) {
				unsettledSet.add(campaignId);
				const ownedGen = this.ownedCampaignGenerations.get(campaignId);
				if (ownedGen !== undefined) {
					deferredReleases.push(
						drain.finally(() => {
							releaseCampaignClaim(campaignId, ownedGen);
						}),
					);
				}
			}
		}
		for (const [campaignId, gen] of [...this.ownedCampaignGenerations.entries()]) {
			if (!unsettledSet.has(campaignId)) {
				releaseCampaignClaim(campaignId, gen);
			}
		}
		return {
			unsettledIds: [...unsettledSet],
			settledAll: Promise.allSettled([allDrains, ...deferredReleases]).then(() => undefined),
		};
	}

	private syncPublishedBuildings(
		campaign: CampaignRecord,
		sectors: readonly SectorBlueprint[],
		candidatePaths: readonly string[],
		revision: number,
	): void {
		const projectId = campaign.source?.kind === "mount" ? campaign.source.workspaceId : campaign.workspaceId;
		if (!projectId) return;
		const uniquePaths = [
			...new Set(candidatePaths.map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "").trim()).filter(Boolean)),
		].filter((p) => p !== ".rts-campaign.json");
		for (const relPath of uniquePaths) {
			const ownerSector = sectors.find((s) =>
				s.writeRoots.some((wr) => {
					const normWr = wr.replace(/\\/g, "/").replace(/^\.\//, "").trim();
					return normWr === "." || relPath === normWr || relPath.startsWith(`${normWr}/`);
				}),
			);
			this.deps.store.registerProjectBuilding({
				projectId,
				primaryPath: relPath,
				...(ownerSector ? { label: ownerSector.name } : {}),
				sessionId: campaign.id,
				sessionKind: "rts",
				revision,
				summary: (ownerSector?.objective ?? campaign.goal).slice(0, 120),
				status: "stable",
			});
		}
	}

	private saveAndEmitSector(campaignId: string, sector: SectorBlueprint): void {
		sector.updatedAt = new Date().toISOString();
		this.eventLog.commitAndPublish((append) => {
			this.deps.store.upsertSector(campaignId, sector);
			append(campaignId, "sector.state", { sector });
			const telemetry = this.deps.store.getModuleTelemetry(campaignId, sector.sectorId);
			if (telemetry) {
				append(campaignId, "module.telemetry", { module: telemetry });
			}
		});
		const cb = this.sectorChangeCallbacks.get(campaignId);
		if (cb) {
			try {
				cb({ ...sector });
			} catch {
				// Ignore listener callback errors during sector update.
			}
		}
	}

	async executeParallelSectorsOnWorkingCopy(params: {
		parentThreadId: string;
		turnId?: string;
		workspaceId: string;
		sourceWorkingDir: string;
		goal: string;
		sectors: SectorBlueprintInput[];
		providerId: string;
		modelId: string;
		maxConcurrency?: number;
		acquireSlot?: (signal: AbortSignal) => Promise<() => void>;
		maxTokens?: number;
		maxCostUsd?: number;
		enableVerification?: boolean;
		signal?: AbortSignal;
		onPlanReady?: (campaignId: string, sectors: SectorBlueprint[]) => void;
		onSectorChanged?: (campaignId: string, sector: SectorBlueprint) => void;
	}): Promise<ParallelSectorsExecutionResult> {
		if (this.shuttingDown) {
			throw new CampaignBusyError("CampaignCoordinator is shutting down");
		}
		if (!params.goal?.trim()) {
			throw new BlueprintValidationError("Parallel goal must not be empty");
		}
		const sourceWorkingDir = resolve(params.sourceWorkingDir);
		if (!existsSync(sourceWorkingDir)) {
			throw new Error(`Source working directory does not exist: ${sourceWorkingDir}`);
		}
		const mountedWs = this.deps.store.getWorkspace(params.workspaceId);
		if (!mountedWs) {
			throw new Error(`Workspace not found: ${params.workspaceId}`);
		}

		const validatedSectors = validateBlueprint(params.sectors, { allowOverlappingUnordered: true });
		for (const sec of validatedSectors) {
			for (const wr of sec.writeRoots) {
				if (matchesSkippedOrExcluded(wr, new Set())) {
					throw new BlueprintValidationError(`Protected or excluded writeRoot is not permitted: "${wr}"`);
				}
			}
			for (const rr of sec.readRoots) {
				if (matchesSkippedOrExcluded(rr, new Set())) {
					throw new BlueprintValidationError(`Protected or excluded readRoot is not permitted: "${rr}"`);
				}
			}
		}

		mkdirSync(this.deps.campaignsRoot, { recursive: true });
		let id = "";
		let campaignRootDir = "";
		for (let attempt = 0; attempt < 8; attempt += 1) {
			const candidateId = `cmp_${randomUUID().replace(/-/g, "")}`;
			const candidateDir = resolve(this.deps.campaignsRoot, candidateId);
			try {
				mkdirSync(candidateDir, { recursive: false });
				id = candidateId;
				campaignRootDir = candidateDir;
				break;
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code === "EEXIST" && attempt < 7) {
					continue;
				}
				throw err;
			}
		}
		const workspaceDir = resolve(campaignRootDir, "workspace");

		let seededMeta:
			| {
					baselineId: string;
					baselineManifest: Record<string, { hash: string; size: number }>;
					skippedPaths: string[];
			  }
			| undefined;
		let record: CampaignRecord;
		try {
			seededMeta = seedCampaignFromMount({
				mountRoot: sourceWorkingDir,
				campaignWorkspaceDir: workspaceDir,
				managedRoots: [this.deps.campaignsRoot],
			});
			this.deps.publisher.initWorkspace(workspaceDir, {
				campaignId: id,
				goal: params.goal.trim(),
				parentThreadId: params.parentThreadId,
			});

			const maxCostUsd = Math.max(0.01, Number(params.maxCostUsd ?? 2.0));
			const defaultMaxTokens = Math.max(2_000_000, Math.round(maxCostUsd * 5_000_000));
			const spec: CampaignSpec = {
				v: 1,
				id,
				goal: params.goal.trim(),
				presetId: "rts-opc-standard-v1",
				workspaceId: mountedWs.workspaceId,
				maxTokens:
					params.maxTokens !== undefined ? Math.max(1_000, Math.round(params.maxTokens)) : defaultMaxTokens,
				maxCostUsd,
				maxConcurrency: Math.max(1, Math.min(8, Math.round(params.maxConcurrency ?? 3))),
				defaultProviderId: params.providerId.trim() || "deepseek",
				defaultModelId: params.modelId.trim() || "deepseek-chat",
				requireBlueprintApproval: false,
				enableLlmRedCritic: Boolean(params.enableVerification),
				createdAt: new Date().toISOString(),
			};

			record = this.deps.store.createCampaign(spec, workspaceDir, "draft");
			this.deps.store.setCampaignM2Meta(id, {
				source: {
					kind: "mount",
					workspaceId: mountedWs.workspaceId,
					workspaceName: mountedWs.name,
					rootPath: sourceWorkingDir,
					baselineId: seededMeta.baselineId,
				},
				baselineManifest: seededMeta.baselineManifest,
				skippedPaths: seededMeta.skippedPaths,
				parentThreadId: params.parentThreadId,
				hiddenFromList: true,
			});
			record = this.deps.store.getCampaign(id) ?? record;
		} catch (err) {
			rmSync(campaignRootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			throw err;
		}

		const localController = new AbortController();
		const onOuterAbort = () => localController.abort();
		if (params.signal) {
			if (params.signal.aborted) {
				localController.abort();
			} else {
				params.signal.addEventListener("abort", onOuterAbort, { once: true });
			}
		}
		if (params.onSectorChanged) {
			this.sectorChangeCallbacks.set(id, (sector) => params.onSectorChanged!(id, sector));
		}

		const stagingRoot = join(campaignRootDir, "staging");
		const verifyRoot = join(campaignRootDir, "verify");
		const sessionsRoot = join(campaignRootDir, "sessions");
		const agentDir = join(campaignRootDir, "agent-isolation");

		const runPromise = (async (): Promise<ParallelSectorsExecutionResult> => {
			let sectors: SectorBlueprint[] = [];
			let finalStatus: "completed" | "failed" | "cancelled" = "completed";
			let errorMessage: string | undefined;

			try {
				if (localController.signal.aborted) {
					finalStatus = "cancelled";
					errorMessage = "Cancelled before parallel dispatch started";
					this.setCampaignStatus(id, "cancelled", errorMessage);
				} else {
					const activeCampaign = {
						...this.setCampaignStatus(id, "running"),
						goal: params.goal.trim(),
					};
					sectors = validatedSectors.map((b) => ({
						...b,
						status: b.dependsOn.length === 0 ? "ready" : "pending",
						hp: 100,
						maxHp: 100,
						updatedAt: new Date().toISOString(),
					}));
					for (const sec of sectors) {
						this.saveAndEmitSector(id, sec);
					}
					params.onPlanReady?.(
						id,
						sectors.map((s) => ({ ...s })),
					);

					await this.scheduleSectors(
						activeCampaign,
						sectors,
						stagingRoot,
						sessionsRoot,
						agentDir,
						localController.signal,
						params.turnId,
						params.acquireSlot,
					);

					if (localController.signal.aborted) {
						finalStatus = "cancelled";
						errorMessage = "Cancelled during parallel sector execution";
						this.setCampaignStatus(id, "cancelled", errorMessage);
					} else {
						const anyFailed = sectors.some((s) => s.status === "failed" || s.status === "blocked");
						if (anyFailed) {
							finalStatus = "failed";
							const errText = sectors
								.filter((s) => s.lastError)
								.map((s) => `${s.sectorId}: ${s.lastError}`)
								.join("; ");
							errorMessage = errText || "One or more parallel sectors failed";
							this.setCampaignStatus(id, "failed", errorMessage);
						} else if (params.enableVerification) {
							this.setCampaignStatus(id, "verifying");
							const verifyOutcome = await this.runVerificationAndRepairLoop(
								activeCampaign,
								sectors,
								stagingRoot,
								verifyRoot,
								sessionsRoot,
								agentDir,
								localController.signal,
								params.turnId,
							);
							if (verifyOutcome.status === "cancelled" || localController.signal.aborted) {
								finalStatus = "cancelled";
								errorMessage = verifyOutcome.message ?? "Cancelled during verification";
								this.setCampaignStatus(id, "cancelled", errorMessage);
							} else if (verifyOutcome.status === "failed") {
								finalStatus = "failed";
								errorMessage = verifyOutcome.message ?? "Verification failed";
								this.setCampaignStatus(id, "failed", errorMessage);
							} else {
								this.setCampaignStatus(id, "completed");
							}
						} else {
							this.setCampaignStatus(id, "completed");
						}
					}
				}
			} catch (error) {
				if (localController.signal.aborted) {
					finalStatus = "cancelled";
					errorMessage = "Cancelled during parallel execution";
					try {
						this.setCampaignStatus(id, "cancelled", errorMessage);
					} catch {
						// Ignore status errors during abort settle
					}
				} else {
					finalStatus = "failed";
					errorMessage = error instanceof Error ? error.message : String(error);
					try {
						this.setCampaignStatus(id, "failed", errorMessage);
					} catch {
						// Ignore status errors during failure settle
					}
				}
			} finally {
				this.sectorChangeCallbacks.delete(id);
				params.signal?.removeEventListener("abort", onOuterAbort);
			}

			const finalCamp = this.deps.store.getCampaign(id) ?? record;
			const diff =
				finalStatus === "completed"
					? computeCampaignStructuredDiff(workspaceDir, seededMeta!.baselineManifest)
					: [];
			const usage = this.deps.store.getCampaignUsageSummary(id);
			return {
				status: finalStatus,
				campaignId: id,
				revision: finalCamp.revision,
				campaignWorkspaceDir: workspaceDir,
				baselineManifest: seededMeta!.baselineManifest,
				skippedPaths: seededMeta!.skippedPaths,
				sectors,
				diff,
				usage,
				...(errorMessage ? { errorMessage } : {}),
			};
		})();

		const trackedCampaignPromise = runPromise.then(
			() => this.deps.store.getCampaign(id) ?? record,
			() => this.deps.store.getCampaign(id) ?? record,
		);
		this.runningCampaigns.set(id, { controller: localController, promise: trackedCampaignPromise });
		try {
			return await runPromise;
		} finally {
			this.runningCampaigns.delete(id);
		}
	}

	private buildCampaignTurnDelivery(params: {
		campaign: CampaignRecord;
		turnId: string;
		turnKind: "initial" | "change" | "question";
		resultStatus: "completed" | "failed" | "cancelled";
		resultRevision: number;
		sectors: readonly SectorBlueprint[];
		findings: readonly VerificationFinding[];
		diff: readonly ThreadDiffFile[];
		modelAnswer?: string;
		errorMessage?: string;
		completedAt: string;
	}): { assistantResponse: string; delivery: TurnDeliverySummary } {
		const {
			campaign,
			turnId,
			turnKind,
			resultStatus,
			resultRevision,
			sectors,
			findings,
			diff,
			modelAnswer,
			errorMessage,
			completedAt,
		} = params;

		if (turnKind === "question") {
			const trimmed = (modelAnswer ?? "").trim();
			const generatedFallback = !trimmed;
			const directAnswer =
				resultStatus === "completed"
					? trimmed || "本轮未生成回答，你可以点击重试继续。"
					: resultStatus === "cancelled"
						? trimmed || "已停止本轮只读分析。"
						: trimmed || `本轮分析失败：${errorMessage || "未知错误"}`;
			return {
				assistantResponse: directAnswer,
				delivery: {
					turnId,
					outcome: resultStatus,
					directAnswer,
					...(generatedFallback ? { generatedFallbackAnswer: true } : {}),
					changedFiles: [],
					totalPendingFilesCount: 0,
					checks: [],
					writeState: "no_changes",
					nextAction:
						resultStatus === "failed" || generatedFallback
							? { kind: "retry", label: "重试本轮" }
							: { kind: "none", label: "" },
					completedAt,
				},
			};
		}

		const isMounted = campaign.source?.kind === "mount";
		const appliedRevision = campaign.source?.kind === "mount" ? campaign.source.appliedRevision : undefined;
		const changedFiles: TurnDeliveryFileRecord[] = diff.map((d) => ({
			path: d.path,
			action: d.status,
			location: isMounted && appliedRevision === resultRevision ? "workspace" : "isolated",
		}));
		const writeState: TurnDeliveryWriteState =
			changedFiles.length === 0
				? "no_changes"
				: isMounted
					? appliedRevision === resultRevision
						? "applied"
						: "isolated_pending_apply"
					: "isolated_pending_apply";

		const repairedCount = findings.filter((f) => f.status === "repaired").length;
		const openBlockingCount = findings.filter(
			(f) => f.status === "open" && (f.severity === "P0" || f.severity === "P1"),
		).length;
		const openP2Count = findings.filter((f) => f.status === "open" && f.severity === "P2").length;

		const checks: TurnDeliveryCheckRecord[] = [];
		const wave1Findings = findings.filter((f) => f.wave === 1);
		if (wave1Findings.length > 0) {
			const openWave1 = wave1Findings.filter((f) => f.status === "open");
			checks.push({
				name: "红蓝自动化验证",
				status: openWave1.length > 0 ? "failed" : "passed",
				summary:
					openWave1.length > 0
						? `仍有 ${openWave1.length} 项阻塞问题`
						: `已验证通过（含 ${wave1Findings.filter((f) => f.status === "repaired").length} 项修复）`,
			});
		} else if (sectors.length > 0 && resultStatus === "completed") {
			checks.push({
				name: "红蓝基础验证",
				status: openBlockingCount > 0 ? "failed" : "passed",
				summary:
					openBlockingCount > 0
						? `开放严重缺陷 ${openBlockingCount} 条`
						: repairedCount > 0
							? `完成 ${repairedCount} 项修复，无开放严重缺陷`
							: "基础检查未发现阻塞缺陷",
			});
		}

		const filePreview = changedFiles
			.slice(0, 5)
			.map((f) => f.path)
			.join("、");
		const fileSuffix =
			changedFiles.length === 0
				? "未改动项目文件"
				: `共涉及 ${changedFiles.length} 个文件（${filePreview}${changedFiles.length > 5 ? ` 等 ${changedFiles.length} 个` : ""}）`;
		const locationNote =
			changedFiles.length === 0
				? "未修改原项目。"
				: writeState === "applied"
					? "改动已写回原项目。"
					: isMounted
						? "改动目前保存在隔离副本中，尚未修改原项目，确认无误后可点击「写回原项目」。"
						: "改动已生成在当前独立沙盘工作区中，可点击文件名直接查看或预览。";

		const sectorNames = sectors.map((s) => s.name).join("、") || "执行模块";
		let directAnswer: string;
		if (resultStatus === "completed") {
			directAnswer = `${turnKind === "initial" ? "已完成初始并行构建" : "已按本轮指令完成局部改造"}（版本 rev-${resultRevision}，负责模块：${sectorNames}）。${fileSuffix}；红蓝审查累计处理 ${repairedCount} 项修复，当前开放严重缺陷 ${openBlockingCount} 条${openP2Count > 0 ? `，轻微建议 ${openP2Count} 条` : ""}。${locationNote}`;
		} else if (resultStatus === "cancelled") {
			directAnswer = `已停止本轮执行（当前版本 rev-${resultRevision}）。${fileSuffix}；${locationNote}`;
		} else {
			directAnswer = `本轮执行未能完成：${errorMessage || "未知错误"}（版本 rev-${resultRevision}）。${fileSuffix}；${locationNote}`;
		}

		const htmlPreviewTarget = changedFiles.find(
			(f) => f.action !== "deleted" && /\.(?:html?|svg)$/i.test(f.path),
		)?.path;
		const nextAction: TurnDeliverySummary["nextAction"] =
			writeState === "isolated_pending_apply" && isMounted && resultStatus === "completed"
				? { kind: "apply_to_workspace", label: "写回原项目" }
				: htmlPreviewTarget
					? { kind: "preview_file", label: "预览页面", targetPath: htmlPreviewTarget }
					: changedFiles.length > 0
						? { kind: "open_diff", label: "查看变更" }
						: resultStatus === "failed"
							? { kind: "retry", label: "重试本轮" }
							: { kind: "none", label: "" };

		return {
			assistantResponse: directAnswer,
			delivery: {
				turnId,
				outcome: resultStatus,
				directAnswer,
				generatedFallbackAnswer: true,
				changedFiles,
				totalPendingFilesCount: writeState === "isolated_pending_apply" ? changedFiles.length : 0,
				checks,
				writeState,
				...(changedFiles.length > 0 ? { artifactLocation: campaign.workspaceDir } : {}),
				nextAction,
				completedAt,
			},
		};
	}

	private async executeCampaign(campaignId: string, signal: AbortSignal): Promise<CampaignRecord> {
		const campaign = this.deps.store.getCampaign(campaignId);
		if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
		const existingTurns = this.deps.store.listCampaignTurns(campaignId);
		const lastExecTurn = [...existingTurns]
			.reverse()
			.find((t) => t.intent === "initial" || (t.intent === "change" && t.status !== "awaiting_confirmation"));
		if (
			campaign.status !== "draft" &&
			lastExecTurn &&
			lastExecTurn.intent === "change" &&
			(lastExecTurn.status === "failed" || lastExecTurn.status === "cancelled")
		) {
			const expectedRev = lastExecTurn.resultRevision ?? lastExecTurn.baseRevision;
			if (campaign.revision !== expectedRev) {
				throw new CampaignBusyError(
					`Cannot retry incremental turn "${lastExecTurn.turnId}": campaign revision drifted from rev-${expectedRev} to rev-${campaign.revision}`,
				);
			}
			const resumedTurn = this.deps.store.updateCampaignTurn(lastExecTurn.turnId, {
				status: "running",
				errorMessage: undefined,
				completedAt: undefined,
			});
			this.emitTurnChanged(campaignId, resumedTurn);
			return await this.executeFollowUpChangeTurn(campaignId, resumedTurn.turnId, signal);
		}

		const isRetry = campaign.status !== "draft";
		const initialTurn = this.deps.store.ensureInitialCampaignTurn(campaign);
		const runningInitial = this.deps.store.updateCampaignTurn(initialTurn.turnId, {
			status: "running",
			errorMessage: undefined,
			completedAt: undefined,
		});
		this.emitTurnChanged(campaignId, runningInitial);

		const result = await this.runExecutionPipeline({
			campaignId,
			campaign,
			signal,
			resetPriorSectors: isRetry,
			turnId: runningInitial.turnId,
		});

		const turnStatus =
			result.status === "completed" ? "completed" : result.status === "cancelled" ? "cancelled" : "failed";
		const completedAt = result.completedAt ?? new Date().toISOString();
		const sectors = this.deps.store.listSectors(campaignId);
		const findings = this.deps.store.listFindings(campaignId);
		const diff = this.getStructuredDiff(campaignId);
		const liveCampaign = this.deps.store.getCampaign(campaignId) ?? result;
		const summary = this.buildCampaignTurnDelivery({
			campaign: liveCampaign,
			turnId: runningInitial.turnId,
			turnKind: "initial",
			resultStatus: turnStatus,
			resultRevision: liveCampaign.revision,
			sectors,
			findings,
			diff,
			errorMessage: result.errorMessage,
			completedAt,
		});

		const updatedTurn = this.deps.store.updateCampaignTurn(runningInitial.turnId, {
			status: turnStatus,
			resultRevision: liveCampaign.revision,
			assistantResponse: summary.assistantResponse,
			delivery: summary.delivery,
			errorMessage: result.errorMessage,
			completedAt,
		});
		this.emitTurnChanged(campaignId, updatedTurn);
		return result;
	}

	private async executeQuestionTurn(campaignId: string, turnId: string, signal: AbortSignal): Promise<void> {
		const campaign = this.deps.store.getCampaign(campaignId);
		const turn = this.deps.store.getCampaignTurn(turnId);
		if (!campaign || !turn) return;

		const campaignRoot = resolve(this.deps.campaignsRoot, campaignId);
		const qaStaging = join(campaignRoot, "staging", `qa-${turnId}`);
		const sessionsRoot = join(campaignRoot, "sessions");
		const agentDir = join(campaignRoot, "agent-isolation");

		const rawScoutMember =
			this.deps.barracks.findMemberForRole("blue", "scout") ??
			({
				id: "blue-scout",
				name: "Recon Scout",
				adapterType: "pi-model",
				faction: "blue",
				role: "scout",
				providerId: campaign.defaultProviderId,
				modelId: campaign.defaultModelId,
				systemPrompt: "You are a strictly read-only RTS Campaign Analyst.",
				allowedTools: ["read", "grep", "find", "ls"],
				budgetSharePct: 20,
			} satisfies SquadMemberProfile);
		const member = {
			...this.resolveEffectiveMember(rawScoutMember, campaign),
			allowedTools: ["read", "grep", "find", "ls"],
		};

		const sectors = this.deps.store.listSectors(campaignId);
		const findings = this.deps.store.listFindings(campaignId);
		const usage = this.deps.store.getCampaignUsageSummary(campaignId);
		const mountRootPath = campaign.source?.kind === "mount" ? campaign.source.rootPath : undefined;

		let releaseSlot: (() => void) | undefined;
		let qaReservationId: string | undefined;
		let stagingCreated = false;
		let handledTurnUpdate = false;
		try {
			const qaSector: SectorBlueprintInput = {
				sectorId: turnId,
				name: "Read-Only Q&A Analyst",
				role: "scout",
				objective: turn.text,
				dependsOn: [],
				readRoots: ["."],
				writeRoots: [],
				contracts: [],
				acceptanceChecks: [],
			};
			const qaRes = this.deps.governor.reserve({
				campaignId,
				workerId: member.id,
				sectorId: qaSector.sectorId,
				estimatedTokens: 1,
				estimatedCostUsd: 0.000001,
			});
			qaReservationId = qaRes.reservationId;

			await this.deps.publisher.prepareStagingView(campaignId, campaign.workspaceDir, qaStaging, campaign.revision);
			stagingCreated = true;
			releaseSlot = await this.deps.governor.acquirePowerSlot(campaignId, signal);

			const findingsDigest =
				findings.length > 0
					? findings
							.map(
								(f) =>
									`- [${f.severity} · Wave ${f.wave} · ${f.status}] ${f.filePath}${f.lineStart ? `:${f.lineStart}` : ""}: ${f.summary}`,
							)
							.join("\n")
					: "- None recorded";
			const sectorsDigest =
				sectors.length > 0
					? sectors
							.map(
								(s) =>
									`- ${s.name} (${s.sectorId}): ${s.status}, HP ${s.hp}/${s.maxHp}, writes=[${s.writeRoots.join(", ")}]`,
							)
							.join("\n")
					: "- No sectors executed yet";
			const qaPrompt = [
				`You are answering a strictly READ-ONLY follow-up question from the Commander about this RTS campaign (revision rev-${campaign.revision}).`,
				`Rules: Do NOT modify or create any files. Inspect workspace files read-only if needed, cite exact file paths/lines and verified metrics, and reply clearly in the user's language (concise Markdown).`,
				`Campaign Goal: ${campaign.goal}`,
				`Recorded Usage: ${usage.steps} steps, ${usage.totalTokens} tokens, $${usage.totalCostUsd.toFixed(4)}, ${usage.cacheHitPct.toFixed(1)}% cache hit`,
				`Sectors:\n${sectorsDigest}`,
				`Red-Team Findings:\n${findingsDigest}`,
				`Commander Question:\n${turn.text}`,
			].join("\n\n");

			const worker = this.createWorker(member);
			const attemptId = `qa-${turnId}`;
			const res = await worker.run(
				{
					campaignId,
					runId: attemptId,
					attemptId,
					phase: "qa",
					turnId,
					sector: qaSector,
					goal: campaign.goal,
					member,
					workspaceDir: campaign.workspaceDir,
					stagingDir: qaStaging,
					baseRevision: campaign.revision,
					neighborContracts: [],
					sessionDir: join(sessionsRoot, attemptId),
					agentDir,
					...(mountRootPath ? { mountRootPath } : {}),
					overridePrompt: qaPrompt,
				},
				signal,
			);

			const workerReservations = this.deps.store
				.listReservations(campaignId)
				.filter((r) => r.sectorId === qaSector.sectorId && r.reservationId !== qaReservationId);
			if (workerReservations.some((r) => r.status === "settled")) {
				this.deps.governor.release(qaReservationId);
			} else {
				this.deps.governor.settle(
					qaReservationId,
					Math.max(0, res.totalTokens || 0),
					Math.max(0, res.totalCostUsd || 0),
				);
			}
			qaReservationId = undefined;

			const qaTurnStatus =
				signal.aborted || res.status === "cancelled"
					? "cancelled"
					: res.status === "completed"
						? "completed"
						: "failed";
			const qaCompletedAt = new Date().toISOString();
			const qaSummary = this.buildCampaignTurnDelivery({
				campaign,
				turnId,
				turnKind: "question",
				resultStatus: qaTurnStatus,
				resultRevision: campaign.revision,
				sectors,
				findings,
				diff: [],
				modelAnswer: res.assistantText,
				errorMessage: res.errorMessage,
				completedAt: qaCompletedAt,
			});
			const finishedTurn = this.deps.store.updateCampaignTurn(turnId, {
				status: qaTurnStatus,
				resultRevision: campaign.revision,
				assistantResponse: qaSummary.assistantResponse,
				delivery: qaSummary.delivery,
				...(res.status !== "completed" ? { errorMessage: res.errorMessage ?? `Q&A ${res.status}` } : {}),
				completedAt: qaCompletedAt,
			});
			this.emitTurnChanged(campaignId, finishedTurn);
			handledTurnUpdate = true;
		} catch (error) {
			if (!handledTurnUpdate) {
				const msg = error instanceof Error ? error.message : String(error);
				const qaErrStatus = signal.aborted ? "cancelled" : "failed";
				const qaErrAt = new Date().toISOString();
				const qaErrSummary = this.buildCampaignTurnDelivery({
					campaign,
					turnId,
					turnKind: "question",
					resultStatus: qaErrStatus,
					resultRevision: campaign.revision,
					sectors,
					findings,
					diff: [],
					errorMessage: msg,
					completedAt: qaErrAt,
				});
				const failedTurn = this.deps.store.updateCampaignTurn(turnId, {
					status: qaErrStatus,
					resultRevision: campaign.revision,
					assistantResponse: qaErrSummary.assistantResponse,
					delivery: qaErrSummary.delivery,
					errorMessage: msg,
					completedAt: qaErrAt,
				});
				this.emitTurnChanged(campaignId, failedTurn);
			}
		} finally {
			if (qaReservationId) {
				try {
					this.deps.governor.release(qaReservationId);
				} catch {
					// Ignore release errors during cleanup.
				}
			}
			if (releaseSlot) {
				releaseSlot();
			}
			if (stagingCreated) {
				try {
					rmSync(qaStaging, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
				} catch {
					// Ignore staging cleanup errors during background QA teardown.
				}
			}
		}
	}

	private async executeFollowUpChangeTurn(
		campaignId: string,
		turnId: string,
		signal: AbortSignal,
	): Promise<CampaignRecord> {
		const campaign = this.deps.store.getCampaign(campaignId);
		const turn = this.deps.store.getCampaignTurn(turnId);
		if (!campaign || !turn) {
			throw new Error(`Campaign or turn not found: ${campaignId} / ${turnId}`);
		}

		const incrementalGoal = [
			`Incremental follow-up modification on existing campaign workspace (base rev-${turn.baseRevision}):`,
			turn.text,
			`Original campaign goal (preserve working structure unless requested to change): ${campaign.goal}`,
			`Scope rule: reuse the existing files where appropriate and touch ONLY the files required to fulfill this follow-up request.`,
		].join("\n\n");

		const result = await this.runExecutionPipeline({
			campaignId,
			campaign,
			signal,
			resetPriorSectors: true,
			goalOverride: incrementalGoal,
			turnId,
		});

		const sectors = this.deps.store.listSectors(campaignId);
		const findings = this.deps.store.listFindings(campaignId);
		const diff = this.getStructuredDiff(campaignId);
		const liveCampaign = this.deps.store.getCampaign(campaignId) ?? result;
		const turnStatus =
			result.status === "completed" ? "completed" : result.status === "cancelled" ? "cancelled" : "failed";
		const completedAt = result.completedAt ?? new Date().toISOString();
		const summary = this.buildCampaignTurnDelivery({
			campaign: liveCampaign,
			turnId,
			turnKind: "change",
			resultStatus: turnStatus,
			resultRevision: liveCampaign.revision,
			sectors,
			findings,
			diff,
			errorMessage: result.errorMessage,
			completedAt,
		});

		const updatedTurn = this.deps.store.updateCampaignTurn(turnId, {
			status: turnStatus,
			resultRevision: liveCampaign.revision,
			assistantResponse: summary.assistantResponse,
			delivery: summary.delivery,
			...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
			completedAt,
		});
		this.emitTurnChanged(campaignId, updatedTurn);
		return result;
	}

	private async runExecutionPipeline(params: {
		campaignId: string;
		campaign: CampaignRecord;
		signal: AbortSignal;
		resetPriorSectors: boolean;
		goalOverride?: string;
		turnId?: string;
	}): Promise<CampaignRecord> {
		const { campaignId, campaign, signal } = params;
		const effectiveCampaign: CampaignRecord = params.goalOverride
			? { ...campaign, goal: params.goalOverride }
			: campaign;

		const campaignRoot = resolve(this.deps.campaignsRoot, campaignId);
		const stagingRoot = join(campaignRoot, "staging");
		const verifyRoot = join(campaignRoot, "verify");
		const sessionsRoot = join(campaignRoot, "sessions");
		const agentDir = join(campaignRoot, "agent-isolation");

		try {
			if (params.resetPriorSectors) {
				this.deps.decisionGate?.cancelCampaignDecisions(campaignId, "cancelled");
				this.deps.store.revokeActiveLeases(campaignId);
				this.unitsByCampaign.delete(campaignId);
			}
			const activeCampaign = {
				...this.setCampaignStatus(campaignId, "scouting"),
				goal: effectiveCampaign.goal,
			};
			const blueprintInputs = await this.runScoutPhase(
				activeCampaign,
				stagingRoot,
				sessionsRoot,
				agentDir,
				signal,
				params.turnId,
			);
			if (signal.aborted) {
				return this.setCampaignStatus(campaignId, "cancelled", "Cancelled during scouting");
			}
			if (params.resetPriorSectors) {
				this.deps.store.resetCampaignForRetry(campaignId);
			}

			const sectors: SectorBlueprint[] = blueprintInputs.map((b) => ({
				...b,
				status: b.dependsOn.length === 0 ? "ready" : "pending",
				hp: 100,
				maxHp: 100,
				updatedAt: new Date().toISOString(),
			}));
			for (const sec of sectors) {
				this.saveAndEmitSector(campaignId, sec);
			}

			if (activeCampaign.requireBlueprintApproval && this.deps.decisionGate && !this.deps.autoResolveEscalations) {
				this.setCampaignStatus(campaignId, "awaiting_blueprint");
				const approval = await this.deps.decisionGate.requestDecision({
					campaignId,
					kind: "blueprint_approval",
					title: "Approve Campaign Blueprint",
					summary: `Recon planned ${sectors.length} sector(s): ${sectors.map((s) => `${s.sectorId} [${s.writeRoots.join(", ")}]`).join("; ")}`,
					expectedRevision: activeCampaign.revision,
					actionPayload: sectors.map((s) => ({
						sectorId: s.sectorId,
						dependsOn: s.dependsOn,
						writeRoots: s.writeRoots,
					})),
					options: [
						{
							id: "approve_blueprint",
							label: "Approve & Deploy",
							effect: "Begin isolated Blue-Team sector execution",
						},
						{
							id: "reject_blueprint",
							label: "Abort Campaign",
							effect: "Cancel campaign before creating files",
						},
					],
					signal,
				});
				if (approval.chosenOptionId !== "approve_blueprint") {
					return this.setCampaignStatus(campaignId, "cancelled", "Blueprint rejected by commander");
				}
			}

			this.setCampaignStatus(campaignId, "running");
			await this.scheduleSectors(
				activeCampaign,
				sectors,
				stagingRoot,
				sessionsRoot,
				agentDir,
				signal,
				params.turnId,
			);

			if (signal.aborted) {
				return this.setCampaignStatus(campaignId, "cancelled", "Cancelled during execution");
			}
			const anyFailed = sectors.some((s) => s.status === "failed" || s.status === "blocked");
			if (anyFailed) {
				const errText = sectors
					.filter((s) => s.lastError)
					.map((s) => `${s.sectorId}: ${s.lastError}`)
					.join("; ");
				return this.setCampaignStatus(campaignId, "failed", errText || "One or more sectors failed");
			}

			this.setCampaignStatus(campaignId, "verifying");
			const verifyOutcome = await this.runVerificationAndRepairLoop(
				activeCampaign,
				sectors,
				stagingRoot,
				verifyRoot,
				sessionsRoot,
				agentDir,
				signal,
				params.turnId,
			);
			if (verifyOutcome.status === "cancelled" || signal.aborted) {
				return this.setCampaignStatus(
					campaignId,
					"cancelled",
					verifyOutcome.message ?? "Cancelled during verification",
				);
			}
			if (verifyOutcome.status === "failed") {
				return this.setCampaignStatus(
					campaignId,
					"failed",
					verifyOutcome.message ?? "Red-Team verification blocked release",
				);
			}

			const finalCampaign = this.deps.store.getCampaign(campaignId) ?? activeCampaign;
			const sectorPaths = sectors.flatMap((s) => s.writeRoots).filter((r) => r && r !== ".");
			const changedPaths = this.getStructuredDiff(campaignId).map((d) => d.path);
			this.syncPublishedBuildings(
				finalCampaign,
				sectors,
				changedPaths.length > 0 ? changedPaths : sectorPaths,
				finalCampaign.revision,
			);

			return this.setCampaignStatus(campaignId, "completed");
		} catch (error) {
			if (error instanceof StaleOwnerError) {
				return this.deps.store.getCampaign(campaignId) ?? effectiveCampaign;
			}
			if (signal.aborted) {
				return this.setCampaignStatus(campaignId, "cancelled", "Campaign cancelled");
			}
			const message = error instanceof Error ? error.message : String(error);
			return this.setCampaignStatus(campaignId, "failed", message);
		}
	}

	private async runScoutPhase(
		campaign: CampaignRecord,
		stagingRoot: string,
		sessionsRoot: string,
		agentDir: string,
		signal: AbortSignal,
		turnId?: string,
	): Promise<SectorBlueprintInput[]> {
		const rawScoutMember =
			this.deps.barracks.findMemberForRole("blue", "scout") ??
			({
				id: "blue-scout",
				name: "Recon Scout",
				adapterType: "pi-model",
				faction: "blue",
				role: "scout",
				providerId: campaign.defaultProviderId,
				modelId: campaign.defaultModelId,
				systemPrompt: "Decompose the goal into valid disjoint sectors JSON.",
				allowedTools: ["read", "grep", "find", "ls"],
				budgetSharePct: 25,
			} satisfies SquadMemberProfile);
		const scoutMember = this.resolveEffectiveMember(rawScoutMember, campaign);

		const scoutWorker = this.createWorker(scoutMember);
		const scoutSector: SectorBlueprintInput = {
			sectorId: "recon",
			name: "Campaign Reconnaissance",
			role: "scout",
			objective: campaign.goal,
			dependsOn: [],
			readRoots: ["."],
			writeRoots: [],
			contracts: [],
			acceptanceChecks: [],
		};

		const mountRootPath = campaign.source?.kind === "mount" ? campaign.source.rootPath : undefined;
		const runNonce = randomUUID().slice(0, 6);
		let previousError: string | undefined;
		for (let attempt = 1; attempt <= 2; attempt += 1) {
			const attemptId = `recon-${runNonce}-${attempt}`;
			const reconStaging = join(stagingRoot, attemptId);
			await this.deps.publisher.prepareStagingView(
				campaign.id,
				campaign.workspaceDir,
				reconStaging,
				campaign.revision,
			);
			const releaseSlot = await this.deps.governor.acquirePowerSlot(campaign.id, signal);
			let res: WorkerRunResult;
			try {
				res = await scoutWorker.run(
					{
						campaignId: campaign.id,
						runId: attemptId,
						attemptId,
						phase: "recon",
						...(turnId ? { turnId } : {}),
						sector: scoutSector,
						goal: campaign.goal,
						member: scoutMember,
						workspaceDir: campaign.workspaceDir,
						stagingDir: reconStaging,
						baseRevision: campaign.revision,
						neighborContracts: [],
						sessionDir: join(sessionsRoot, attemptId),
						agentDir,
						...(campaign.source?.kind === "mount" ? { workspaceId: campaign.source.workspaceId } : {}),
						...(mountRootPath ? { mountRootPath } : {}),
						...(previousError ? { reconPreviousError: previousError } : {}),
					},
					signal,
				);
			} finally {
				releaseSlot();
				rmSync(reconStaging, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			}

			if (res.status !== "completed") {
				throw new Error(res.errorMessage || `Scout attempt ${attempt} ${res.status}`);
			}

			try {
				return extractBlueprintJson(res.assistantText, {
					mountRootPath,
					workspaceDir: campaign.workspaceDir,
					allowOverlappingUnordered: true,
				});
			} catch (err) {
				if (attempt === 2) throw err;
				previousError = err instanceof Error ? err.message : String(err);
			}
		}

		throw new Error("Unreachable scout failure");
	}

	private async scheduleSectors(
		campaign: CampaignRecord,
		sectors: SectorBlueprint[],
		stagingRoot: string,
		sessionsRoot: string,
		agentDir: string,
		signal: AbortSignal,
		turnId?: string,
		acquireSlot?: (signal: AbortSignal) => Promise<() => void>,
	): Promise<void> {
		const byId = new Map(sectors.map((s) => [s.sectorId, s]));
		const inFlight = new Map<string, { sector: SectorBlueprint; promise: Promise<void> }>();
		const maxConcurrency = Math.max(
			1,
			this.deps.store.getCampaign(campaign.id)?.maxConcurrency ?? campaign.maxConcurrency ?? 1,
		);

		const refreshStatuses = (): void => {
			for (const sec of sectors) {
				if (sec.status !== "pending" && sec.status !== "ready") continue;
				const deps = sec.dependsOn.map((d) => byId.get(d)!);
				if (deps.some((d) => d.status === "failed" || d.status === "blocked")) {
					sec.status = "blocked";
					sec.lastError = "Upstream dependency failed";
					this.saveAndEmitSector(campaign.id, sec);
				} else if (deps.every((d) => d.status === "completed") && sec.status === "pending") {
					sec.status = "ready";
					this.saveAndEmitSector(campaign.id, sec);
				}
			}
		};

		while (!signal.aborted) {
			refreshStatuses();
			const ready = sectors.filter((s) => s.status === "ready" && !inFlight.has(s.sectorId));
			for (const sec of ready) {
				if (inFlight.size >= maxConcurrency) break;
				// Serialize overlapping or nested writeRoots so concurrent staging views/leases never conflict.
				const overlapsInFlight = [...inFlight.values()].some((entry) =>
					sectorsHaveOverlappingWriteRoots(entry.sector, sec),
				);
				if (overlapsInFlight) continue;

				const promise = (async () => {
					let release: (() => void) | undefined;
					try {
						release = await acquireSlot?.(signal);
						if (!signal.aborted)
							await this.runSingleSector(
								campaign,
								sec,
								byId,
								stagingRoot,
								sessionsRoot,
								agentDir,
								signal,
								turnId,
							);
					} catch (error) {
						if (!signal.aborted) throw error;
					} finally {
						release?.();
					}
				})().finally(() => {
					inFlight.delete(sec.sectorId);
				});
				inFlight.set(sec.sectorId, { sector: sec, promise });
			}

			if (inFlight.size > 0) {
				await Promise.race([...inFlight.values()].map((entry) => entry.promise));
				continue;
			}
			const anyRemaining = sectors.some((s) => s.status === "pending" || s.status === "ready");
			if (!anyRemaining || ready.length > 0) break;
		}
		await Promise.allSettled([...inFlight.values()].map((entry) => entry.promise));
	}

	private async runSingleSector(
		campaign: CampaignRecord,
		sector: SectorBlueprint,
		byId: Map<string, SectorBlueprint>,
		stagingRoot: string,
		sessionsRoot: string,
		agentDir: string,
		signal: AbortSignal,
		turnId?: string,
	): Promise<void> {
		const rawMember =
			(sector.assignedMemberId ? this.deps.barracks.getMember(sector.assignedMemberId) : undefined) ??
			this.deps.barracks.findMemberForRole("blue", "builder") ??
			({
				id: "blue-builder-core",
				name: "Core Combat Engineer",
				adapterType: "pi-model",
				faction: "blue",
				role: "builder",
				providerId: campaign.defaultProviderId,
				modelId: campaign.defaultModelId,
				systemPrompt: "Implement assigned sector cleanly.",
				allowedTools: ["read", "write", "edit", "grep", "find", "ls", "powershell", "bash"],
				budgetSharePct: 70,
			} satisfies SquadMemberProfile);
		const member = this.resolveEffectiveMember(rawMember, campaign);

		for (let budgetAttempt = 0; ; budgetAttempt += 1) {
			const suffix = randomUUID().slice(0, 6);
			const attemptId =
				budgetAttempt === 0 ? `${sector.sectorId}-${suffix}` : `${sector.sectorId}-b${budgetAttempt}-${suffix}`;
			const runId = attemptId;
			const releaseSlot = await this.deps.governor.acquirePowerSlot(campaign.id, signal);
			const stagingDir = join(stagingRoot, attemptId);
			let lease: ReturnType<MineLeaseStore["claim"]> | undefined;
			let workerResult: WorkerRunResult | undefined;
			let stagingView: Awaited<ReturnType<WorkspacePublisher["prepareStagingView"]>> | undefined;

			try {
				lease = this.deps.leaseStore.claim(campaign.id, runId, sector.sectorId, sector.writeRoots, 180_000);
				stagingView = await this.deps.publisher.prepareStagingView(
					campaign.id,
					campaign.workspaceDir,
					stagingDir,
					campaign.revision,
				);

				sector.status = "active";
				sector.assignedMemberId = member.id;
				this.saveAndEmitSector(campaign.id, sector);

				const neighborContracts = sector.dependsOn.flatMap((depId) => {
					const dep = byId.get(depId);
					return dep ? dep.contracts.map((c) => `[${dep.sectorId}] ${c}`) : [];
				});

				const worker = this.createWorker(member);
				workerResult = await worker.run(
					{
						campaignId: campaign.id,
						runId,
						attemptId,
						phase: "build",
						...(turnId ? { turnId } : {}),
						sector,
						goal: campaign.goal,
						member,
						workspaceDir: campaign.workspaceDir,
						stagingDir: stagingView.stagingDir,
						baseRevision: stagingView.baseRevision,
						neighborContracts,
						lease,
						sessionDir: join(sessionsRoot, attemptId),
						agentDir,
						...(campaign.source?.kind === "mount" ? { workspaceId: campaign.source.workspaceId } : {}),
						...(campaign.source?.kind === "mount" ? { mountRootPath: campaign.source.rootPath } : {}),
					},
					signal,
				);

				if (workerResult.status === "completed") {
					const published = await this.deps.publisher.publish({
						campaignId: campaign.id,
						workspaceDir: campaign.workspaceDir,
						stagingDir: stagingView.stagingDir,
						baseRevision: stagingView.baseRevision,
						baseManifest: stagingView.baseManifest,
						leaseId: lease.leaseId,
						fenceToken: lease.fenceToken,
					});

					sector.status = "completed";
					sector.lastError = undefined;
					this.saveAndEmitSector(campaign.id, sector);
					if (published.changedFiles.length > 0) {
						rmSync(stagingDir, { recursive: true, force: true });
					}
					return;
				}
			} catch (error) {
				sector.status = "failed";
				sector.lastError = error instanceof Error ? error.message : String(error);
				this.saveAndEmitSector(campaign.id, sector);
				return;
			} finally {
				if (lease) {
					this.deps.leaseStore.revoke(lease.leaseId);
				}
				releaseSlot();
			}

			// Worker finished with non-completed status (power slot & lease already released before escalation wait).
			rmSync(stagingDir, { recursive: true, force: true });
			const isBudgetExhausted = Boolean(
				workerResult?.budgetExhausted ||
					/budget exceeded|share cap exceeded/i.test(workerResult?.errorMessage ?? ""),
			);

			if (isBudgetExhausted && this.deps.decisionGate && !this.deps.autoResolveEscalations && !signal.aborted) {
				const live = this.deps.store.getCampaign(campaign.id) ?? campaign;
				const addTokens = Math.max(20_000, Math.ceil(live.maxTokens * 0.5));
				const addCostUsd = Number(Math.max(0.1, live.maxCostUsd * 0.5).toFixed(4));
				const card = await this.deps.decisionGate.requestDecision({
					campaignId: campaign.id,
					kind: "budget_exhausted",
					title: `Ore Reserve Exhausted (${sector.name})`,
					summary: workerResult?.errorMessage ?? "Campaign or worker Ore reserve reached its cap.",
					sectorId: sector.sectorId,
					expectedRevision: live.revision,
					actionPayload: { sectorId: sector.sectorId, addTokens, addCostUsd, budgetAttempt },
					options: [
						{
							id: "extend_budget_50pct",
							label: "Authorize +50% Ore Reserve",
							effect: `Add ${addTokens.toLocaleString()} tokens / $${addCostUsd} and retry ${sector.sectorId}`,
						},
						{
							id: "abort_campaign",
							label: "Abort Sector",
							effect: "Stop execution cleanly at current budget",
						},
					],
					signal,
				});
				if (card.chosenOptionId === "extend_budget_50pct") {
					this.deps.governor.extendBudget(campaign.id, addTokens, addCostUsd);
					continue;
				}
			}

			sector.status = "failed";
			sector.lastError = workerResult?.errorMessage || `Worker ${workerResult?.status ?? "failed"}`;
			this.saveAndEmitSector(campaign.id, sector);
			return;
		}
	}

	private async runVerificationAndRepairLoop(
		campaign: CampaignRecord,
		sectors: SectorBlueprint[],
		stagingRoot: string,
		verifyRoot: string,
		sessionsRoot: string,
		agentDir: string,
		signal: AbortSignal,
		turnId?: string,
	): Promise<{ status: "completed" | "failed" | "cancelled"; message?: string }> {
		const byId = new Map(sectors.map((s) => [s.sectorId, s]));
		const defaultCap = Math.max(0, campaign.maxRepairRounds ?? 2);
		const repairCounts = new Map<string, number>();
		const sectorCaps = new Map<string, number>();

		for (let round = 1; ; round += 1) {
			if (signal.aborted) {
				return { status: "cancelled", message: "Cancelled during verification" };
			}
			const liveCampaign = this.deps.store.getCampaign(campaign.id) ?? campaign;
			const priorOpenFindings = this.deps.store.listOpenFindings(campaign.id);
			const verifyRes = await this.redBlueArena.verifyRevision({
				campaign: liveCampaign,
				existingOpenFindings: priorOpenFindings,
				sectors,
				verifyRoot,
				sessionsRoot,
				agentDir,
				round,
				...(turnId ? { turnId } : {}),
				enableLlmRedCritic: liveCampaign.enableLlmRedCritic ?? this.deps.enableLlmRedCritic,
				callbacks: this.buildCampaignVerifyCallbacks(campaign.id),
				signal,
			});

			if (signal.aborted) {
				return { status: "cancelled", message: "Cancelled during verification" };
			}

			// Reconcile previously open findings using positive check/file coverage (anti-false-pass).
			const newFindingIds = new Set(verifyRes.findings.map((f) => f.findingId));
			const affectedTelemetrySectors = new Set(verifyRes.findings.map((f) => f.sectorId));
			if (verifyRes.coverage) {
				const decisions = reconcileFindingsClearance({
					previousOpenFindings: priorOpenFindings.filter((f) => !newFindingIds.has(f.findingId)),
					newFindings: verifyRes.findings,
					coverage: verifyRes.coverage,
					revision: verifyRes.revision,
				});
				if (decisions.length > 0 || affectedTelemetrySectors.size > 0) {
					this.eventLog.commitAndPublish((append) => {
						for (const decision of decisions) {
							const prev = decision.finding;
							affectedTelemetrySectors.add(prev.sectorId);
							if (decision.action === "cleared") {
								const updated = this.deps.store.updateCampaignFindingClearance(campaign.id, prev.findingId, {
									status: decision.nextStatus,
									clearanceStatus: decision.clearanceStatus,
									clearanceNote: decision.clearanceNote,
									...(decision.clearedAtRevision !== undefined
										? { clearedAtRevision: decision.clearedAtRevision }
										: {}),
									...(decision.clearedByCheckRunId
										? { clearedByCheckRunId: decision.clearedByCheckRunId }
										: {}),
								});
								if (updated) append(campaign.id, "finding.changed", { finding: updated });
							} else if (decision.action === "still_failing") {
								if (decision.matchedNewFinding && decision.matchedNewFinding.findingId !== prev.findingId) {
									const updatedNew = this.deps.store.updateCampaignFindingClearance(
										campaign.id,
										decision.matchedNewFinding.findingId,
										{
											status: "open",
											clearanceStatus: "rechecked_still_failing",
											clearanceNote: decision.clearanceNote,
										},
									);
									if (updatedNew) append(campaign.id, "finding.changed", { finding: updatedNew });
									// Remove stale-line duplicate without marking it "repaired" so bugsRepaired telemetry stays accurate.
									this.deps.store.deleteCampaignFinding(campaign.id, prev.findingId);
								} else {
									const updatedPrev = this.deps.store.updateCampaignFindingClearance(
										campaign.id,
										prev.findingId,
										{
											status: "open",
											clearanceStatus: "rechecked_still_failing",
											clearanceNote: decision.clearanceNote,
										},
									);
									if (updatedPrev) append(campaign.id, "finding.changed", { finding: updatedPrev });
								}
							} else {
								const updatedPrev = this.deps.store.updateCampaignFindingClearance(
									campaign.id,
									prev.findingId,
									{
										status: "open",
										clearanceStatus: "not_rechecked",
										clearanceNote: decision.clearanceNote,
									},
								);
								if (updatedPrev) append(campaign.id, "finding.changed", { finding: updatedPrev });
							}
						}
						for (const sectorId of affectedTelemetrySectors) {
							const telemetry = this.deps.store.getModuleTelemetry(campaign.id, sectorId);
							if (telemetry) {
								append(campaign.id, "module.telemetry", { module: telemetry });
							}
						}
					});
				}
			}

			const remainingOpenBlocking = this.deps.store
				.listOpenFindings(campaign.id)
				.filter((f) => f.severity === "P0" || f.severity === "P1");

			if (remainingOpenBlocking.length === 0) {
				for (const sec of sectors) {
					if (sec.status !== "completed" || sec.hp !== sec.maxHp || sec.lastError) {
						sec.status = "completed";
						sec.hp = sec.maxHp;
						sec.lastError = undefined;
						this.saveAndEmitSector(campaign.id, sec);
					}
				}
				return { status: "completed" };
			}

			const damagedSectorIds: string[] = [];
			for (const sec of sectors) {
				const secBlocking = remainingOpenBlocking.filter((f) => f.sectorId === sec.sectorId);
				if (secBlocking.length === 0) continue;
				const damage = verifyRes.sectorDamage[sec.sectorId] || HP_DAMAGE_BY_SEVERITY[secBlocking[0].severity] || 20;
				sec.hp = Math.max(0, sec.hp - damage);
				sec.status = "damaged";
				sec.lastError = `${secBlocking.length} blocking Red-Team finding(s): ${secBlocking[0].summary}`;
				this.saveAndEmitSector(campaign.id, sec);
				damagedSectorIds.push(sec.sectorId);
			}

			// Fallback guard if a blocking finding could not be mapped to any sector in list.
			if (damagedSectorIds.length === 0) {
				return {
					status: "failed",
					message: `Red-Team reported unmapped blocking finding: ${remainingOpenBlocking[0].summary}`,
				};
			}

			const breachedIds = damagedSectorIds.filter(
				(id) => (repairCounts.get(id) ?? 0) >= (sectorCaps.get(id) ?? defaultCap),
			);

			if (breachedIds.length > 0) {
				if (this.deps.decisionGate && !this.deps.autoResolveEscalations) {
					const latest = this.deps.store.getCampaign(campaign.id) ?? liveCampaign;
					const summaryList = remainingOpenBlocking
						.slice(0, 4)
						.map((f) => `[${f.severity}] ${f.filePath}: ${f.summary}`)
						.join(" | ");
					const decision = await this.deps.decisionGate.requestDecision({
						campaignId: campaign.id,
						kind: "breach_escalation",
						title: `Defense Breach Escalation (${breachedIds.join(", ")})`,
						summary: `Sector(s) exhausted repair rounds (${defaultCap}): ${summaryList}`,
						sectorId: breachedIds[0],
						expectedRevision: latest.revision,
						actionPayload: { breachedIds, round, blockingCount: remainingOpenBlocking.length },
						options: [
							{
								id: "grant_extra_repair",
								label: "Grant +1 Repair Round",
								effect: "Authorize one more Blue-Team repair sortie",
							},
							{
								id: "accept_with_warnings",
								label: "Accept Build With Warnings",
								effect: "Mark open findings escalated and accept deliverable",
							},
							{
								id: "abort_campaign",
								label: "Abort Campaign",
								effect: "Mark breached sectors failed and stop campaign",
							},
						],
						signal,
					});

					if (decision.chosenOptionId === "grant_extra_repair") {
						for (const id of breachedIds) {
							sectorCaps.set(id, (sectorCaps.get(id) ?? defaultCap) + 1);
						}
					} else if (decision.chosenOptionId === "accept_with_warnings") {
						for (const secId of damagedSectorIds) {
							const escalated = this.deps.store.markSectorOpenFindingsStatus(campaign.id, secId, "escalated");
							for (const f of escalated) {
								this.emit(this.deps.store.appendEvent(campaign.id, "finding.changed", { finding: f }));
							}
							const sec = byId.get(secId);
							if (sec) {
								sec.status = "completed";
								this.saveAndEmitSector(campaign.id, sec);
							}
						}
						return { status: "completed" };
					} else {
						for (const secId of damagedSectorIds) {
							const escalated = this.deps.store.markSectorOpenFindingsStatus(campaign.id, secId, "escalated");
							for (const f of escalated) {
								this.emit(this.deps.store.appendEvent(campaign.id, "finding.changed", { finding: f }));
							}
							const sec = byId.get(secId);
							if (sec) {
								sec.status = "failed";
								this.saveAndEmitSector(campaign.id, sec);
							}
						}
						return {
							status: "failed",
							message: `Commander aborted after Red-Team breach (${breachedIds.join(", ")})`,
						};
					}
				} else {
					for (const secId of damagedSectorIds) {
						const escalated = this.deps.store.markSectorOpenFindingsStatus(campaign.id, secId, "escalated");
						for (const f of escalated) {
							this.emit(this.deps.store.appendEvent(campaign.id, "finding.changed", { finding: f }));
						}
						const sec = byId.get(secId);
						if (sec) {
							sec.status = "failed";
							this.saveAndEmitSector(campaign.id, sec);
						}
					}
					return {
						status: "failed",
						message: `Red-Team verification failed after exhausting repair cap: ${remainingOpenBlocking[0].summary}`,
					};
				}
			}

			let acceptedPartial = false;
			let firstFailureMessage: string | undefined;
			const maxConcurrency = Math.max(1, liveCampaign.maxConcurrency ?? 1);
			const repairQueue = damagedSectorIds
				.map((secId) => byId.get(secId))
				.filter((sec): sec is SectorBlueprint => Boolean(sec));
			const repairInFlight = new Map<string, { sector: SectorBlueprint; promise: Promise<void> }>();

			while (!signal.aborted && !firstFailureMessage && (repairQueue.length > 0 || repairInFlight.size > 0)) {
				let launchedAny = false;
				for (let idx = 0; idx < repairQueue.length; idx += 1) {
					if (repairInFlight.size >= maxConcurrency) break;
					const sec = repairQueue[idx];
					const overlapsInFlight = [...repairInFlight.values()].some((entry) =>
						sectorsHaveOverlappingWriteRoots(entry.sector, sec),
					);
					if (overlapsInFlight) continue;

					repairQueue.splice(idx, 1);
					idx -= 1;
					launchedAny = true;

					const secFindings = remainingOpenBlocking.filter((f) => f.sectorId === sec.sectorId);
					const repairPromise = this.runSectorRepair(
						liveCampaign,
						sec,
						byId,
						secFindings,
						round,
						stagingRoot,
						sessionsRoot,
						agentDir,
						signal,
						turnId,
					)
						.then((outcome) => {
							repairCounts.set(sec.sectorId, (repairCounts.get(sec.sectorId) ?? 0) + 1);
							if (outcome === "accepted_partial") {
								acceptedPartial = true;
							} else if (outcome === "failed" && !signal.aborted && !firstFailureMessage) {
								firstFailureMessage = sec.lastError ?? `Repair failed for sector ${sec.sectorId}`;
							}
						})
						.finally(() => {
							repairInFlight.delete(sec.sectorId);
						});
					repairInFlight.set(sec.sectorId, { sector: sec, promise: repairPromise });
				}

				if (repairInFlight.size > 0) {
					await Promise.race([...repairInFlight.values()].map((entry) => entry.promise));
				} else if (!launchedAny) {
					break;
				}
			}

			await Promise.allSettled([...repairInFlight.values()].map((entry) => entry.promise));
			if (signal.aborted) {
				return { status: "cancelled", message: "Cancelled during repair" };
			}
			if (firstFailureMessage) {
				return { status: "failed", message: firstFailureMessage };
			}
			if (acceptedPartial) {
				for (const sec of sectors) {
					if (sec.status !== "completed") {
						const escalated = this.deps.store.markSectorOpenFindingsStatus(
							campaign.id,
							sec.sectorId,
							"escalated",
						);
						for (const f of escalated) {
							this.emit(this.deps.store.appendEvent(campaign.id, "finding.changed", { finding: f }));
						}
						sec.status = "completed";
						sec.lastError = undefined;
						this.saveAndEmitSector(campaign.id, sec);
					}
				}
				return { status: "completed" };
			}
		}
	}

	private async runSectorRepair(
		campaign: CampaignRecord,
		sector: SectorBlueprint,
		byId: Map<string, SectorBlueprint>,
		findings: readonly VerificationFinding[],
		round: number,
		stagingRoot: string,
		sessionsRoot: string,
		agentDir: string,
		signal: AbortSignal,
		turnId?: string,
	): Promise<"repaired" | "accepted_partial" | "failed"> {
		const rawRepairMember =
			this.deps.barracks.findMemberForRole("blue", "repair") ??
			(sector.assignedMemberId ? this.deps.barracks.getMember(sector.assignedMemberId) : undefined) ??
			this.deps.barracks.findMemberForRole("blue", "builder") ??
			({
				id: "blue-repair",
				name: "Field Repair Engineer",
				adapterType: "pi-model",
				faction: "blue",
				role: "repair",
				providerId: campaign.defaultProviderId,
				modelId: campaign.defaultModelId,
				systemPrompt: "Diagnose Red-Team findings accurately and apply clean verified repairs.",
				allowedTools: ["read", "write", "edit", "grep", "find", "ls", "powershell", "bash"],
				budgetSharePct: 75,
			} satisfies SquadMemberProfile);
		const member = this.resolveEffectiveMember(rawRepairMember, campaign);

		const neighborContracts = sector.dependsOn.flatMap((depId) => {
			const dep = byId.get(depId);
			return dep ? dep.contracts.map((c) => `[${dep.sectorId}] ${c}`) : [];
		});

		const findingsText = findings
			.map(
				(f, idx) =>
					`${idx + 1}. [${f.severity} / Wave ${f.wave}] ${f.filePath}${f.lineStart ? `:${f.lineStart}` : ""}\n   Summary: ${f.summary}\n   Evidence: ${f.evidence}${f.verifierCmd ? `\n   Verifier: ${f.verifierCmd}` : ""}`,
			)
			.join("\n");

		const repairPrompt = [
			`Blue-Team Field Repair Mission for sector "${sector.name}" (${sector.sectorId}).`,
			`Red-Team identified the following blocking defects:`,
			findingsText,
			`Repair discipline: (1) Complete file contents (<4 KiB snippets) are ALREADY in "## Scoped Visible Files" — read only truncated offsets if needed. (2) Fix ONLY the listed blocking defects inside writeRoots (${sector.writeRoots.join(", ")}) using 1-2 surgical edit calls (<6 KB each); NEVER overwrite an intact file with a full-file write. (3) For static HTML/CSS/SVG files, do NOT run powershell, bash, or grep checks after saving — stop immediately after edit succeeds with a 3-line summary, because Red-Team Wave 1-3 verifies automatically. (4) Never leave TODO/placeholder workarounds.`,
		].join("\n\n");

		for (let budgetAttempt = 0; budgetAttempt < 4; budgetAttempt += 1) {
			if (signal.aborted) {
				sector.status = "failed";
				sector.lastError = "Cancelled during repair";
				this.saveAndEmitSector(campaign.id, sector);
				return "failed";
			}

			const attemptId = `${sector.sectorId}-repair-r${round}-${budgetAttempt > 0 ? `b${budgetAttempt}-` : ""}${randomUUID().slice(0, 5)}`;
			const releaseSlot = await this.deps.governor.acquirePowerSlot(campaign.id, signal);
			const stagingDir = join(stagingRoot, attemptId);
			let lease: ReturnType<MineLeaseStore["claim"]> | undefined;
			let workerResult: WorkerRunResult | undefined;

			try {
				lease = this.deps.leaseStore.claim(campaign.id, attemptId, sector.sectorId, sector.writeRoots, 180_000);
				const view = await this.deps.publisher.prepareStagingView(
					campaign.id,
					campaign.workspaceDir,
					stagingDir,
					campaign.revision,
				);

				sector.status = "repairing";
				this.saveAndEmitSector(campaign.id, sector);

				const worker = this.createWorker(member);
				workerResult = await worker.run(
					{
						campaignId: campaign.id,
						runId: attemptId,
						attemptId,
						phase: "repair",
						...(turnId ? { turnId } : {}),
						sector,
						goal: campaign.goal,
						member,
						workspaceDir: campaign.workspaceDir,
						stagingDir: view.stagingDir,
						baseRevision: view.baseRevision,
						neighborContracts,
						lease,
						sessionDir: join(sessionsRoot, attemptId),
						agentDir,
						...(campaign.source?.kind === "mount" ? { workspaceId: campaign.source.workspaceId } : {}),
						...(campaign.source?.kind === "mount" ? { mountRootPath: campaign.source.rootPath } : {}),
						overridePrompt: repairPrompt,
					},
					signal,
				);

				if (workerResult.status === "completed") {
					const published = await this.deps.publisher.publish({
						campaignId: campaign.id,
						workspaceDir: campaign.workspaceDir,
						stagingDir: view.stagingDir,
						baseRevision: view.baseRevision,
						baseManifest: view.baseManifest,
						leaseId: lease.leaseId,
						fenceToken: lease.fenceToken,
					});

					sector.status = "verifying";
					sector.lastError = undefined;
					this.saveAndEmitSector(campaign.id, sector);
					if (published.changedFiles.length > 0) {
						rmSync(stagingDir, { recursive: true, force: true });
					}
					return "repaired";
				}
			} catch (error) {
				sector.status = "failed";
				sector.lastError = error instanceof Error ? error.message : String(error);
				this.saveAndEmitSector(campaign.id, sector);
				return "failed";
			} finally {
				if (lease) {
					this.deps.leaseStore.revoke(lease.leaseId);
				}
				releaseSlot();
			}

			rmSync(stagingDir, { recursive: true, force: true });
			const isBudgetExhausted = Boolean(
				workerResult?.budgetExhausted ||
					/budget exceeded|share cap exceeded/i.test(workerResult?.errorMessage ?? ""),
			);

			if (isBudgetExhausted && this.deps.decisionGate && !this.deps.autoResolveEscalations && !signal.aborted) {
				const live = this.deps.store.getCampaign(campaign.id) ?? campaign;
				const addTokens = Math.max(20_000, Math.ceil(live.maxTokens * 0.5));
				const addCostUsd = Number(Math.max(0.25, live.maxCostUsd * 0.5).toFixed(4));
				const card = await this.deps.decisionGate.requestDecision({
					campaignId: campaign.id,
					kind: "budget_exhausted",
					title: `抢修阶段触及预算上限（当前已保存 rev-${live.revision}）`,
					summary: `${workerResult?.errorMessage ?? "Campaign budget limit reached during repair."} · 可保留 rev-${live.revision} 直接交付，或追加预算继续抢修。`,
					sectorId: sector.sectorId,
					expectedRevision: live.revision,
					actionPayload: { sectorId: sector.sectorId, addTokens, addCostUsd, budgetAttempt, round },
					options: [
						{
							id: "extend_budget_50pct",
							label: "追加 +50% 预算并继续抢修",
							effect: `Add ${addTokens.toLocaleString()} tokens / $${addCostUsd} and retry repair on rev-${live.revision}`,
						},
						{
							id: "accept_current_revision",
							label: `保留 rev-${live.revision} 直接交付`,
							effect: `Preserve rev-${live.revision}, escalate open findings, and complete campaign`,
						},
						{
							id: "abort_campaign",
							label: "中止抢修",
							effect: "Mark sector failed while leaving rev files on disk",
						},
					],
					signal,
				});
				if (card.chosenOptionId === "extend_budget_50pct") {
					this.deps.governor.extendBudget(campaign.id, addTokens, addCostUsd);
					continue;
				}
				if (card.chosenOptionId === "accept_current_revision") {
					const escalated = this.deps.store.markSectorOpenFindingsStatus(
						campaign.id,
						sector.sectorId,
						"escalated",
					);
					for (const f of escalated) {
						this.emit(this.deps.store.appendEvent(campaign.id, "finding.changed", { finding: f }));
					}
					sector.status = "completed";
					sector.lastError = undefined;
					this.saveAndEmitSector(campaign.id, sector);
					return "accepted_partial";
				}
			}

			sector.status = "failed";
			sector.lastError = workerResult?.errorMessage || `Repair worker ${workerResult?.status ?? "failed"}`;
			this.saveAndEmitSector(campaign.id, sector);
			return "failed";
		}

		sector.status = "failed";
		sector.lastError = "Repair budget retries exceeded";
		this.saveAndEmitSector(campaign.id, sector);
		return "failed";
	}
}
