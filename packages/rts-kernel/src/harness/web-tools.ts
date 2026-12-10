import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const denied = new BlockList();
for (const [address, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
] as const)
	denied.addSubnet(address, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [
	["2001::", 23],
	["2001:db8::", 32],
	["2002::", 16],
	["3fff::", 20],
] as const)
	denied.addSubnet(address, prefix, "ipv6");

type Address = { address: string; family: number };
interface SearchHit {
	title: string;
	url: string;
	snippet: string;
}
interface NetworkOptions {
	dnsLookup?: (hostname: string, options: { all: true }) => Promise<Address[]>;
	fetchImpl?: (url: URL, options: { signal: AbortSignal; redirect: "manual"; address: Address }) => Promise<Response>;
	searchTransport?: (query: string, signal: AbortSignal) => Promise<SearchHit[]>;
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	signal.throwIfAborted();
	let rejectAbort: () => void = () => {};
	const aborted = new Promise<never>((_, reject) => {
		rejectAbort = () => reject(signal.reason);
		signal.addEventListener("abort", rejectAbort, { once: true });
	});
	try {
		return await Promise.race([promise, aborted]);
	} finally {
		signal.removeEventListener("abort", rejectAbort);
	}
}

async function publicTarget(raw: string, options: NetworkOptions, signal: AbortSignal) {
	const url = new URL(raw);
	const host = url.hostname
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "")
		.toLowerCase();
	if (
		!["https:", "http:"].includes(url.protocol) ||
		url.username ||
		url.password ||
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host === "metadata.google.internal"
	)
		throw new Error("Public HTTP(S) URL required");
	const family = isIP(host);
	const addresses = family
		? [{ address: host, family }]
		: await abortable((options.dnsLookup ?? lookup)(host, { all: true }), signal);
	if (
		!addresses.length ||
		addresses.some(({ address }) => {
			const type = isIP(address);
			return type === 4
				? denied.check(address, "ipv4")
				: type !== 6 || !globalV6.check(address, "ipv6") || denied.check(address, "ipv6");
		})
	)
		throw new Error("Private or reserved address denied");
	return { url, address: addresses[0] };
}

// Dial the inspected address while retaining the URL hostname for Host and TLS verification.
function pinnedRequest(url: URL, { signal, address }: { signal: AbortSignal; address: Address }): Promise<Response> {
	return new Promise((resolve, reject) => {
		const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
			url,
			{
				agent: false,
				signal,
				family: address.family,
				lookup: (_host, _options, done) => done(null, address.address, address.family),
				headers: {
					"user-agent": "RTS-Documentation/0.4",
					accept: "text/html,text/plain,application/json,text/markdown",
				},
			},
			(res) => {
				const status = res.statusCode ?? 500;
				const headers = new Headers();
				for (const [k, v] of Object.entries(res.headers))
					if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
				if ([204, 205, 304].includes(status)) {
					res.resume();
					resolve(new Response(null, { status, headers }));
					return;
				}
				resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }));
			},
		);
		req.on("error", reject);
		req.end();
	});
}

function plain(s: string) {
	return s
		.replace(/<[^>]*>/g, " ")
		.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (v) => {
			const n =
				v[1] === "#" ? Number.parseInt(v.slice(v[2] === "x" ? 3 : 2, -1), v[2] === "x" ? 16 : 10) : undefined;
			if (n !== undefined) return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
			return (
				{ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&nbsp;": " " }[v.toLowerCase()] ??
				v
			);
		})
		.replace(/[ \t]+/g, " ")
		.trim();
}

async function documentBody(raw: string, options: NetworkOptions, signal: AbortSignal) {
	for (let hop = 0; hop <= 3; hop++) {
		const { url, address } = await publicTarget(raw, options, signal);
		const response = await abortable(
			(options.fetchImpl ?? pinnedRequest)(url, { address, signal, redirect: "manual" }),
			signal,
		);
		const location = response.headers.get("location");
		if (location && [301, 302, 303, 307, 308].includes(response.status)) {
			await response.body?.cancel();
			if (hop === 3) throw new Error("Redirect limit reached");
			raw = new URL(location, url).href;
			continue;
		}
		const reader = response.body?.getReader();
		const decoder = new TextDecoder();
		let bytes = 0,
			body = "",
			truncated = false;
		if (reader)
			try {
				for (;;) {
					const { done, value } = await abortable(reader.read(), signal);
					if (done) break;
					const room = 512_000 - bytes;
					body += decoder.decode(value.subarray(0, room), { stream: true });
					bytes += value.length;
					if (bytes > 512_000) {
						truncated = true;
						break;
					}
				}
			} finally {
				await reader.cancel().catch(() => {});
			}
		return {
			body: body + decoder.decode(),
			finalUrl: url.href,
			status: response.status,
			truncated,
			html:
				/html/i.test(response.headers.get("content-type") ?? "") ||
				/^\s*<(?:!doctype|html|head|title|h1)\b/i.test(body),
		};
	}
	throw new Error("Redirect limit reached");
}

export function webClient(options: NetworkOptions = {}) {
	return {
		async fetch(url: string, maxChars = 20_000, timeoutMs = 15_000, abort?: AbortSignal) {
			const signal = AbortSignal.any([
				AbortSignal.timeout(Math.max(1, Math.min(30_000, timeoutMs))),
				...(abort ? [abort] : []),
			]);
			const res = await documentBody(url, options, signal);
			let content = res.body,
				title = "";
			if (res.html) {
				content = content.replace(
					/<!--[\s\S]*?(?:-->|$)|<(script|style|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,
					"",
				);
				title = plain(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(content)?.[1] ?? "");
				content = content
					.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
					.replace(
						/<a\b[^>]*?\bhref=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi,
						(_m, href: string, label: string) => {
							try {
								const link = new URL(plain(href), res.finalUrl);
								if (["https:", "http:"].includes(link.protocol))
									return "[" + plain(label) + "](" + link.href + ")";
							} catch {}
							return plain(label);
						},
					)
					.replace(/<h([1-6])\b[^>]*>/gi, (_m, d: string) => "\n" + "#".repeat(Number(d)) + " ")
					.replace(/<\/(?:p|div|h[1-6]|li|tr)>|<br\s*\/?>/gi, "\n");
				content = plain(content)
					.replace(/\n[ \t]+/g, "\n")
					.replace(/\n{3,}/g, "\n\n");
			}
			const limit = Math.max(1, Math.min(20000, maxChars));
			return {
				url,
				finalUrl: res.finalUrl,
				status: res.status,
				title: title.slice(0, 300),
				content: content.slice(0, limit),
				truncated: res.truncated || content.length > limit,
				fetchedAt: new Date().toISOString(),
			};
		},
		async search(query: string, maxResults = 5, abort?: AbortSignal) {
			const signal = AbortSignal.any([AbortSignal.timeout(15000), ...(abort ? [abort] : [])]);
			let raw: SearchHit[];
			if (options.searchTransport) raw = await abortable(options.searchTransport(query, signal), signal);
			else {
				const res = await documentBody(
					"https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query),
					options,
					signal,
				);
				if (res.status !== 200) throw new Error("Search provider HTTP " + res.status);
				raw = [];
				for (const m of res.body.matchAll(
					/<a\b[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a\b[^>]*class="result__a"|$)/gi,
				)) {
					try {
						const link = new URL(plain(m[1]), res.finalUrl);
						raw.push({
							title: plain(m[2]),
							url: link.searchParams.get("uddg") ?? link.href,
							snippet: plain(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/i.exec(m[3])?.[1] ?? ""),
						});
					} catch {}
				}
			}
			const results: SearchHit[] = [];
			for (const hit of raw.slice(0, 32)) {
				try {
					const { url } = await publicTarget(hit.url, options, signal);
					results.push({
						url: url.href,
						title: plain(hit.title).slice(0, 300),
						snippet: plain(hit.snippet).slice(0, 700),
					});
				} catch {
					signal.throwIfAborted();
				}
				if (results.length >= Math.max(1, Math.min(8, maxResults))) break;
			}
			return results;
		},
	};
}

export function createWebTools(options: NetworkOptions = {}): ToolDefinition[] {
	const client = webClient(options);
	const fetchArgs = Type.Object({
		url: Type.String({ maxLength: 4096 }),
		maxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 20000 })),
		timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 30000 })),
	});
	const searchArgs = Type.Object({
		query: Type.String({ minLength: 1, maxLength: 500 }),
		maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 8 })),
	});
	const fetch: ToolDefinition<typeof fetchArgs> = {
		name: "web_fetch",
		label: "Fetch documentation",
		description: "Read a public HTTP document.",
		parameters: fetchArgs,
		async execute(_id, p, signal) {
			const details = await client.fetch(p.url, p.maxChars, p.timeoutMs, signal);
			while (JSON.stringify(details).length > 23500 && details.content.length) {
				details.content = details.content.slice(0, Math.floor(details.content.length * 0.85));
				details.truncated = true;
			}
			return { details, content: [{ type: "text", text: JSON.stringify(details) }] };
		},
	};
	const search: ToolDefinition<typeof searchArgs> = {
		name: "web_search",
		label: "Search documentation",
		description: "Search public web documentation.",
		parameters: searchArgs,
		async execute(_id, p, signal) {
			const details = await client.search(p.query, p.maxResults, signal);
			return { details, content: [{ type: "text", text: JSON.stringify(details) }] };
		},
	};
	return [fetch as ToolDefinition, search as ToolDefinition];
}
