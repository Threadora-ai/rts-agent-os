import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyPatchTransaction, PatchValidationError, resolveReplacement } from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function applyResolved(
	originalBytes: Buffer,
	oldText: string,
	newText: string,
): {
	bytes: Buffer;
	rank: string;
	startLine: number;
	endLine: number;
} {
	const edit = resolveReplacement(originalBytes, oldText, newText, "sample.txt");
	return {
		bytes: Buffer.concat([
			originalBytes.subarray(0, edit.startByte),
			edit.replacementBytes,
			originalBytes.subarray(edit.endByte),
		]),
		rank: edit.rank,
		startLine: edit.matchedStartLine,
		endLine: edit.matchedEndLine,
	};
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

describe("T1-C.3 Ranked Fuzzy Patch Matching", () => {
	it("1. Prefers exact Rank 1 over fuzzy candidates and rejects overlapping exact duplicates immediately", () => {
		const exactPlusFuzzy = Buffer.from(["  targetCall()  ", "targetCall()", "    targetCall()"].join("\n"), "utf8");
		const res = applyResolved(exactPlusFuzzy, "  targetCall()  ", "  exactHit()  ");
		expect(res.rank).toBe("exact");
		expect(res.bytes.toString("utf8")).toBe(["  exactHit()  ", "targetCall()", "    targetCall()"].join("\n"));

		// Overlapping exact matches must reject immediately without falling back to fuzzy ranks.
		const overlapBuf = Buffer.from("aaa\nbbb\n", "utf8");
		expect(() => resolveReplacement(overlapBuf, "aa", "zz", "overlap.txt")).toThrowError(PatchValidationError);
	});

	it("2. Rejects ambiguity at each rank with bounded candidate line numbers and refuses fall-through", () => {
		// >10 exact matches -> bounded line list
		const manyExact = Buffer.from(
			Array.from({ length: 12 }, (_, idx) => `const marker_${idx} = dupeLine();`).join("\n"),
			"utf8",
		);
		let exactErr = "";
		try {
			resolveReplacement(manyExact, "dupeLine()", "fixed()", "many.ts");
		} catch (err) {
			exactErr = (err as Error).message;
		}
		expect(exactErr).toContain("line(s)");
		expect(exactErr).toContain("(+2 more)");

		// Ambiguous at Rank 2 (trailing whitespace + CRLF differences across 2 occurrences) MUST fail without falling through.
		const rank2Ambig = Buffer.from("alpha()  \r\nstep2()\r\nmiddle()\r\nalpha()\t\r\nstep2()\r\n", "utf8");
		expect(() => resolveReplacement(rank2Ambig, "alpha()\nstep2()", "beta()\nstep2()", "ambig2.ts")).toThrowError(
			/line-ending\/trailing-whitespace normalization.*line\(s\) 1, 4/u,
		);

		// Ambiguous at Rank 3 (uniform indent shifts on 2 occurrences) MUST fail with candidate lines.
		const rank3Ambig = Buffer.from("  foo()\n  bar()\nsep()\n    foo()\n    bar()\n", "utf8");
		expect(() => resolveReplacement(rank3Ambig, "foo()\nbar()", "baz()\nqux()", "ambig3.ts")).toThrowError(
			/uniform-indent normalization.*line\(s\) 1, 4/u,
		);
	});

	it("3. Rejects empty and whitespace-only fuzzy anchors", () => {
		const buf = Buffer.from("line1\n    \nline3\n", "utf8");
		expect(() => resolveReplacement(buf, "", "x", "empty.ts")).toThrowError(PatchValidationError);
		expect(() => resolveReplacement(buf, "   \n  \t", "x", "ws.ts")).toThrowError(/whitespace-only anchor/u);
	});

	it("4. Handles Rank 2 CRLF/LF normalization and trailing spaces/tabs while preserving local CRLF and untouched bytes", () => {
		const orig = Buffer.from("header = 1;\r\nfn run() {   \r\n  return 1;\t \r\n}\r\nfooter = 2;\r\n", "utf8");
		const res = applyResolved(orig, "fn run() {\n  return 1;\n}\n", "fn run() {\n  return 42;\n}\n");
		expect(res.rank).toBe("line_endings_and_trailing_ws");
		expect(res.bytes.toString("utf8")).toBe("header = 1;\r\nfn run() {\r\n  return 42;\r\n}\r\nfooter = 2;\r\n");
	});

	it("5. Preserves UTF-8 BOM across Rank 1, Rank 2, and Rank 3 edits on line 1", () => {
		const bom = Buffer.from([0xef, 0xbb, 0xbf]);

		// Rank 1 exact edit on line 1
		const f1 = Buffer.concat([bom, Buffer.from("const a = 1;\nconst b = 2;\n", "utf8")]);
		const r1 = applyResolved(f1, "const a = 1;", "const a = 10;");
		expect(r1.rank).toBe("exact");
		expect(r1.bytes.subarray(0, 3).equals(bom)).toBe(true);
		expect(r1.bytes.subarray(3).toString("utf8")).toBe("const a = 10;\nconst b = 2;\n");

		// Rank 2 CRLF + trailing ws edit on line 1
		const f2 = Buffer.concat([bom, Buffer.from("const a = 1;  \r\nconst b = 2;\r\n", "utf8")]);
		const r2 = applyResolved(f2, "const a = 1;\nconst b = 2;\n", "const a = 20;\nconst b = 2;\n");
		expect(r2.rank).toBe("line_endings_and_trailing_ws");
		expect(r2.bytes.subarray(0, 3).equals(bom)).toBe(true);
		expect(r2.bytes.subarray(3).toString("utf8")).toBe("const a = 20;\r\nconst b = 2;\r\n");

		// Rank 3 uniform indent edit on line 1
		const f3 = Buffer.concat([bom, Buffer.from("  const a = 1;\n  const b = 2;\n", "utf8")]);
		const r3 = applyResolved(f3, "const a = 1;\nconst b = 2;\n", "const a = 30;\nconst b = 2;\n");
		expect(r3.rank).toBe("uniform_indent");
		expect(r3.bytes.subarray(0, 3).equals(bom)).toBe(true);
		expect(r3.bytes.subarray(3).toString("utf8")).toBe("  const a = 30;\n  const b = 2;\n");
	});

	it("6. Computes exact byte offsets around multi-byte UTF-8 CJK and emoji characters", () => {
		const orig = Buffer.from(
			'// 前置中文说明 🚀\n  function greet() {\n    return "你好世界 ✨";\t \n  }\n// 尾部保留 🎯\n',
			"utf8",
		);
		const res = applyResolved(
			orig,
			'function greet() {\n  return "你好世界 ✨";\n}',
			'function greet() {\n  return "星际探索 🛰️";\n}',
		);
		expect(res.rank).toBe("uniform_indent");
		expect(res.bytes.toString("utf8")).toBe(
			'// 前置中文说明 🚀\n  function greet() {\n    return "星际探索 🛰️";\n  }\n// 尾部保留 🎯\n',
		);
	});

	it("7 & 8. Shifts uniform added/removed spaces & tabs accurately, rejects unequal indent drift and tab/space confusion", () => {
		// Added indent (file has +4 spaces over oldText)
		const addSpaces = Buffer.from("if (ready) {\n    stepOne();\n        nested();\n    stepTwo();\n}\n", "utf8");
		const rAdd = applyResolved(
			addSpaces,
			"stepOne();\n    nested();\nstepTwo();",
			"stepOne();\n    nestedNew();\nstepTwo();",
		);
		expect(rAdd.rank).toBe("uniform_indent");
		expect(rAdd.bytes.toString("utf8")).toBe(
			"if (ready) {\n    stepOne();\n        nestedNew();\n    stepTwo();\n}\n",
		);

		// Removed indent (oldText has +2 spaces over file)
		const remSpaces = Buffer.from("root();\nstepOne();\n  inner();\nend();\n", "utf8");
		const rRem = applyResolved(remSpaces, "  stepOne();\n    inner();", "  stepOne();\n    innerUpdated();");
		expect(rRem.rank).toBe("uniform_indent");
		expect(rRem.bytes.toString("utf8")).toBe("root();\nstepOne();\n  innerUpdated();\nend();\n");

		// Uniform tab prefix over space-indented inner line
		const addTab = Buffer.from("fn() {\n\tlet x = 1;\n\t  let y = 2;\n}\n", "utf8");
		const rTab = applyResolved(addTab, "let x = 1;\n  let y = 2;", "let x = 10;\n  let y = 20;");
		expect(rTab.rank).toBe("uniform_indent");
		expect(rTab.bytes.toString("utf8")).toBe("fn() {\n\tlet x = 10;\n\t  let y = 20;\n}\n");

		// Reject tab vs space mismatch at equal indentation level
		const tabFile = Buffer.from("\tcallMe();\n", "utf8");
		expect(() => resolveReplacement(tabFile, "  callMe();", "  changed();", "tabspace.ts")).toThrowError(
			PatchValidationError,
		);

		// Reject unequal indent drift across block lines
		const unequalDrift = Buffer.from("  alpha();\n      beta();\n", "utf8");
		expect(() =>
			resolveReplacement(unequalDrift, "alpha();\n  beta();", "alpha();\n  beta2();", "drift.ts"),
		).toThrowError(PatchValidationError);
	});

	it("9. Preserves blank lines inside fuzzy blocks, final-newline state, and empty replacements cleanly", () => {
		// Blank lines + missing final newline preserved when both old/new include trailing \n or neither does
		const noFinalNl = Buffer.from("head();\n    first();\n\n    second();", "utf8");
		const keptNoNl = applyResolved(noFinalNl, "first();\n\nsecond();\n", "firstA();\n\nsecondB();\n");
		expect(keptNoNl.rank).toBe("uniform_indent");
		expect(keptNoNl.bytes.toString("utf8")).toBe("head();\n    firstA();\n\n    secondB();");

		// Explicit addition of final newline (!oldHasTrailingEol && newHasTrailingEol)
		const addedFinalNl = applyResolved(noFinalNl, "first();\n\nsecond();", "firstA();\n\nsecondB();\n");
		expect(addedFinalNl.bytes.toString("utf8")).toBe("head();\n    firstA();\n\n    secondB();\n");

		// Explicit removal of final newline (withFinalNl -> newText without trailing \n)
		const withFinalNl = Buffer.from("  alpha();\r\n  beta();\r\n", "utf8");
		const removedFinalNl = applyResolved(withFinalNl, "alpha();\nbeta();\n", "alpha2();\nbeta2()");
		expect(removedFinalNl.bytes.toString("utf8")).toBe("  alpha2();\r\n  beta2()");

		// Deleting block to empty newText leaves zero leftover blank lines
		const deleted = applyResolved(
			Buffer.from("keep1();\n  dropA();\n  dropB();\nkeep2();\n", "utf8"),
			"dropA();\ndropB();\n",
			"",
		);
		expect(deleted.bytes.toString("utf8")).toBe("keep1();\nkeep2();\n");
	});

	it("10. Integrates cleanly with applyPatchTransaction including full multi-file rollback on failure", async () => {
		const root = makeTempDir("t1c3-patch-tx-");
		const wsDir = join(root, "ws");
		const journalsDir = join(root, "journals");
		const locksDir = join(root, "locks");
		mkdirSync(wsDir, { recursive: true });
		mkdirSync(journalsDir, { recursive: true });
		mkdirSync(locksDir, { recursive: true });

		const aBytes = Buffer.from("\uFEFF  function hello() {\r\n    return 'hi';  \r\n  }\r\n", "utf8");
		const bBytes = Buffer.from("const b = 1;\n", "utf8");
		writeFileSync(join(wsDir, "a.ts"), aBytes);
		writeFileSync(join(wsDir, "b.ts"), bBytes);

		// Batch fails because b.ts replace text is missing -> a.ts must remain byte-for-byte untouched!
		await expect(
			applyPatchTransaction(
				{
					operations: [
						{
							kind: "replace",
							path: "a.ts",
							oldText: "function hello() {\n  return 'hi';\n}\n",
							newText: "function hello() {\n  return 'ok';\n}\n",
						},
						{
							kind: "replace",
							path: "b.ts",
							oldText: "nonexistent()",
							newText: "updated()",
						},
					],
				},
				{ workspaceId: "ws-1", workingDir: wsDir, journalsDir, locksDir },
			),
		).rejects.toThrowError(PatchValidationError);

		expect(readFileSync(join(wsDir, "a.ts")).equals(aBytes)).toBe(true);
		expect(readFileSync(join(wsDir, "b.ts")).equals(bBytes)).toBe(true);

		// Successful transactional fuzzy replace + create + approved delete
		writeFileSync(join(wsDir, "obsolete.ts"), "removeMe\n", "utf8");
		const ok = await applyPatchTransaction(
			{
				operations: [
					{
						kind: "replace",
						path: "a.ts",
						oldText: "function hello() {\n  return 'hi';\n}\n",
						newText: "function hello() {\n  return 'ok';\n}\n",
					},
					{ kind: "create", path: "created.ts", newText: "export const created = true;\n" },
					{ kind: "delete", path: "obsolete.ts", oldText: "removeMe\n" },
				],
			},
			{
				workspaceId: "ws-1",
				workingDir: wsDir,
				journalsDir,
				locksDir,
				confirmDelete: async (paths) => paths.length === 1 && paths[0] === "obsolete.ts",
			},
		);

		expect(ok.changedPaths).toEqual(["a.ts", "created.ts", "obsolete.ts"]);
		const updatedA = readFileSync(join(wsDir, "a.ts"));
		expect(updatedA.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
		expect(updatedA.subarray(3).toString("utf8")).toBe("  function hello() {\r\n    return 'ok';\r\n  }\r\n");
		expect(existsSync(join(wsDir, "created.ts"))).toBe(true);
		expect(existsSync(join(wsDir, "obsolete.ts"))).toBe(false);
	});
});
