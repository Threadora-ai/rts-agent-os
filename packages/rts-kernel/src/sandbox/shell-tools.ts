import {
	createBashToolDefinition,
	createPowerShellToolDefinition,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createSandboxedShellOperations, type SandboxPolicy } from "./sandbox-runner.ts";

export function createSandboxedShellCustomTools(
	workingDir: string,
	toolNames: readonly string[],
	policyFactory: (cwd: string) => SandboxPolicy,
): ToolDefinition[] {
	const nameSet = new Set(toolNames);
	const customTools: ToolDefinition[] = [];
	if (nameSet.has("powershell")) {
		customTools.push(
			createPowerShellToolDefinition(workingDir, {
				operations: createSandboxedShellOperations("powershell", policyFactory),
			}) as unknown as ToolDefinition,
		);
	}
	if (nameSet.has("bash")) {
		customTools.push(
			createBashToolDefinition(workingDir, {
				operations: createSandboxedShellOperations("bash", policyFactory),
			}) as unknown as ToolDefinition,
		);
	}
	return customTools;
}
