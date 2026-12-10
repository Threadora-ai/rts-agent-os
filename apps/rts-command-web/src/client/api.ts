import type {
	BattlefieldEventEnvelope,
	CampaignRecord,
	CampaignSnapshot,
	PreviewState,
	RegistryResponse,
	SquadMemberProfile,
	VerificationFinding,
} from "./types.ts";

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
	const res = await fetch(url, {
		...init,
		headers: {
			"Content-Type": "application/json",
			...(init?.headers ?? {}),
		},
	});
	const text = await res.text();
	const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
	if (!res.ok) {
		throw new Error(typeof parsed.error === "string" ? parsed.error : `HTTP ${res.status}`);
	}
	return parsed as unknown as T;
}

export function getHealth(): Promise<{ ok: boolean; service: string; version: string }> {
	return requestJson("/v1/health");
}

export function getRegistry(): Promise<RegistryResponse> {
	return requestJson("/v1/registry");
}

export function upsertMember(member: Partial<SquadMemberProfile>): Promise<{ member: SquadMemberProfile }> {
	return requestJson("/v1/registry/members", {
		method: "POST",
		body: JSON.stringify(member),
	});
}

export function deleteMember(memberId: string): Promise<{ removed: boolean }> {
	return requestJson(`/v1/registry/members/${encodeURIComponent(memberId)}`, {
		method: "DELETE",
	});
}

export function exportPreset(format: "json" | "yaml"): Promise<{ format: string; content: string }> {
	return requestJson(`/v1/registry/presets/export?format=${format}`);
}

export function importPreset(format: "json" | "yaml", content: string): Promise<{ preset: unknown }> {
	return requestJson("/v1/registry/presets/import", {
		method: "POST",
		body: JSON.stringify({ format, content }),
	});
}

export function checkCliCapability(
	cliCommand: string,
): Promise<{ ok: boolean; executable: string; reason?: string }> {
	return requestJson("/v1/registry/cli-check", {
		method: "POST",
		body: JSON.stringify({ cliCommand }),
	});
}

export function setProviderKey(payload: {
	providerId: string;
	apiKey?: string;
	name?: string;
	baseUrl?: string;
	modelId?: string;
	reasoning?: boolean;
	apiKeyEnvVar?: string;
}): Promise<{ ok: boolean; providers: RegistryResponse["providerAuthStatus"] }> {
	return requestJson("/v1/providers/keys", {
		method: "POST",
		body: JSON.stringify(payload),
	});
}

export function listCampaigns(): Promise<{ campaigns: CampaignRecord[] }> {
	return requestJson("/v1/campaigns");
}

export function createCampaign(input: {
	goal: string;
	maxTokens?: number;
	maxCostUsd?: number;
	maxConcurrency?: number;
	defaultProviderId?: string;
	defaultModelId?: string;
	requireBlueprintApproval?: boolean;
	maxRepairRounds?: number;
	enableLlmRedCritic?: boolean;
	autoStart?: boolean;
}): Promise<{ campaign: CampaignRecord; snapshot: CampaignSnapshot }> {
	return requestJson("/v1/campaigns", {
		method: "POST",
		body: JSON.stringify(input),
	});
}

export function getSnapshot(campaignId: string): Promise<CampaignSnapshot> {
	return requestJson(`/v1/campaigns/${encodeURIComponent(campaignId)}`);
}

export function startCampaign(campaignId: string): Promise<{ started: boolean; campaignId: string }> {
	return requestJson(`/v1/campaigns/${encodeURIComponent(campaignId)}/start`, {
		method: "POST",
		body: JSON.stringify({}),
	});
}

export function cancelCampaign(campaignId: string): Promise<{ campaign: CampaignRecord }> {
	return requestJson(`/v1/campaigns/${encodeURIComponent(campaignId)}/actions`, {
		method: "POST",
		body: JSON.stringify({ action: "cancel" }),
	});
}

export function getDiff(campaignId: string, from = 0, to?: number): Promise<{ diff: string; revision: number }> {
	const query = to !== undefined ? `?from=${from}&to=${to}` : `?from=${from}`;
	return requestJson(`/v1/campaigns/${encodeURIComponent(campaignId)}/diff${query}`);
}

export function getFiles(campaignId: string): Promise<{ files: Array<{ path: string; size: number }> }> {
	return requestJson(`/v1/campaigns/${encodeURIComponent(campaignId)}/files`);
}

export function getFileContent(
	campaignId: string,
	path: string,
): Promise<{ path: string; size: number; content: string }> {
	return requestJson(`/v1/campaigns/${encodeURIComponent(campaignId)}/files/content?path=${encodeURIComponent(path)}`);
}

export function getFindings(campaignId: string): Promise<{ findings: VerificationFinding[] }> {
	return requestJson(`/v1/campaigns/${encodeURIComponent(campaignId)}/findings`);
}

export function triggerManualVerify(campaignId: string): Promise<{ result: unknown }> {
	return requestJson(`/v1/campaigns/${encodeURIComponent(campaignId)}/verify`, {
		method: "POST",
		body: JSON.stringify({}),
	});
}

export function submitDecision(params: {
	campaignId: string;
	decisionId: string;
	expectedRevision: number;
	chosenOptionId: string;
	idempotencyKey?: string;
}): Promise<{ status: string; decision: unknown }> {
	return requestJson(
		`/v1/campaigns/${encodeURIComponent(params.campaignId)}/decisions/${encodeURIComponent(params.decisionId)}`,
		{
			method: "POST",
			body: JSON.stringify({
				expectedRevision: params.expectedRevision,
				chosenOptionId: params.chosenOptionId,
				idempotencyKey: params.idempotencyKey,
			}),
		},
	);
}

export function startPreview(campaignId: string, entryPath?: string): Promise<{ preview: PreviewState }> {
	return requestJson(`/v1/campaigns/${encodeURIComponent(campaignId)}/preview/start`, {
		method: "POST",
		body: JSON.stringify(entryPath ? { entryPath } : {}),
	});
}

export function stopPreview(campaignId: string): Promise<{ preview: PreviewState }> {
	return requestJson(`/v1/campaigns/${encodeURIComponent(campaignId)}/preview/stop`, {
		method: "POST",
		body: JSON.stringify({}),
	});
}

export function connectCampaignEvents(params: {
	campaignId: string;
	initialAfterSeq: number;
	onEvent: (event: BattlefieldEventEnvelope) => void;
	onConnectionState: (state: "connecting" | "open" | "closed") => void;
}): () => void {
	let closedByCaller = false;
	let lastSeq = params.initialAfterSeq;
	let ws: WebSocket | undefined;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;

	const open = (): void => {
		if (closedByCaller) return;
		params.onConnectionState("connecting");
		const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
		const url = `${proto}//${window.location.host}/v1/campaigns/${encodeURIComponent(params.campaignId)}/events?after=${lastSeq}`;
		ws = new WebSocket(url);

		ws.onopen = () => {
			params.onConnectionState("open");
		};
		ws.onmessage = (msg) => {
			try {
				const env = JSON.parse(String(msg.data)) as BattlefieldEventEnvelope;
				if (typeof env.seq === "number" && env.seq > lastSeq) {
					lastSeq = env.seq;
				}
				params.onEvent(env);
			} catch {
				// Ignore malformed frames
			}
		};
		ws.onclose = () => {
			params.onConnectionState("closed");
			if (!closedByCaller) {
				retryTimer = setTimeout(open, 1200);
			}
		};
	};

	open();

	return () => {
		closedByCaller = true;
		if (retryTimer) clearTimeout(retryTimer);
		ws?.close();
	};
}
