const { createHash, randomBytes, randomUUID, timingSafeEqual } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const PROBE_VERSION = "electron-probe-v1";
const DESTRUCTIVE_LABEL_RE = /\b(?:delete|remove|reset|clear|discard|destroy|drop|wipe)\b|删除|清空|清除|重置|销毁/i;
const DEFAULT_VIEWPORTS = [
	{ name: "desktop", width: 1280, height: 800 },
	{ name: "mobile", width: 390, height: 844 },
];

function isAllowedLoopbackProbeUrl(rawUrl) {
	if (!rawUrl || typeof rawUrl !== "string") return false;
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "http:") return false;
		const host = parsed.hostname.toLowerCase();
		if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") return false;
		const port = Number(parsed.port);
		return Number.isInteger(port) && port > 0 && port <= 65535;
	} catch {
		return false;
	}
}

function normalizeCmpPath(targetPath) {
	const resolved = path.resolve(targetPath);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathInsideDir(targetPath, rootDir) {
	if (!targetPath || !rootDir) return false;
	const target = normalizeCmpPath(targetPath);
	const root = normalizeCmpPath(rootDir);
	if (target === root) return true;
	const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
	return target.startsWith(prefix);
}

function analyzeBitmapBlankness(bgraBuffer, width, height) {
	if (!bgraBuffer || width <= 0 || height <= 0 || bgraBuffer.length < width * height * 4) {
		return { blankFrame: true, monochromeRatio: 1, sampledPixels: 0 };
	}
	const totalPixels = width * height;
	const maxSamples = 4096;
	const stride = Math.max(1, Math.floor(totalPixels / maxSamples));

	// Sample first visible reference pixel
	const refB = bgraBuffer[0];
	const refG = bgraBuffer[1];
	const refR = bgraBuffer[2];

	let sampled = 0;
	let matchingRef = 0;
	for (let p = 0; p < totalPixels; p += stride) {
		const idx = p * 4;
		if (idx + 3 >= bgraBuffer.length) break;
		sampled += 1;
		if (
			Math.abs(bgraBuffer[idx] - refB) <= 4 &&
			Math.abs(bgraBuffer[idx + 1] - refG) <= 4 &&
			Math.abs(bgraBuffer[idx + 2] - refR) <= 4
		) {
			matchingRef += 1;
		}
	}

	const monochromeRatio = sampled > 0 ? Number((matchingRef / sampled).toFixed(4)) : 1;
	return {
		blankFrame: monochromeRatio >= 0.992,
		monochromeRatio,
		sampledPixels: sampled,
	};
}

function computeBitmapDiffRatio(bufA, bufB, width, height) {
	if (!bufA || !bufB || width <= 0 || height <= 0) return 0;
	const minLen = Math.min(bufA.length, bufB.length);
	const totalPixels = Math.min(width * height, Math.floor(minLen / 4));
	if (totalPixels <= 0) return 0;
	const stride = Math.max(1, Math.floor(totalPixels / 4096));

	let sampled = 0;
	let changed = 0;
	for (let p = 0; p < totalPixels; p += stride) {
		const idx = p * 4;
		sampled += 1;
		const diff = Math.max(
			Math.abs(bufA[idx] - bufB[idx]),
			Math.abs(bufA[idx + 1] - bufB[idx + 1]),
			Math.abs(bufA[idx + 2] - bufB[idx + 2]),
		);
		if (diff > 8) {
			changed += 1;
		}
	}
	return sampled > 0 ? Number((changed / sampled).toFixed(4)) : 0;
}

function sha256Hex(buf) {
	return createHash("sha256").update(buf).digest("hex");
}

function clampViewports(rawViewports) {
	if (!Array.isArray(rawViewports) || rawViewports.length === 0) {
		return DEFAULT_VIEWPORTS;
	}
	const out = [];
	for (const vp of rawViewports.slice(0, 4)) {
		if (!vp || typeof vp !== "object") continue;
		const name = String(vp.name ?? "custom")
			.replace(/[^A-Za-z0-9_-]/g, "_")
			.slice(0, 32);
		const width = Math.min(2560, Math.max(280, Math.round(Number(vp.width) || 1280)));
		const height = Math.min(2000, Math.max(320, Math.round(Number(vp.height) || 800)));
		out.push({ name: name || "viewport", width, height });
	}
	return out.length > 0 ? out : DEFAULT_VIEWPORTS;
}

async function settleFrame(win, delayMs = 100) {
	if (delayMs > 0) {
		await new Promise((r) => setTimeout(r, delayMs));
	}
	await win.webContents.executeJavaScript(
		`Promise.race([
			new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
			new Promise((resolve) => setTimeout(resolve, 120))
		])`,
		true,
	);
}

async function collectViewportTelemetry(win) {
	return await win.webContents.executeJavaScript(`(() => {
		const isSvgDoc = Boolean(document.documentElement && document.documentElement.tagName.toLowerCase() === "svg");
		const root = document.body || document.documentElement;
		const isElemVisible = (el) => {
			if (!el || typeof el.getBoundingClientRect !== "function") return false;
			if (el.hasAttribute && el.hasAttribute("hidden")) return false;
			const st = getComputedStyle(el);
			if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
			const r = el.getBoundingClientRect();
			return r.width > 0.5 && r.height > 0.5;
		};
		const isInsideHiddenAncestor = (el) => {
			let cur = el;
			while (cur && cur.nodeType === 1) {
				if (cur.hasAttribute && cur.hasAttribute("hidden")) return true;
				const st = getComputedStyle(cur);
				if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return true;
				cur = cur.parentElement;
			}
			return false;
		};

		let rootHidden = false;
		if (!root) {
			rootHidden = true;
		} else {
			if (root.hasAttribute && root.hasAttribute("hidden")) rootHidden = true;
			const rootStyle = getComputedStyle(root);
			if (rootStyle.display === "none" || rootStyle.visibility === "hidden" || Number(rootStyle.opacity) === 0) {
				rootHidden = true;
			}
			if (document.body && document.body.children.length > 0) {
				const nonScriptChildren = [...document.body.children].filter((c) => {
					const t = c.tagName.toLowerCase();
					return t !== "script" && t !== "style";
				});
				if (nonScriptChildren.length > 0 && nonScriptChildren.every((c) => !isElemVisible(c))) {
					rootHidden = true;
				}
			}
		}

		let visibleElementCount = 0;
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		const addPaintRect = (r) => {
			if (r.width <= 0.5 || r.height <= 0.5) return;
			if (r.right <= 0 || r.bottom <= 0 || r.left >= window.innerWidth || r.top >= window.innerHeight) return;
			minX = Math.min(minX, Math.max(0, r.left));
			minY = Math.min(minY, Math.max(0, r.top));
			maxX = Math.max(maxX, Math.min(window.innerWidth, r.right));
			maxY = Math.max(maxY, Math.min(window.innerHeight, r.bottom));
		};

		if (isSvgDoc) {
			const svgRoot = document.documentElement;
			const drawables = [...svgRoot.querySelectorAll("path, circle, ellipse, rect, polygon, polyline, line, text, image")];
			for (const el of drawables) {
				if (!isInsideHiddenAncestor(el)) {
					const r = el.getBoundingClientRect();
					if (r.width > 0.5 && r.height > 0.5) {
						visibleElementCount += 1;
						addPaintRect(r);
					}
				}
			}
			const rootR = svgRoot.getBoundingClientRect();
			if (rootHidden || rootR.width <= 0.5 || rootR.height <= 0.5) {
				visibleElementCount = 0;
			}
		} else if (root) {
			const all = [...root.querySelectorAll("div, section, main, article, header, footer, nav, p, h1, h2, h3, h4, span, a, button, input, select, textarea, img, svg, canvas, path, circle, rect, ellipse, polygon, li")];
			for (const el of all) {
				if (isInsideHiddenAncestor(el)) continue;
				const r = el.getBoundingClientRect();
				if (r.width <= 0.5 || r.height <= 0.5) continue;
				const tag = el.tagName.toLowerCase();
				if (tag === "svg") {
					const prim = el.querySelector("path, circle, ellipse, rect, polygon, polyline, line, text, image");
					if (!prim) continue;
				}
				visibleElementCount += 1;
				addPaintRect(r);
			}
			if (visibleElementCount === 0 && !rootHidden && root.innerText && root.innerText.trim().length > 0) {
				visibleElementCount = 1;
				addPaintRect(root.getBoundingClientRect());
			}
		}

		const paintRect = Number.isFinite(minX) && maxX > minX && maxY > minY
			? { x: Math.floor(minX), y: Math.floor(minY), width: Math.ceil(maxX - minX), height: Math.ceil(maxY - minY) }
			: null;

		const rootRectRaw = root ? root.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
		const rootRect = {
			x: Math.round(rootRectRaw.x),
			y: Math.round(rootRectRaw.y),
			width: Math.round(rootRectRaw.width),
			height: Math.round(rootRectRaw.height),
		};

		const scrollW = document.documentElement ? document.documentElement.scrollWidth : 0;
		const horizontalOverflowPx = Math.max(0, Math.round(scrollW - window.innerWidth));

		let clippedInteractiveCount = 0;
		let occludedInteractiveCount = 0;
		const occludedSamples = [];
		const interactives = [...document.querySelectorAll("button, [role='button'], input[type='button'], input[type='submit'], a[href], select")];
		for (const el of interactives) {
			if (isInsideHiddenAncestor(el)) continue;
			if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
			const r = el.getBoundingClientRect();
			if (r.width <= 1 || r.height <= 1) continue;
			if (r.right > window.innerWidth + 1 || r.left < -1) {
				clippedInteractiveCount += 1;
			}
			const cx = Math.min(window.innerWidth - 1, Math.max(0, r.left + r.width / 2));
			const cy = Math.min(window.innerHeight - 1, Math.max(0, r.top + r.height / 2));
			const topHit = document.elementFromPoint(cx, cy);
			if (topHit && topHit !== el && !el.contains(topHit)) {
				occludedInteractiveCount += 1;
				if (occludedSamples.length < 5) {
					occludedSamples.push((el.innerText || el.getAttribute("aria-label") || el.id || el.tagName).trim().slice(0, 60));
				}
			}
		}

		const pageErrors = Array.isArray(window.__RTS_PROBE_PAGE_ERRORS__) ? window.__RTS_PROBE_PAGE_ERRORS__.slice(0, 30) : [];

		return {
			title: document.title || "",
			rootHidden,
			rootRect,
			paintRect,
			visibleElementCount,
			horizontalOverflowPx,
			clippedInteractiveCount,
			occludedInteractiveCount,
			occludedSamples,
			pageErrors,
		};
	})()`, true);
}

async function probePageInteractions(win, consoleErrorsRef, maxProbes = 3) {
	return await win.webContents.executeJavaScript(`(async () => {
		const DESTRUCTIVE = ${DESTRUCTIVE_LABEL_RE.toString()};
		const results = [];
		if (window.top !== window.self) return results;

		const isInsideHidden = (el) => {
			let cur = el;
			while (cur && cur.nodeType === 1) {
				if (cur.hasAttribute && cur.hasAttribute("hidden")) return true;
				const st = getComputedStyle(cur);
				if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return true;
				cur = cur.parentElement;
			}
			return false;
		};

		const buildSelector = (el, idx) => {
			if (el.id) return "#" + el.id;
			const tag = el.tagName.toLowerCase();
			return tag + "[" + idx + "]";
		};

		const snapshotState = (targetEl) => {
			const root = document.body || document.documentElement;
			const htmlLen = root ? root.innerHTML.length : 0;
			const textVal = root ? (root.innerText || root.textContent || "").trim() : "";
			const rootAttrs = [document.documentElement, document.body]
				.filter(Boolean)
				.map((node) => {
					const cs = getComputedStyle(node);
					return [
						node.tagName,
						node.className || "",
						node.getAttribute("style") || "",
						JSON.stringify(node.dataset || {}),
						cs.backgroundColor || "",
						cs.color || "",
					].join(":");
				})
				.join("|");
			const targetSig = targetEl
				? (() => {
						const cs = getComputedStyle(targetEl);
						return [
							targetEl.className || "",
							targetEl.getAttribute("style") || "",
							Boolean(targetEl.disabled),
							cs.backgroundColor || "",
							cs.color || "",
							cs.opacity || "",
						].join(":");
					})()
				: "";
			const styledSig = [...document.querySelectorAll("[style], [class]")]
				.slice(0, 60)
				.map((n) => n.tagName + ":" + (n.className || "") + ":" + (n.getAttribute("style") || ""))
				.join("|");
			const formSig = [...document.querySelectorAll("input, select, textarea, details, dialog, [aria-expanded], [aria-pressed], [aria-selected]")]
				.slice(0, 40)
				.map((n) => [
					n.tagName,
					n.value ?? "",
					Boolean(n.checked),
					Boolean(n.open),
					n.getAttribute("aria-expanded") || "",
					n.getAttribute("aria-pressed") || "",
					n.getAttribute("aria-selected") || "",
					n.className || "",
				].join(":"))
				.join("|");
			const svgSig = [...document.querySelectorAll("svg")]
				.slice(0, 8)
				.map((s) => s.outerHTML.length + ":" + s.querySelectorAll("*").length)
				.join("|");
			const animCount = typeof document.getAnimations === "function" ? document.getAnimations().length : 0;
			const errLen = Array.isArray(window.__RTS_PROBE_PAGE_ERRORS__) ? window.__RTS_PROBE_PAGE_ERRORS__.length : 0;
			return {
				sig:
					htmlLen +
					"::" +
					textVal.slice(0, 800) +
					"::" +
					rootAttrs +
					"::" +
					targetSig +
					"::" +
					styledSig +
					"::" +
					formSig +
					"::" +
					svgSig +
					"::" +
					animCount +
					"::" +
					location.hash +
					"::" +
					Math.round(window.scrollY),
				errLen,
			};
		};

		let dialogTriggered = false;
		const origAlert = window.alert;
		const origConfirm = window.confirm;
		const origPrompt = window.prompt;
		window.alert = () => { dialogTriggered = true; };
		window.confirm = () => { dialogTriggered = true; return false; };
		window.prompt = () => { dialogTriggered = true; return null; };

		try {
			const rawCandidates = [...document.querySelectorAll("button, [role='button'], input[type='button'], input[type='submit'], a[href^='#']")];
			const candidates = [];
			const skipped = [];
			let candidateCount = 0;
			const maxLimit = ${Math.max(1, Math.min(5, Number(maxProbes) || 3))};
			for (let i = 0; i < rawCandidates.length; i += 1) {
				const el = rawCandidates[i];
				if (isInsideHidden(el)) continue;
				if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
				const r = el.getBoundingClientRect();
				if (r.width <= 1 || r.height <= 1) continue;
				candidateCount += 1;
				const selector = buildSelector(el, i);
				const label = (el.innerText || el.value || el.getAttribute("aria-label") || el.id || el.tagName).trim().slice(0, 60);
				if (DESTRUCTIVE.test(label)) {
					if (skipped.length < 24) {
						skipped.push({ selector, label, reason: "destructive_label_filtered" });
					}
					continue;
				}
				if (candidates.length >= maxLimit) {
					if (skipped.length < 24) {
						skipped.push({ selector, label, reason: "probe_limit_reached" });
					}
					continue;
				}
				candidates.push({ el, selector, label });
			}

			for (const cand of candidates) {
				dialogTriggered = false;
				const before = snapshotState(cand.el);
				const prevConsoleCount = ${consoleErrorsRef ? "0" : "0"};
				void prevConsoleCount;
				try {
					cand.el.click();
				} catch (err) {
					if (!Array.isArray(window.__RTS_PROBE_PAGE_ERRORS__)) window.__RTS_PROBE_PAGE_ERRORS__ = [];
					window.__RTS_PROBE_PAGE_ERRORS__.push(err && err.message ? err.message : String(err));
				}
				await new Promise((r) => setTimeout(r, 120));
				await Promise.race([
					new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
					new Promise((r) => setTimeout(r, 120)),
				]);
				const after = snapshotState(cand.el);
				const pageErrorsAdded = Math.max(0, after.errLen - before.errLen);
				const changed = after.sig !== before.sig || dialogTriggered;
				results.push({
					selector: cand.selector,
					label: cand.label,
					clicked: true,
					domMutated: changed,
					stateChanged: changed,
					pageErrorsAdded,
				});
			}
			return {
				results,
				coverage: {
					candidateCount,
					clickedCount: results.length,
					skipped,
				},
			};
		} finally {
			window.alert = origAlert;
			window.confirm = origConfirm;
			window.prompt = origPrompt;
		}
	})()`, true);
}

async function sampleMotionTargets(win) {
	return await win.webContents.executeJavaScript(`(() => {
		const isSvgDoc = Boolean(document.documentElement && document.documentElement.tagName.toLowerCase() === "svg");
		const hasSvgOrCanvas = isSvgDoc || Boolean(document.querySelector("svg, canvas"));
		const apiAnimations = typeof document.getAnimations === "function" ? document.getAnimations() : [];
		const smilNodes = [...document.querySelectorAll("animate, animateTransform, animateMotion, set")];
		const animatedTargets = new Set();
		for (const anim of apiAnimations) {
			if (anim && anim.effect && anim.effect.target instanceof Element) {
				animatedTargets.add(anim.effect.target);
			}
		}
		for (const smil of smilNodes) {
			if (smil.parentElement) animatedTargets.add(smil.parentElement);
		}
		const animatedElementCount = animatedTargets.size;
		const tracked = new Set([...animatedTargets]);
		const selectors = "svg > g, svg > circle, svg > rect, svg > path, svg > ellipse, main > *, body > div, body > svg, canvas";
		for (const node of document.querySelectorAll(selectors)) {
			if (tracked.size >= 48) break;
			tracked.add(node);
		}
		if (isSvgDoc && document.documentElement) {
			tracked.add(document.documentElement);
		}

		const samples = [];
		let idx = 0;
		for (const el of tracked) {
			const r = el.getBoundingClientRect();
			if (r.width <= 0.1 && r.height <= 0.1) {
				idx += 1;
				continue;
			}
			let angleDeg = 0;
			let tx = 0;
			let ty = 0;
			try {
				if (el instanceof SVGGraphicsElement && typeof el.getCTM === "function") {
					const m = el.getCTM();
					if (m) {
						angleDeg = Math.atan2(m.b, m.a) * (180 / Math.PI);
						tx = m.e;
						ty = m.f;
					}
				} else {
					const tf = getComputedStyle(el).transform;
					if (tf && tf !== "none") {
						const m = new DOMMatrix(tf);
						angleDeg = Math.atan2(m.b, m.a) * (180 / Math.PI);
						tx = m.m41;
						ty = m.m42;
					}
				}
			} catch {
				// ignore transform parse failure
			}
			samples.push({
				key: el.id || (el.tagName + ":" + idx),
				cx: r.left + r.width / 2,
				cy: r.top + r.height / 2,
				tx,
				ty,
				angleDeg,
			});
			idx += 1;
		}
		return {
			hasSvgOrCanvas,
			animatedElementCount,
			samples,
		};
	})()`, true);
}

function circularAngleDelta(a, b) {
	let d = Math.abs(a - b) % 360;
	if (d > 180) d = 360 - d;
	return d;
}

async function runElectronBrowserProbe(spec, deps) {
	const startedAt = Date.now();
	const targetUrl = typeof spec?.url === "string" ? spec.url.trim() : "";
	if (!isAllowedLoopbackProbeUrl(targetUrl)) {
		throw new Error(`Runtime probe allows loopback http://127.0.0.1|localhost:<port> URLs only, got: ${targetUrl}`);
	}

	const { BrowserWindow, session, evidenceRoot } = deps;
	if (!BrowserWindow || !session) {
		throw new Error("Electron BrowserWindow/session unavailable for runtime probe");
	}
	if (!evidenceRoot) {
		throw new Error("evidenceRoot is required");
	}
	fs.mkdirSync(evidenceRoot, { recursive: true });

	let outputDir;
	if (spec.outputDir && typeof spec.outputDir === "string") {
		const candidate = path.resolve(spec.outputDir);
		if (!isPathInsideDir(candidate, evidenceRoot)) {
			throw new Error(`Requested outputDir escapes runtime evidence root: ${candidate}`);
		}
		outputDir = candidate;
	} else {
		outputDir = path.join(evidenceRoot, `probe_${Date.now()}_${randomUUID().slice(0, 8)}`);
	}
	fs.mkdirSync(outputDir, { recursive: true });

	const allowedOrigin = new URL(targetUrl).origin;
	const viewports = clampViewports(spec.viewports);
	const probeInteractions = spec.probeInteractions !== false;
	const probeMotion = spec.probeMotion !== false;
	const motionDelayMs = Math.min(800, Math.max(120, Math.round(Number(spec.motionDelayMs) || 320)));
	const timeoutMs = Math.min(15_000, Math.max(2000, Math.round(Number(spec.timeoutMs) || 10_000)));

	const partitionName = `rts-probe-${randomUUID()}`;
	const probeSession = session.fromPartition(partitionName, { cache: false });
	const blockedExternalRequests = [];
	const consoleErrors = [];
	const failedLocalRequests = [];

	probeSession.webRequest.onBeforeRequest((details, callback) => {
		const reqUrl = details.url || "";
		if (reqUrl.startsWith(`${allowedOrigin}/`) || reqUrl === allowedOrigin || reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) {
			callback({});
			return;
		}
		if (blockedExternalRequests.length < 30) {
			blockedExternalRequests.push(reqUrl);
		}
		callback({ cancel: true });
	});

	probeSession.webRequest.onErrorOccurred((details) => {
		const reqUrl = details.url || "";
		if (reqUrl.startsWith(allowedOrigin) && details.error !== "net::ERR_ABORTED") {
			if (failedLocalRequests.length < 30) {
				failedLocalRequests.push(`${details.error || "ERR_FAILED"} ${reqUrl}`);
			}
		}
	});

	const firstVp = viewports[0];
	const win = new BrowserWindow({
		show: false,
		useContentSize: true,
		width: firstVp.width,
		height: firstVp.height,
		backgroundColor: "#ffffff",
		webPreferences: {
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			partition: partitionName,
			backgroundThrottling: false,
		},
	});

	const deadlineAt = startedAt + timeoutMs;
	const remainingMs = () => Math.max(250, deadlineAt - Date.now());

	win.webContents.on("console-message", (...args) => {
		const evt = args[0];
		const level = typeof evt?.level === "number" ? evt.level : args[1];
		const message = typeof evt?.message === "string" ? evt.message : args[2];
		const line = typeof evt?.lineNumber === "number" ? evt.lineNumber : args[3];
		const sourceId = typeof evt?.sourceId === "string" ? evt.sourceId : args[4];
		if (level >= 2 && consoleErrors.length < 40) {
			consoleErrors.push(sourceId ? `${message} (${sourceId}:${line})` : String(message));
		}
	});

	win.webContents.on("dom-ready", () => {
		void win.webContents
			.executeJavaScript(
				`if (!window.__RTS_PROBE_ERRORS_HOOKED__) {
					window.__RTS_PROBE_ERRORS_HOOKED__ = true;
					window.__RTS_PROBE_PAGE_ERRORS__ = window.__RTS_PROBE_PAGE_ERRORS__ || [];
					window.addEventListener("error", (ev) => {
						const msg = ev && ev.message ? ev.message : "Unhandled runtime error";
						window.__RTS_PROBE_PAGE_ERRORS__.push(msg);
					});
					window.addEventListener("unhandledrejection", (ev) => {
						const r = ev && ev.reason;
						window.__RTS_PROBE_PAGE_ERRORS__.push(r && r.message ? r.message : String(r || "Unhandled rejection"));
					});
				}`,
				true,
			)
			.catch(() => {});
	});

	let loadStatus = "loaded";
	let loadError;
	let title = "";
	let pageErrors = [];
	const stages = {};
	let timeoutPhase;
	let interactionCoverage = { candidateCount: 0, clickedCount: 0, skipped: [] };
	const viewportResults = [];
	const interactions = [];
	const motionResult = {
		checked: false,
		animatedElementCount: 0,
		delayMs: motionDelayMs,
		framePixelDiffRatio: 0,
		maxTranslationPx: 0,
		maxRotationDeg: 0,
		primaryTargetDisplaced: false,
		stationarySpinDetected: false,
	};

	const withTimeout = (promise, ms) =>
		Promise.race([
			promise,
			new Promise((_, reject) => setTimeout(() => reject(new Error(`Runtime probe timed out after ${ms}ms`)), ms)),
		]);

	try {
		// Stage 1: Navigate
		const navStartedAt = Date.now();
		try {
			await withTimeout(
				new Promise((resolveLoad) => {
					let settled = false;
					const finish = (status, errMsg) => {
						if (settled) return;
						settled = true;
						loadStatus = status;
						if (errMsg) loadError = errMsg;
						resolveLoad();
					};
					win.webContents.once("did-finish-load", () => finish("loaded"));
					win.webContents.once("did-fail-load", (_e, errorCode, errorDesc) => {
						if (errorCode === -3) return;
						finish("failed", `${errorCode}: ${errorDesc}`);
					});
					void win.loadURL(targetUrl).catch((err) => {
						finish("failed", err && err.message ? err.message : String(err));
					});
				}),
				remainingMs(),
			);
			stages.navigate = {
				status: loadStatus === "loaded" ? "ok" : "failed",
				durationMs: Math.max(0, Date.now() - navStartedAt),
				deadlineRemainingMs: Math.max(0, deadlineAt - Date.now()),
				...(loadError ? { error: loadError } : {}),
			};
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			const isTimeout = /timed out/i.test(msg);
			loadStatus = isTimeout ? "timed_out" : "failed";
			loadError = msg;
			if (isTimeout) timeoutPhase = "navigate";
			stages.navigate = {
				status: isTimeout ? "timed_out" : "failed",
				durationMs: Math.max(0, Date.now() - navStartedAt),
				deadlineRemainingMs: Math.max(0, deadlineAt - Date.now()),
				error: msg,
			};
		}

		// Stage 2: Viewports
		const vpStartedAt = Date.now();
		if (loadStatus !== "loaded") {
			stages.viewports = {
				status: "skipped",
				durationMs: 0,
				deadlineRemainingMs: Math.max(0, deadlineAt - Date.now()),
			};
		} else {
			try {
				for (const vp of viewports) {
					if (Date.now() >= deadlineAt) {
						throw new Error(`Runtime probe timed out after ${remainingMs()}ms`);
					}
					win.setContentSize(vp.width, vp.height);
					await settleFrame(win, 110);
					const telemetry = await withTimeout(collectViewportTelemetry(win), remainingMs());
					if (!title && telemetry.title) {
						title = telemetry.title;
					}
					if (Array.isArray(telemetry.pageErrors) && telemetry.pageErrors.length > pageErrors.length) {
						pageErrors = telemetry.pageErrors;
					}

					const img = await withTimeout(win.webContents.capturePage(), remainingMs());
					const pngBuf = img.toPNG();
					const rawSize = img.getSize();
					const rawBitmap = img.toBitmap();
					let blankInfo = analyzeBitmapBlankness(rawBitmap, rawSize.width, rawSize.height);

					// Prevent false blank alerts on tiny visible widgets/icons inside a large viewport by verifying painted rect pixels.
					if (blankInfo.blankFrame && !telemetry.rootHidden && telemetry.visibleElementCount > 0 && telemetry.paintRect) {
						const pr = telemetry.paintRect;
						const scaleX = rawSize.width > 0 ? rawSize.width / vp.width : 1;
						const scaleY = rawSize.height > 0 ? rawSize.height / vp.height : 1;
						const cropX = Math.max(0, Math.floor(pr.x * scaleX));
						const cropY = Math.max(0, Math.floor(pr.y * scaleY));
						const cropW = Math.min(rawSize.width - cropX, Math.max(1, Math.ceil(pr.width * scaleX)));
						const cropH = Math.min(rawSize.height - cropY, Math.max(1, Math.ceil(pr.height * scaleY)));
						if (cropW >= 2 && cropH >= 2) {
							try {
								const croppedImg = img.crop({ x: cropX, y: cropY, width: cropW, height: cropH });
								const croppedSize = croppedImg.getSize();
								const croppedBlank = analyzeBitmapBlankness(
									croppedImg.toBitmap(),
									croppedSize.width,
									croppedSize.height,
								);
								if (!croppedBlank.blankFrame) {
									blankInfo = croppedBlank;
								}
							} catch {
								// Keep full-frame blankInfo if crop bounds fall outside captured bitmap
							}
						}
					}

					const screenshotPath = path.join(outputDir, `${vp.name}.png`);
					fs.writeFileSync(screenshotPath, pngBuf);

					viewportResults.push({
						name: vp.name,
						width: vp.width,
						height: vp.height,
						screenshotPath,
						screenshotSha256: sha256Hex(pngBuf),
						blankFrame: blankInfo.blankFrame,
						monochromeRatio: blankInfo.monochromeRatio,
						visibleElementCount: telemetry.visibleElementCount,
						rootHidden: telemetry.rootHidden,
						rootRect: telemetry.rootRect,
						horizontalOverflowPx: telemetry.horizontalOverflowPx,
						clippedInteractiveCount: telemetry.clippedInteractiveCount,
						occludedInteractiveCount: telemetry.occludedInteractiveCount,
						occludedSamples: telemetry.occludedSamples,
					});
				}
				stages.viewports = {
					status: "ok",
					durationMs: Math.max(0, Date.now() - vpStartedAt),
					deadlineRemainingMs: Math.max(0, deadlineAt - Date.now()),
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				const isTimeout = /timed out/i.test(msg);
				stages.viewports = {
					status: isTimeout ? "timed_out" : "failed",
					durationMs: Math.max(0, Date.now() - vpStartedAt),
					deadlineRemainingMs: Math.max(0, deadlineAt - Date.now()),
					error: msg,
				};
				if (viewportResults.length === 0) {
					loadStatus = isTimeout ? "timed_out" : "failed";
					loadError = loadError || msg;
					if (isTimeout && !timeoutPhase) timeoutPhase = "viewports";
				}
			}
		}

		// Reset to first desktop viewport for motion & interaction probes
		if (loadStatus === "loaded" && Date.now() < deadlineAt) {
			win.setContentSize(firstVp.width, firstVp.height);
			await settleFrame(win, 60);
		}

		// Stage 3: Motion
		const motionStartedAt = Date.now();
		if (!probeMotion || loadStatus !== "loaded") {
			stages.motion = {
				status: "skipped",
				durationMs: 0,
				deadlineRemainingMs: Math.max(0, deadlineAt - Date.now()),
			};
		} else if (Date.now() + 200 >= deadlineAt) {
			const msg = "Deadline exhausted before motion stage";
			stages.motion = {
				status: "timed_out",
				durationMs: 0,
				deadlineRemainingMs: Math.max(0, deadlineAt - Date.now()),
				error: msg,
			};
			if (!timeoutPhase) timeoutPhase = "motion";
			if (!loadError) loadError = msg;
		} else {
			try {
				const t0At = Date.now();
				const snap0 = await withTimeout(sampleMotionTargets(win), remainingMs());
				if (snap0.hasSvgOrCanvas || snap0.animatedElementCount > 0) {
					motionResult.checked = true;
					motionResult.animatedElementCount = snap0.animatedElementCount;
					const img0 = await withTimeout(win.webContents.capturePage(), remainingMs());
					const sz0 = img0.getSize();
					const buf0 = img0.toBitmap();

					const waitMs = Math.min(motionDelayMs, Math.max(120, remainingMs() - 180));
					const elapsedBeforeSleep = Date.now() - t0At;
					const sleepMs = Math.max(80, waitMs - elapsedBeforeSleep);
					await new Promise((r) => setTimeout(r, sleepMs));
					await settleFrame(win, 0);

					const snap1 = await withTimeout(sampleMotionTargets(win), remainingMs());
					const img1 = await withTimeout(win.webContents.capturePage(), remainingMs());
					const buf1 = img1.toBitmap();
					const frame0Path = path.join(outputDir, "motion-t0.png");
					const frame1Path = path.join(outputDir, "motion-t1.png");
					fs.writeFileSync(frame0Path, img0.toPNG());
					fs.writeFileSync(frame1Path, img1.toPNG());
					motionResult.frame0Path = frame0Path;
					motionResult.frame1Path = frame1Path;

					motionResult.framePixelDiffRatio = computeBitmapDiffRatio(buf0, buf1, sz0.width, sz0.height);

					const byKey0 = new Map(snap0.samples.map((s) => [s.key, s]));
					let maxTranslationPx = 0;
					let maxRotationDeg = 0;
					for (const s1 of snap1.samples) {
						const s0 = byKey0.get(s1.key);
						if (!s0) continue;
						const dist = Math.hypot(s1.cx - s0.cx, s1.cy - s0.cy);
						if (dist > maxTranslationPx) maxTranslationPx = dist;
						const dAng = circularAngleDelta(s1.angleDeg, s0.angleDeg);
						if (dAng > maxRotationDeg) maxRotationDeg = dAng;
					}
					motionResult.maxTranslationPx = Number(maxTranslationPx.toFixed(2));
					motionResult.maxRotationDeg = Number(maxRotationDeg.toFixed(2));
					motionResult.primaryTargetDisplaced = maxTranslationPx >= 2;

					const visualAnimated =
						snap0.animatedElementCount > 0 ||
						snap1.animatedElementCount > 0 ||
						motionResult.maxRotationDeg >= 5 ||
						motionResult.framePixelDiffRatio >= 0.002;
					if (
						visualAnimated &&
						!motionResult.primaryTargetDisplaced &&
						(motionResult.maxRotationDeg >= 5 || motionResult.framePixelDiffRatio >= 0.002)
					) {
						motionResult.stationarySpinDetected = true;
					}
				}
				stages.motion = {
					status: "ok",
					durationMs: Math.max(0, Date.now() - motionStartedAt),
					deadlineRemainingMs: Math.max(0, deadlineAt - Date.now()),
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				const isTimeout = /timed out/i.test(msg);
				stages.motion = {
					status: isTimeout ? "timed_out" : "failed",
					durationMs: Math.max(0, Date.now() - motionStartedAt),
					deadlineRemainingMs: Math.max(0, deadlineAt - Date.now()),
					error: msg,
				};
				if (isTimeout && !timeoutPhase) timeoutPhase = "motion";
				if (!loadError) loadError = msg;
			}
		}

		// Stage 4: Interactions
		const intStartedAt = Date.now();
		if (!probeInteractions || loadStatus !== "loaded") {
			stages.interactions = {
				status: "skipped",
				durationMs: 0,
				deadlineRemainingMs: Math.max(0, deadlineAt - Date.now()),
			};
		} else if (Date.now() + 200 >= deadlineAt) {
			const msg = "Deadline exhausted before interactions stage";
			stages.interactions = {
				status: "timed_out",
				durationMs: 0,
				deadlineRemainingMs: Math.max(0, deadlineAt - Date.now()),
				error: msg,
			};
			if (!timeoutPhase) timeoutPhase = "interactions";
			if (!loadError) loadError = msg;
		} else {
			try {
				const consoleCountBefore = consoleErrors.length;
				const probed = await withTimeout(probePageInteractions(win, true, 3), remainingMs());
				const rawClicks = Array.isArray(probed?.results) ? probed.results : Array.isArray(probed) ? probed : [];
				if (probed?.coverage && typeof probed.coverage === "object") {
					interactionCoverage = {
						candidateCount: Number(probed.coverage.candidateCount || 0),
						clickedCount: Number(probed.coverage.clickedCount || 0),
						skipped: Array.isArray(probed.coverage.skipped) ? probed.coverage.skipped : [],
					};
				}
				const consoleErrorsAddedTotal = Math.max(0, consoleErrors.length - consoleCountBefore);
				for (let idx = 0; idx < rawClicks.length; idx += 1) {
					const item = rawClicks[idx];
					const consoleAdded = idx === rawClicks.length - 1 ? consoleErrorsAddedTotal : 0;
					const noOp =
						!item.domMutated &&
						!item.stateChanged &&
						consoleAdded === 0 &&
						(item.pageErrorsAdded || 0) === 0;
					interactions.push({
						selector: item.selector,
						label: item.label,
						clicked: Boolean(item.clicked),
						domMutated: Boolean(item.domMutated),
						stateChanged: Boolean(item.stateChanged),
						consoleErrorsAdded: consoleAdded,
						pageErrorsAdded: Number(item.pageErrorsAdded || 0),
						noOp,
					});
				}
				const latestErrors = await win.webContents
					.executeJavaScript(`Array.isArray(window.__RTS_PROBE_PAGE_ERRORS__) ? window.__RTS_PROBE_PAGE_ERRORS__ : []`, true)
					.catch(() => pageErrors);
				if (Array.isArray(latestErrors) && latestErrors.length > pageErrors.length) {
					pageErrors = latestErrors;
				}
				stages.interactions = {
					status: "ok",
					durationMs: Math.max(0, Date.now() - intStartedAt),
					deadlineRemainingMs: Math.max(0, deadlineAt - Date.now()),
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				const isTimeout = /timed out/i.test(msg);
				stages.interactions = {
					status: isTimeout ? "timed_out" : "failed",
					durationMs: Math.max(0, Date.now() - intStartedAt),
					deadlineRemainingMs: Math.max(0, deadlineAt - Date.now()),
					error: msg,
				};
				if (isTimeout && !timeoutPhase) timeoutPhase = "interactions";
				if (!loadError) loadError = msg;
			}
		}

		return {
			ok: loadStatus === "loaded" && !timeoutPhase,
			url: targetUrl,
			probeVersion: PROBE_VERSION,
			loadStatus,
			...(loadError ? { loadError } : {}),
			stages,
			...(timeoutPhase ? { timeoutPhase } : {}),
			interactionCoverage,
			title,
			outputDir,
			blockedExternalRequests,
			consoleErrors,
			pageErrors,
			failedLocalRequests,
			viewports: viewportResults,
			interactions,
			motion: motionResult,
			durationMs: Math.max(1, Date.now() - startedAt),
		};
	} catch (err) {
		const isTimeout = err instanceof Error && /timed out/i.test(err.message);
		const fatalPhase = timeoutPhase || (stages.navigate ? "viewports" : "navigate");
		return {
			ok: false,
			url: targetUrl,
			probeVersion: PROBE_VERSION,
			loadStatus: viewportResults.length > 0 && loadStatus === "loaded" ? "loaded" : isTimeout ? "timed_out" : "failed",
			loadError: err instanceof Error ? err.message : String(err),
			stages,
			...(isTimeout ? { timeoutPhase: fatalPhase } : {}),
			interactionCoverage,
			title,
			outputDir,
			blockedExternalRequests,
			consoleErrors,
			pageErrors,
			failedLocalRequests,
			viewports: viewportResults,
			interactions,
			motion: motionResult,
			durationMs: Math.max(1, Date.now() - startedAt),
		};
	} finally {
		try {
			if (!win.isDestroyed()) {
				win.destroy();
			}
		} catch {
			// Ignore close race
		}
		void probeSession.clearCache().catch(() => {});
		void probeSession.clearStorageData().catch(() => {});
	}
}

function readJsonBody(req, maxBytes = 64 * 1024) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let total = 0;
		req.on("data", (chunk) => {
			total += chunk.length;
			if (total > maxBytes) {
				reject(new Error("Request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			try {
				const raw = Buffer.concat(chunks).toString("utf8").trim();
				resolve(raw ? JSON.parse(raw) : {});
			} catch {
				reject(new Error("Invalid JSON body"));
			}
		});
		req.on("error", reject);
	});
}

function isAuthorizedBearer(req, expectedToken) {
	const authHeader = String(req.headers.authorization || "");
	if (!authHeader.startsWith("Bearer ")) return false;
	const got = Buffer.from(authHeader.slice(7).trim(), "utf8");
	const exp = Buffer.from(expectedToken, "utf8");
	return got.length === exp.length && timingSafeEqual(got, exp);
}

async function startRuntimeProbeBridge({ dataDir, BrowserWindow, session, probeRunner }) {
	const evidenceRoot = path.join(path.resolve(dataDir), "runtime-evidence");
	fs.mkdirSync(evidenceRoot, { recursive: true });
	const token = randomBytes(32).toString("hex");
	const execProbe =
		probeRunner ??
		((spec) =>
			runElectronBrowserProbe(spec, {
				BrowserWindow,
				session,
				evidenceRoot,
			}));

	let queue = Promise.resolve();
	const enqueueProbe = (spec) => {
		const task = queue.then(() => execProbe(spec));
		queue = task.catch(() => {});
		return task;
	};

	const server = http.createServer(async (req, res) => {
		res.setHeader("Content-Type", "application/json; charset=utf-8");
		res.setHeader("Cache-Control", "no-store");
		if (!isAuthorizedBearer(req, token)) {
			res.statusCode = 401;
			res.end(JSON.stringify({ error: "Unauthorized runtime probe caller" }));
			return;
		}
		const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
		if (req.method === "GET" && reqUrl.pathname === "/v1/health") {
			res.statusCode = 200;
			res.end(JSON.stringify({ ok: true, probeVersion: PROBE_VERSION, evidenceRoot }));
			return;
		}
		if (req.method === "POST" && reqUrl.pathname === "/v1/probe") {
			try {
				const body = await readJsonBody(req);
				if (!body || typeof body !== "object" || !isAllowedLoopbackProbeUrl(body.url)) {
					res.statusCode = 400;
					res.end(JSON.stringify({ error: "Provide a loopback http://127.0.0.1|localhost:<port> url" }));
					return;
				}
				if (body.outputDir !== undefined && !isPathInsideDir(String(body.outputDir), evidenceRoot)) {
					res.statusCode = 400;
					res.end(JSON.stringify({ error: "outputDir must stay inside runtime-evidence directory" }));
					return;
				}
				const result = await enqueueProbe(body);
				res.statusCode = 200;
				res.end(JSON.stringify(result));
			} catch (err) {
				res.statusCode = 500;
				res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
			}
			return;
		}
		res.statusCode = 404;
		res.end(JSON.stringify({ error: "Not found" }));
	});

	await new Promise((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", rejectListen);
			resolveListen();
		});
	});
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;

	return {
		url: `http://127.0.0.1:${port}/v1/probe`,
		healthUrl: `http://127.0.0.1:${port}/v1/health`,
		token,
		evidenceRoot,
		close: () =>
			new Promise((resolveClose) => {
				server.close(() => resolveClose());
			}),
	};
}

module.exports = {
	PROBE_VERSION,
	analyzeBitmapBlankness,
	computeBitmapDiffRatio,
	isAllowedLoopbackProbeUrl,
	isPathInsideDir,
	runElectronBrowserProbe,
	startRuntimeProbeBridge,
};
