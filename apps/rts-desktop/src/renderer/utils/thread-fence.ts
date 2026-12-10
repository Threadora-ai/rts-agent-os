export interface ThreadFenceToken {
	threadId: string;
	workspaceId?: string;
	epoch: number;
}

export interface ThreadSubOpToken extends ThreadFenceToken {
	op: string;
	opSeq: number;
}

export interface ThreadFenceTracker {
	enter(threadId: string, workspaceId?: string): ThreadFenceToken;
	updateWorkspace(threadId: string, workspaceId?: string): ThreadFenceToken | null;
	reset(): void;
	getCurrent(): ThreadFenceToken | null;
	isCurrent(token: ThreadFenceToken | null | undefined): boolean;
	beginSubOp(op: string, expectedThreadId?: string): ThreadSubOpToken | null;
	isSubOpCurrent(token: ThreadSubOpToken | null | undefined): boolean;
}

/**
 * Monotonic identity fence preventing out-of-order and ABA stale async responses
 * from writing into UI state after switching threads or rebinding workspaces.
 */
export function createThreadFenceTracker(): ThreadFenceTracker {
	let epoch = 0;
	let current: ThreadFenceToken | null = null;
	const subOpSeqs = new Map<string, number>();

	const isCurrent = (token: ThreadFenceToken | null | undefined): boolean => {
		if (!token || !current) return false;
		return (
			current.epoch === token.epoch &&
			current.threadId === token.threadId &&
			current.workspaceId === token.workspaceId
		);
	};

	return {
		enter(threadId: string, workspaceId?: string): ThreadFenceToken {
			epoch += 1;
			subOpSeqs.clear();
			current = { threadId, workspaceId, epoch };
			return { ...current };
		},
		updateWorkspace(threadId: string, workspaceId?: string): ThreadFenceToken | null {
			if (!current || current.threadId !== threadId) {
				return null;
			}
			epoch += 1;
			subOpSeqs.clear();
			current = { threadId, workspaceId, epoch };
			return { ...current };
		},
		reset(): void {
			epoch += 1;
			subOpSeqs.clear();
			current = null;
		},
		getCurrent(): ThreadFenceToken | null {
			return current ? { ...current } : null;
		},
		isCurrent,
		beginSubOp(op: string, expectedThreadId?: string): ThreadSubOpToken | null {
			if (!current) return null;
			if (expectedThreadId !== undefined && current.threadId !== expectedThreadId) {
				return null;
			}
			const nextSeq = (subOpSeqs.get(op) ?? 0) + 1;
			subOpSeqs.set(op, nextSeq);
			return {
				...current,
				op,
				opSeq: nextSeq,
			};
		},
		isSubOpCurrent(token: ThreadSubOpToken | null | undefined): boolean {
			if (!token || !isCurrent(token)) return false;
			return subOpSeqs.get(token.op) === token.opSeq;
		},
	};
}
