const { randomBytes } = require("node:crypto");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { loadDecryptedProviders } = require("./vault.cjs");

class KernelHost {
	constructor({
		appRoot,
		dataDir,
		vaultFile,
		releaseManifestPath,
		runtimeProbeUrl,
		runtimeProbeToken,
		onThreadEvent,
		onThreadStreamStatus,
		onCampaignEvent,
		onCampaignStreamStatus,
		onConversationEvent,
		onConversationStreamStatus,
	}) {
		this.appRoot = appRoot;
		this.dataDir = dataDir;
		this.vaultFile = vaultFile;
		this.releaseManifestPath = releaseManifestPath || null;
		this.runtimeProbeUrl = runtimeProbeUrl || null;
		this.runtimeProbeToken = runtimeProbeToken || null;
		this.onThreadEvent = onThreadEvent;
		this.onThreadStreamStatus = onThreadStreamStatus;
		this.onCampaignEvent = onCampaignEvent;
		this.onCampaignStreamStatus = onCampaignStreamStatus;
		this.onConversationEvent = onConversationEvent;
		this.onConversationStreamStatus = onConversationStreamStatus;
		this.authToken = randomBytes(32).toString("hex");
		this.port = null;
		this.kernelHealth = null;
		this.child = null;
		this.channels = {
			thread: { ws: null, targetId: null, gen: 0, timer: null, lastSeqById: new Map() },
			campaign: { ws: null, targetId: null, gen: 0, timer: null, lastSeqById: new Map() },
			conversation: { ws: null, targetId: null, gen: 0, timer: null, lastSeqById: new Map() },
		};
		this.syncWarnings = [];
		this.stopping = false;
	}

	async start() {
		const kernelEntry = path.join(this.appRoot, "server", "kernel-entry.mjs");
		const env = {
			...process.env,
			RTS_DESKTOP_TOKEN: this.authToken,
			...(this.releaseManifestPath ? { RTS_RELEASE_MANIFEST_PATH: this.releaseManifestPath } : {}),
			...(this.runtimeProbeUrl ? { RTS_RUNTIME_PROBE_URL: this.runtimeProbeUrl } : {}),
			...(this.runtimeProbeToken ? { RTS_RUNTIME_PROBE_TOKEN: this.runtimeProbeToken } : {}),
		};

		// Prefer the verified Node 24 ABI bundled inside Electron, otherwise artifact-local Node 24 runtime, then PATH.
		const bundledNodeMajor = Number.parseInt((process.versions?.node || "0").split(".")[0] || "0", 10);
		const useBundledNode = Boolean(process.versions && process.versions.electron) && bundledNodeMajor === 24;
		const localNodeExe = path.resolve(this.appRoot, "..", "..", "runtime", "node", "node.exe");
		const launch = (command, args, extraEnv) =>
			spawn(command, args, {
				cwd: this.appRoot,
				windowsHide: true,
				stdio: ["pipe", "pipe", "pipe"],
				env: { ...env, ...extraEnv },
			});

		let child = useBundledNode
			? launch(process.execPath, [kernelEntry, "--data-dir", this.dataDir], { ELECTRON_RUN_AS_NODE: "1" })
			: fs.existsSync(localNodeExe)
				? launch(localNodeExe, [kernelEntry, "--data-dir", this.dataDir], {})
				: launch("node", [kernelEntry, "--data-dir", this.dataDir], {});
		this.child = child;

		const readyPort = await new Promise((resolveReady, rejectReady) => {
			let settled = false;
			let stdoutBuf = "";
			let stderrBuf = "";

			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				rejectReady(new Error(`Timed out waiting for kernel startup.\n${stderrBuf.slice(-2000)}`));
			}, 20_000);

			const attach = (proc) => {
				proc.stdout.setEncoding("utf8");
				proc.stderr.setEncoding("utf8");

				proc.stdout.on("data", (chunk) => {
					stdoutBuf += chunk;
					// Require newline framing so split chunks never parse a truncated port number.
					const match = stdoutBuf.match(/RTS_KERNEL_READY\s+(\d+)\r?\n/);
					if (match && !settled) {
						const parsedPort = Number(match[1]);
						if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
							settled = true;
							clearTimeout(timer);
							resolveReady(parsedPort);
						}
					}
				});

				proc.stderr.on("data", (chunk) => {
					if (stderrBuf.length < 16_384) {
						stderrBuf += chunk;
					}
				});

				proc.once("error", (err) => {
					if (!settled) {
						settled = true;
						clearTimeout(timer);
						rejectReady(err);
					}
				});

				proc.once("exit", (code) => {
					if (!settled && !this.stopping) {
						settled = true;
						clearTimeout(timer);
						rejectReady(new Error(`Kernel exited unexpectedly (${code}): ${stderrBuf.slice(-2000)}`));
					}
				});
			};

			attach(child);
		});

		this.port = readyPort;
		this.kernelHealth = await this.request("GET", "/v1/health").catch(() => null);
		await this.syncVaultToKernel();
		return readyPort;
	}

	async syncVaultToKernel() {
		this.syncWarnings = [];
		const { entries, decryptErrors } = loadDecryptedProviders(this.vaultFile);
		for (const err of decryptErrors) {
			this.syncWarnings.push(err);
		}
		for (const entry of entries) {
			if (!entry.apiKey && !entry.baseUrl) continue;
			try {
				await this.request("POST", "/v1/providers/keys", {
					providerId: entry.providerId,
					apiKey: entry.apiKey,
					name: entry.name,
					baseUrl: entry.baseUrl,
					modelId: entry.modelId,
					reasoning: entry.reasoning,
					supportsImages: Boolean(entry.supportsImages),
				});
			} catch (err) {
				this.syncWarnings.push({
					providerId: entry.providerId,
					message: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	async request(method, reqPath, body) {
		if (!this.port) {
			throw new Error("Kernel host has not started yet");
		}
		if (!reqPath.startsWith("/v1/")) {
			throw new Error(`Invalid kernel API path: ${reqPath}`);
		}
		const url = `http://127.0.0.1:${this.port}${reqPath}`;
		const headers = {
			Authorization: `Bearer ${this.authToken}`,
		};
		let payload;
		if (body !== undefined && method !== "GET") {
			headers["Content-Type"] = "application/json";
			payload = JSON.stringify(body);
		}
		const res = await fetch(url, { method, headers, body: payload });
		const text = await res.text();
		let parsed;
		try {
			parsed = text ? JSON.parse(text) : {};
		} catch {
			parsed = { raw: text };
		}
		if (!res.ok) {
			const err = new Error(parsed?.error || `HTTP ${res.status} calling ${method} ${reqPath}`);
			err.status = res.status;
			err.payload = parsed;
			throw err;
		}
		return parsed;
	}

	async uploadBinary(reqPath, bytes, extraHeaders = {}) {
		if (!this.port) {
			throw new Error("Kernel host has not started yet");
		}
		if (!reqPath.startsWith("/v1/")) {
			throw new Error(`Invalid kernel API path: ${reqPath}`);
		}
		const url = `http://127.0.0.1:${this.port}${reqPath}`;
		const headers = {
			Authorization: `Bearer ${this.authToken}`,
			"Content-Type": extraHeaders["Content-Type"] || "application/octet-stream",
			...extraHeaders,
		};
		const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
		const res = await fetch(url, { method: "POST", headers, body });
		const text = await res.text();
		let parsed;
		try {
			parsed = text ? JSON.parse(text) : {};
		} catch {
			parsed = { raw: text };
		}
		if (!res.ok) {
			const err = new Error(parsed?.error || `HTTP ${res.status} calling POST ${reqPath}`);
			err.status = res.status;
			err.payload = parsed;
			throw err;
		}
		return parsed;
	}

	async fetchBinary(reqPath) {
		if (!this.port) {
			throw new Error("Kernel host has not started yet");
		}
		if (!reqPath.startsWith("/v1/")) {
			throw new Error(`Invalid kernel API path: ${reqPath}`);
		}
		const url = `http://127.0.0.1:${this.port}${reqPath}`;
		const res = await fetch(url, {
			method: "GET",
			headers: { Authorization: `Bearer ${this.authToken}` },
		});
		if (!res.ok) {
			const text = await res.text();
			let parsed;
			try {
				parsed = text ? JSON.parse(text) : {};
			} catch {
				parsed = { raw: text };
			}
			const err = new Error(parsed?.error || `HTTP ${res.status} calling GET ${reqPath}`);
			err.status = res.status;
			err.payload = parsed;
			throw err;
		}
		const arrayBuf = await res.arrayBuffer();
		return {
			bytes: Buffer.from(arrayBuf),
			mimeType: res.headers.get("content-type") || "application/octet-stream",
		};
	}

	subscribeChannel(kind, targetId, attempt = 0, explicitAfterSeq = undefined) {
		const ch = this.channels[kind];
		if (!ch || !this.port || !targetId || this.stopping) return;
		const hasExplicitCursor =
			typeof explicitAfterSeq === "number" && Number.isFinite(explicitAfterSeq) && explicitAfterSeq >= 0;
		if (
			attempt === 0 &&
			!hasExplicitCursor &&
			ch.targetId === targetId &&
			ch.ws &&
			ch.ws.readyState === WebSocket.OPEN
		) {
			return;
		}
		if (attempt === 0) {
			this.unsubscribeChannel(kind);
			if (hasExplicitCursor) {
				ch.lastSeqById.set(targetId, Math.floor(explicitAfterSeq));
			}
		}
		ch.targetId = targetId;
		const gen = attempt === 0 ? ++ch.gen : ch.gen;
		const afterSeq = ch.lastSeqById.get(targetId) ?? 0;
		const routeBase =
			kind === "campaign" ? "/v1/campaigns" : kind === "conversation" ? "/v1/conversations" : "/v1/threads";
		const wsUrl = `ws://127.0.0.1:${this.port}${routeBase}/${encodeURIComponent(targetId)}/events?token=${encodeURIComponent(this.authToken)}&after=${afterSeq}`;
		if (kind === "thread" && attempt > 0) {
			this.onThreadStreamStatus?.({ threadId: targetId, status: "reconnecting", attempt });
		} else if (kind === "campaign" && attempt > 0) {
			this.onCampaignStreamStatus?.({ campaignId: targetId, status: "reconnecting", attempt });
		} else if (kind === "conversation" && attempt > 0) {
			this.onConversationStreamStatus?.({ conversationId: targetId, status: "reconnecting", attempt });
		}
		const ws = new WebSocket(wsUrl);
		ch.ws = ws;

		ws.addEventListener("open", () => {
			if (ch.targetId !== targetId || ch.gen !== gen) return;
			if (kind === "thread") {
				this.onThreadStreamStatus?.({ threadId: targetId, status: "live", attempt });
			} else if (kind === "campaign") {
				this.onCampaignStreamStatus?.({ campaignId: targetId, status: "live", attempt });
			} else if (kind === "conversation") {
				this.onConversationStreamStatus?.({ conversationId: targetId, status: "live", attempt });
			}
		});

		ws.addEventListener("message", (event) => {
			if (ch.targetId !== targetId || ch.gen !== gen) return;
			try {
				const parsed = JSON.parse(String(event.data));
				if (kind === "conversation" && parsed?.kind === "conversation.snapshot.required") {
					ch.gen += 1;
					if (ch.timer) {
						clearTimeout(ch.timer);
						ch.timer = null;
					}
					try {
						ws.close();
					} catch {
						// ignore
					}
					if (ch.ws === ws) ch.ws = null;
					this.onConversationStreamStatus?.({
						conversationId: targetId,
						status: "resyncing",
						reason: String(parsed.reason || "retention_gap"),
					});
					this.onConversationEvent?.(parsed);
					return;
				}
				if (kind === "thread" && parsed?.kind === "thread.snapshot.required") {
					ch.gen += 1;
					if (ch.timer) {
						clearTimeout(ch.timer);
						ch.timer = null;
					}
					try {
						ws.close();
					} catch {
						// ignore
					}
					if (ch.ws === ws) ch.ws = null;
					this.onThreadStreamStatus?.({
						threadId: targetId,
						status: "resyncing",
						reason: String(parsed.reason || "retention_gap"),
					});
					this.onThreadEvent?.(parsed);
					return;
				}
				if (kind === "campaign" && parsed?.kind === "campaign.snapshot.required") {
					const nextGen = ++ch.gen;
					if (ch.timer) {
						clearTimeout(ch.timer);
						ch.timer = null;
					}
					try {
						ws.close();
					} catch {
						// ignore
					}
					if (ch.ws === ws) ch.ws = null;
					void this.resyncCampaign(targetId, String(parsed.reason || "retention_gap"), nextGen);
					return;
				}
				if (typeof parsed.seq === "number") {
					const prev = ch.lastSeqById.get(targetId) ?? 0;
					if (parsed.seq <= prev) {
						return;
					}
					if (kind === "thread" && parsed.seq > prev + 1) {
						ch.gen += 1;
						if (ch.timer) {
							clearTimeout(ch.timer);
							ch.timer = null;
						}
						try {
							ws.close();
						} catch {
							// ignore
						}
						if (ch.ws === ws) ch.ws = null;
						this.onThreadStreamStatus?.({
							threadId: targetId,
							status: "resyncing",
							reason: "sequence_gap",
						});
						this.onThreadEvent?.({
							v: 1,
							kind: "thread.snapshot.required",
							threadId: targetId,
							reason: "sequence_gap",
							requestedAfterSeq: prev,
							minAvailableSeq: prev + 1,
							latestSeq: parsed.seq,
							at: new Date().toISOString(),
						});
						return;
					}
					if (kind === "campaign" && parsed.seq > prev + 1) {
						const nextGen = ++ch.gen;
						if (ch.timer) {
							clearTimeout(ch.timer);
							ch.timer = null;
						}
						try {
							ws.close();
						} catch {
							// ignore
						}
						if (ch.ws === ws) ch.ws = null;
						void this.resyncCampaign(targetId, "sequence_gap", nextGen);
						return;
					}
					if (kind === "conversation" && parsed.seq > prev + 1) {
						ch.gen += 1;
						if (ch.timer) {
							clearTimeout(ch.timer);
							ch.timer = null;
						}
						try {
							ws.close();
						} catch {
							// ignore
						}
						if (ch.ws === ws) ch.ws = null;
						this.onConversationStreamStatus?.({
							conversationId: targetId,
							status: "resyncing",
							reason: "sequence_gap",
						});
						this.onConversationEvent?.({
							v: 1,
							kind: "conversation.snapshot.required",
							conversationId: targetId,
							reason: "sequence_gap",
							requestedAfterSeq: prev,
							minAvailableSeq: prev + 1,
							latestSeq: parsed.seq,
							at: new Date().toISOString(),
						});
						return;
					}
					ch.lastSeqById.set(targetId, parsed.seq);
				}
				if (kind === "campaign") {
					this.onCampaignEvent?.(parsed);
				} else if (kind === "conversation") {
					this.onConversationEvent?.(parsed);
				} else {
					this.onThreadEvent?.(parsed);
				}
			} catch {
				// Ignore malformed WS frame
			}
		});

		ws.addEventListener("close", () => {
			if (ch.ws === ws) {
				ch.ws = null;
			}
			if (!this.stopping && ch.targetId === targetId && ch.gen === gen) {
				if (kind === "thread") {
					this.onThreadStreamStatus?.({ threadId: targetId, status: "reconnecting", attempt: attempt + 1 });
				} else if (kind === "campaign") {
					this.onCampaignStreamStatus?.({ campaignId: targetId, status: "reconnecting", attempt: attempt + 1 });
				} else if (kind === "conversation") {
					this.onConversationStreamStatus?.({ conversationId: targetId, status: "reconnecting", attempt: attempt + 1 });
				}
				const delayMs = Math.min(2500, 350 + attempt * 400);
				ch.timer = setTimeout(() => {
					ch.timer = null;
					if (!this.stopping && ch.targetId === targetId && ch.gen === gen) {
						this.subscribeChannel(kind, targetId, attempt + 1);
					}
				}, delayMs);
			}
		});

		ws.addEventListener("error", () => {
			// Close handler schedules backoff reconnect cleanly
		});
	}

	unsubscribeChannel(kind) {
		const ch = this.channels[kind];
		if (!ch) return;
		ch.targetId = null;
		ch.gen += 1;
		if (ch.timer) {
			clearTimeout(ch.timer);
			ch.timer = null;
		}
		if (ch.ws) {
			try {
				ch.ws.close();
			} catch {
				// ignore
			}
			ch.ws = null;
		}
	}

	subscribeThread(threadId, afterSeq = undefined, attempt = 0) {
		this.subscribeChannel("thread", threadId, attempt, afterSeq);
	}

	unsubscribeThread() {
		this.unsubscribeChannel("thread");
	}

	subscribeCampaign(campaignId, afterSeq = undefined, attempt = 0) {
		this.subscribeChannel("campaign", campaignId, attempt, afterSeq);
	}

	async resyncCampaign(campaignId, reason, gen, retryAttempt = 0) {
		const ch = this.channels.campaign;
		if (!ch || this.stopping || ch.targetId !== campaignId || ch.gen !== gen) return;
		this.onCampaignStreamStatus?.({ campaignId, status: "resyncing", reason });
		try {
			const snapshot = await this.request("GET", `/v1/campaigns/${encodeURIComponent(campaignId)}/snapshot`);
			if (this.stopping || ch.targetId !== campaignId || ch.gen !== gen) return;
			const snapSeq = Number(snapshot?.seq ?? snapshot?.lastSeq ?? 0) || 0;
			ch.lastSeqById.set(campaignId, snapSeq);
			this.onCampaignEvent?.({
				v: 1,
				kind: "campaign.snapshot.replace",
				campaignId,
				reason,
				snapshot,
			});
			this.subscribeChannel("campaign", campaignId, 0, snapSeq);
		} catch {
			if (this.stopping || ch.targetId !== campaignId || ch.gen !== gen) return;
			this.onCampaignStreamStatus?.({
				campaignId,
				status: "reconnecting",
				attempt: retryAttempt + 1,
				reason,
			});
			const delayMs = Math.min(2500, 450 + retryAttempt * 400);
			ch.timer = setTimeout(() => {
				ch.timer = null;
				if (!this.stopping && ch.targetId === campaignId && ch.gen === gen) {
					void this.resyncCampaign(campaignId, reason, gen, retryAttempt + 1);
				}
			}, delayMs);
		}
	}

	async previewCampaignRollback(campaignId, firstRevisionId) {
		return this.request("POST", `/v1/campaigns/${encodeURIComponent(campaignId)}/rollback/preview`, {
			firstRevisionId,
		});
	}

	async rollbackCampaign(campaignId, previewId, operationId) {
		return this.request("POST", `/v1/campaigns/${encodeURIComponent(campaignId)}/rollback`, {
			previewId,
			...(operationId ? { operationId } : {}),
		});
	}

	unsubscribeCampaign() {
		this.unsubscribeChannel("campaign");
	}

	subscribeConversation(conversationId, afterSeq = undefined, attempt = 0) {
		this.subscribeChannel("conversation", conversationId, attempt, afterSeq);
	}

	unsubscribeConversation() {
		this.unsubscribeChannel("conversation");
	}

	async stop() {
		this.stopping = true;
		this.unsubscribeThread();
		this.unsubscribeCampaign();
		this.unsubscribeConversation();
		const child = this.child;
		if (!child || child.exitCode !== null) return;
		const pid = child.pid;
		try {
			child.stdin?.end();
			child.kill("SIGTERM");
		} catch {
			// ignore
		}
		await new Promise((resolveStop) => {
			const fallback = setTimeout(() => {
				if (child.exitCode === null && pid && process.platform === "win32") {
					try {
						execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
					} catch {
						// already exited
					}
				}
				resolveStop();
			}, 1500);
			child.once("exit", () => {
				clearTimeout(fallback);
				resolveStop();
			});
		});
	}
}

module.exports = { KernelHost };
