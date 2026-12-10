import { lstatSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

const WINDOWS_RESERVED_NAMES = new Set([
	"CON",
	"PRN",
	"AUX",
	"NUL",
	"COM1",
	"COM2",
	"COM3",
	"COM4",
	"COM5",
	"COM6",
	"COM7",
	"COM8",
	"COM9",
	"LPT1",
	"LPT2",
	"LPT3",
	"LPT4",
	"LPT5",
	"LPT6",
	"LPT7",
	"LPT8",
	"LPT9",
]);

export class InvalidScopePathError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "InvalidScopePathError";
	}
}

export class PathEscapeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PathEscapeError";
	}
}

export function normalizeRelativeScope(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new InvalidScopePathError("Scope path must not be empty");
	}
	if (trimmed.includes("\0")) {
		throw new InvalidScopePathError("Scope path must not contain null bytes");
	}
	const slashed = trimmed.replace(/\\/g, "/");
	if (slashed.startsWith("/") || slashed.includes(":")) {
		throw new InvalidScopePathError(`Absolute path, drive prefix, or alternate data stream rejected: ${raw}`);
	}

	const rawParts = slashed.split("/").filter((part) => part.length > 0 && part !== ".");
	if (rawParts.length === 0) {
		return ".";
	}
	for (const part of rawParts) {
		if (part === "..") {
			throw new InvalidScopePathError(`Parent directory traversal rejected: ${raw}`);
		}
		const base = part.split(".")[0].toUpperCase();
		if (WINDOWS_RESERVED_NAMES.has(base)) {
			throw new InvalidScopePathError(`Reserved Windows device name rejected in path: ${raw}`);
		}
	}
	return rawParts.join("/");
}

export function resolveCandidateToRelativeScope(baseDir: string, candidatePath: string): string {
	const trimmed = candidatePath.trim();
	if (!trimmed) {
		throw new InvalidScopePathError("Candidate path must not be empty");
	}
	if (trimmed.includes("\0")) {
		throw new InvalidScopePathError("Candidate path must not contain null bytes");
	}
	const looksAbsolute = /^([a-zA-Z]:[\\/]|[\\/]{2}|\/)/.test(trimmed);
	if (!looksAbsolute) {
		return normalizeRelativeScope(trimmed);
	}
	const normalizedBase = resolve(baseDir);
	const normalizedTarget = resolve(trimmed);
	const cmpBase = canonicalComparePath(normalizedBase);
	const cmpTarget = canonicalComparePath(normalizedTarget);
	if (cmpTarget === cmpBase) {
		return ".";
	}
	const prefix = cmpBase.endsWith(sep) ? cmpBase : `${cmpBase}${sep}`;
	if (!cmpTarget.startsWith(prefix)) {
		throw new PathEscapeError(`Path resolves outside workspace boundary: ${candidatePath}`);
	}
	const rel = normalizedTarget.slice(normalizedBase.length).replace(/^[\\/]+/, "");
	return normalizeRelativeScope(rel || ".");
}

export function canonicalComparePath(relPath: string): string {
	return process.platform === "win32" ? relPath.toLowerCase() : relPath;
}

export function pathsOverlap(a: string, b: string): boolean {
	const ca = canonicalComparePath(normalizeRelativeScope(a));
	const cb = canonicalComparePath(normalizeRelativeScope(b));
	if (ca === "." || cb === ".") {
		return true;
	}
	return ca === cb || ca.startsWith(`${cb}/`) || cb.startsWith(`${ca}/`);
}

export function isPathWithinRoots(relPath: string, roots: readonly string[]): boolean {
	const canonTarget = canonicalComparePath(normalizeRelativeScope(relPath));
	for (const root of roots) {
		const canonRoot = canonicalComparePath(normalizeRelativeScope(root));
		if (canonRoot === ".") {
			return true;
		}
		if (canonTarget === "." && canonRoot !== ".") {
			continue;
		}
		if (canonTarget === canonRoot || canonTarget.startsWith(`${canonRoot}/`)) {
			return true;
		}
	}
	return false;
}

export function assertNoSymlinkEscape(
	baseDir: string,
	relPath: string,
	options?: { checkHardLinks?: boolean },
): string {
	const cleanRel = normalizeRelativeScope(relPath);
	const realBase = realpathSync(baseDir);
	if (cleanRel === ".") {
		return realBase;
	}
	const segments = cleanRel.split("/");
	let current = realBase;
	for (let i = 0; i < segments.length; i += 1) {
		current = resolve(current, segments[i]);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(current);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") {
				// Remaining tail does not exist yet (e.g., new file write target); parent prefixes were verified.
				return resolve(realBase, ...segments);
			}
			throw error;
		}
		if (stat.isSymbolicLink()) {
			throw new PathEscapeError(`Symbolic link or junction rejected at ${cleanRel}`);
		}
		if (options?.checkHardLinks && stat.isFile() && stat.nlink > 1) {
			throw new PathEscapeError(`Hard-linked file (nlink=${stat.nlink}) rejected at ${cleanRel}`);
		}
		const resolvedCurrent = realpathSync(current);
		const cmpBase = canonicalComparePath(realBase);
		const cmpCurrent = canonicalComparePath(resolvedCurrent);
		const prefix = cmpBase.endsWith(sep) ? cmpBase : `${cmpBase}${sep}`;
		if (cmpCurrent !== cmpBase && !cmpCurrent.startsWith(prefix)) {
			throw new PathEscapeError(`Resolved path escapes workspace boundary: ${cleanRel}`);
		}
	}
	return current;
}
