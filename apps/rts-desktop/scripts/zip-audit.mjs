const FORBIDDEN_ZIP_ENTRY_PATTERNS = [
	{ reason: "parent directory traversal", pattern: /(?:^|[\\/])\.\.(?:[\\/]|$)/ },
	{ reason: "user vault file", pattern: /(?:^|\/)vault\.v1\.json$/i },
	{ reason: "user preferences file", pattern: /(?:^|\/)prefs\.v1\.json$/i },
	{ reason: "environment secret file", pattern: /(?:^|\/)\.env(?:\..+)?$/i },
	{ reason: "sqlite database artifact", pattern: /\.(?:sqlite|sqlite3|db)(?:-(?:wal|shm|journal))?$/i },
	{ reason: "git repository metadata", pattern: /(?:^|\/)\.git(?:\/|$)/i },
	{ reason: "internal architecture review doc", pattern: /RTS对话重构评审\.md$/i },
	{ reason: "internal kernel design/acceptance docs", pattern: /(?:^|\/)packages\/rts-kernel\/docs(?:\/|$)/i },
	{
		reason: "host home path",
		pattern: /(?:^[A-Za-z]:[\\/](?:Users|home)[\\/]|^(?:[^\\/]+[\\/])?(?:Users|home)[\\/])/i,
	},
	{ reason: "host home user directory", pattern: /(?:^|[\\/])Users[\\/][^\\/]+[\\/]/ },
	{ reason: "agent local profile directory", pattern: /(?:^|\/)\.(?:claude|codex|cursor|gemini)(?:\/|$)/i },
];

export function auditPortableZipEntries(entryPaths) {
	const violations = [];
	let checkedCount = 0;
	for (const raw of entryPaths) {
		const normalized = String(raw).trim().replace(/\\/g, "/");
		if (!normalized) continue;
		checkedCount += 1;
		for (const rule of FORBIDDEN_ZIP_ENTRY_PATTERNS) {
			if (rule.pattern.test(normalized)) {
				violations.push(`${rule.reason}: ${normalized}`);
				break;
			}
		}
	}
	return {
		ok: violations.length === 0,
		checkedCount,
		violations,
	};
}
