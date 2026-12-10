import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type {
	EcosystemManifest,
	EcosystemMcpServerEntry,
	EcosystemPluginBundleRecord,
	EcosystemResourceOverride,
	EcosystemTrustGrantRecord,
	EcosystemTrustStatus,
} from "../contracts/types.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";
import { canonicalComparePath } from "../workspace/path-guard.ts";

export function canonicalWorkspaceKey(workspaceRoot: string): string {
	const resolved = resolve(workspaceRoot);
	try {
		return canonicalComparePath(realpathSync.native(resolved));
	} catch {
		return canonicalComparePath(resolved);
	}
}

export function evaluateMcpTrustStatus(params: {
	entry: EcosystemMcpServerEntry;
	activeGrant?: EcosystemTrustGrantRecord;
	override?: EcosystemResourceOverride;
}): {
	trustStatus: EcosystemTrustStatus;
	enabled: boolean;
	exposure: EcosystemMcpServerEntry["exposure"];
} {
	const { entry, activeGrant, override } = params;
	const exposure = override?.exposure ?? entry.exposure;

	if (entry.trustStatus === "invalid") {
		return { trustStatus: "invalid", enabled: false, exposure };
	}
	if (entry.shadowedBy) {
		return { trustStatus: entry.trustStatus, enabled: false, exposure };
	}
	if (entry.trustStatus === "disabled_by_user") {
		return { trustStatus: "disabled_by_user", enabled: false, exposure };
	}
	if (!activeGrant) {
		return {
			trustStatus: "requires_secondary_confirmation",
			enabled: false,
			exposure,
		};
	}

	const expectedBundleRev = entry.bundleRevision ?? "";
	const grantedBundleRev = activeGrant.bundleRevision ?? "";
	if (activeGrant.launchSpecDigest !== entry.launchSpecDigest || expectedBundleRev !== grantedBundleRev) {
		return {
			trustStatus: "digest_changed_reconfirm_required",
			enabled: false,
			exposure,
		};
	}

	return {
		trustStatus: "trusted",
		enabled: override?.enabled ?? true,
		exposure,
	};
}

export class EcosystemStore {
	private readonly store: SqliteStore;

	constructor(store: SqliteStore) {
		this.store = store;
	}

	saveBundle(workspaceRootOrGlobal: string, record: EcosystemPluginBundleRecord): EcosystemPluginBundleRecord {
		const key = workspaceRootOrGlobal === "*" ? "*" : canonicalWorkspaceKey(workspaceRootOrGlobal);
		return this.store.saveEcosystemBundle(key, record);
	}

	getBundle(bundleId: string): EcosystemPluginBundleRecord | undefined {
		return this.store.getEcosystemBundle(bundleId);
	}

	listBundles(workspaceRoot?: string): EcosystemPluginBundleRecord[] {
		const key = workspaceRoot ? canonicalWorkspaceKey(workspaceRoot) : undefined;
		return this.store.listEcosystemBundles(key);
	}

	deleteBundle(bundleId: string): boolean {
		return this.store.deleteEcosystemBundle(bundleId);
	}

	confirmResourceTrust(params: {
		workspaceRoot: string;
		resourceKind: EcosystemTrustGrantRecord["resourceKind"];
		resourceId: string;
		launchSpecDigest: string;
		bundleRevision?: string;
		allowedEnvKeys?: readonly string[];
		confirmedSummary: string;
	}): EcosystemTrustGrantRecord {
		const workspaceKey = canonicalWorkspaceKey(params.workspaceRoot);
		return this.store.grantEcosystemTrust({
			workspaceKey,
			resourceKind: params.resourceKind,
			resourceId: params.resourceId,
			launchSpecDigest: params.launchSpecDigest,
			bundleRevision: params.bundleRevision,
			allowedEnvKeys: params.allowedEnvKeys ?? [],
			confirmedSummary: params.confirmedSummary,
		});
	}

	revokeResourceTrust(
		workspaceRoot: string,
		resourceKind: EcosystemTrustGrantRecord["resourceKind"],
		resourceId: string,
	): boolean {
		return this.store.revokeEcosystemTrust(canonicalWorkspaceKey(workspaceRoot), resourceKind, resourceId);
	}

	getActiveTrustGrant(
		workspaceRoot: string,
		resourceKind: EcosystemTrustGrantRecord["resourceKind"],
		resourceId: string,
	): EcosystemTrustGrantRecord | undefined {
		return this.store.getActiveEcosystemTrustGrant(canonicalWorkspaceKey(workspaceRoot), resourceKind, resourceId);
	}

	listTrustGrants(workspaceRoot?: string): EcosystemTrustGrantRecord[] {
		return this.store.listEcosystemTrustGrants(workspaceRoot ? canonicalWorkspaceKey(workspaceRoot) : undefined);
	}

	setOverride(
		workspaceRoot: string,
		resourceId: string,
		patch: { enabled?: boolean; exposure?: "deferred" | "direct" | "hidden" },
	): EcosystemResourceOverride {
		return this.store.setEcosystemOverride(canonicalWorkspaceKey(workspaceRoot), resourceId, patch);
	}

	listOverrides(workspaceRoot: string): EcosystemResourceOverride[] {
		return this.store.listEcosystemOverrides(canonicalWorkspaceKey(workspaceRoot));
	}

	deleteOverride(workspaceRoot: string, resourceId: string): boolean {
		return this.store.deleteEcosystemOverride(canonicalWorkspaceKey(workspaceRoot), resourceId);
	}

	saveManifestCache(manifest: EcosystemManifest): EcosystemManifest {
		return this.store.saveEcosystemManifestCache(manifest);
	}

	getManifestCache(workspaceId: string): EcosystemManifest | undefined {
		return this.store.getEcosystemManifestCache(workspaceId);
	}
}
