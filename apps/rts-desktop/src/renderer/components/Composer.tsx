import { type CSSProperties, type ClipboardEvent, type DragEvent, useEffect, useMemo, useRef, useState } from "react";
import { desktopApi, KernelApiError } from "../api.ts";
import type {
	DesktopInteractionStyle,
	ProviderAuthStatus,
	ProviderPreset,
	SendKeyMode,
	ThinkingLevel,
	ThreadAttachmentRecord,
	ThreadModelCapabilities,
	ThreadRecord,
	VaultProviderSummary,
	VerificationFinding,
} from "../types.ts";
import {
	buildAvailableModelCatalog,
	resolveSelectableThinkingLevels,
	THINKING_DEPTH_SHORT_LABELS,
} from "../utils/model-resolver.ts";
import { handleSpotlightMove } from "../utils/spotlight.ts";
import { FolderIcon, ImageIcon, SendIcon, SparklesIcon, StopIcon, XIcon } from "./Icons.tsx";
import { PaperPlaneSendButton } from "./ui-moments/index.ts";

const MAX_COMPOSER_IMAGES = 4;
const MAX_COMPOSER_IMAGE_BYTES = 5 * 1024 * 1024;

interface PendingAttachmentItem {
	record: ThreadAttachmentRecord;
	previewUrl: string;
}

function formatImageSizeLabel(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

type ComposerSlashAction = "redblue" | "diff" | "compact" | "style" | "new";

interface ComposerProps {
	thread: ThreadRecord;
	draftText: string;
	onDraftChange: (next: string) => void;
	isUnbound?: boolean;
	hasMessages?: boolean;
	settingsOpen?: boolean;
	redBlueEnabled?: boolean;
	interactionStyle?: DesktopInteractionStyle;
	onChangeInteractionStyle?: (style: DesktopInteractionStyle) => void;
	presets: ProviderPreset[];
	authStatus: ProviderAuthStatus[];
	vaultSummary: VaultProviderSummary[];
	sendKeyMode: SendKeyMode;
	modelCapabilities?: ThreadModelCapabilities;
	visionBridgeLabel?: string | null;
	effectiveThinkingLevel?: ThinkingLevel;
	availableThinkingLevels?: ThinkingLevel[];
	onChangeThinkingLevel?: (level: ThinkingLevel) => Promise<void> | void;
	switchedModelNotice?: boolean;
	resyncingKeys?: boolean;
	replyToFinding?: VerificationFinding | null;
	onClearReplyToFinding?: () => void;
	focusComposerNonce?: number;
	onBindWorkspace?: () => void;
	onResyncKeys?: () => Promise<void>;
	onSlashAction?: (cmd: ComposerSlashAction) => void;
	onSend: (text: string, mode: "send" | "queue" | "steer", attachmentIds?: string[]) => Promise<void>;
	onAbort: () => Promise<void>;
	onSwitchMainModel: (providerId: string, modelId: string) => Promise<void>;
	onOpenSettings: () => void;
}

export function Composer({
	thread,
	draftText,
	onDraftChange,
	isUnbound = false,
	hasMessages = false,
	settingsOpen = false,
	redBlueEnabled = false,
	interactionStyle = "claude",
	onChangeInteractionStyle,
	presets,
	authStatus,
	vaultSummary,
	sendKeyMode,
	modelCapabilities,
	visionBridgeLabel = null,
	effectiveThinkingLevel,
	availableThinkingLevels,
	onChangeThinkingLevel,
	switchedModelNotice = false,
	resyncingKeys = false,
	replyToFinding = null,
	onClearReplyToFinding,
	focusComposerNonce = 0,
	onBindWorkspace,
	onResyncKeys,
	onSlashAction,
	onSend,
	onAbort,
	onSwitchMainModel,
	onOpenSettings,
}: ComposerProps) {
	const text = draftText;
	const [sending, setSending] = useState(false);
	const [uploadingImages, setUploadingImages] = useState(false);
	const [isDragOver, setIsDragOver] = useState(false);
	const [pendingAttachments, setPendingAttachments] = useState<PendingAttachmentItem[]>([]);
	const [attachmentError, setAttachmentError] = useState<string | null>(null);
	const [visionRejection, setVisionRejection] = useState<string | null>(null);
	const [slashActiveIdx, setSlashActiveIdx] = useState(0);
	const [slashDismissedText, setSlashDismissedText] = useState<string | null>(null);
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const pendingAttachmentsRef = useRef<PendingAttachmentItem[]>([]);
	const mountedRef = useRef(true);
	const lastAutoFocusKeyRef = useRef<string>("");

	const isRunning = thread.status === "running" || thread.status === "waiting_approval";

	const slashCommands = useMemo(
		() => [
			{
				id: "redblue" as const,
				slash: "/redblue",
				title: redBlueEnabled ? "关闭红蓝审查" : "开启红蓝审查",
				desc: redBlueEnabled ? "收起右侧红方审查并停止自动对抗" : "左右分屏实时查看红方证据审查",
				disabled: isUnbound,
			},
			{
				id: "diff" as const,
				slash: "/diff",
				title: "查看代码变更",
				desc: "打开工作台 Diff 面板查看当前改动",
				disabled: isUnbound,
			},
			{
				id: "compact" as const,
				slash: "/compact",
				title: "压缩较早上下文",
				desc: "整理较早对话为紧凑摘要，释放上下文窗口",
				disabled: !hasMessages || isRunning,
			},
			{
				id: "style" as const,
				slash: "/style",
				title:
					interactionStyle === "claude"
						? "切换为「标准伙伴」风格"
						: interactionStyle === "warm"
							? "切换为「极简干练」风格"
							: "切换为「Claude 温润」风格",
				desc: "在 Claude 温润 / 标准伙伴 / 极简干练之间切换系统引导语调",
				disabled: false,
			},
			{
				id: "new" as const,
				slash: "/new",
				title: "新建一段对话",
				desc: "在当前作用域开启全新的讨论线程",
				disabled: false,
			},
		],
		[redBlueEnabled, isUnbound, hasMessages, isRunning, interactionStyle],
	);

	const slashQuery = useMemo(() => {
		if (!onSlashAction) return null;
		if (text.includes("\n") || !text.startsWith("/")) return null;
		const rest = text.slice(1);
		if (/\s/.test(rest)) return null;
		return rest.toLowerCase();
	}, [text, onSlashAction]);

	const filteredSlashCommands = useMemo(() => {
		if (slashQuery === null) return [];
		if (!slashQuery) return slashCommands;
		return slashCommands.filter(
			(item) =>
				item.slash.slice(1).includes(slashQuery) ||
				item.title.toLowerCase().includes(slashQuery) ||
				item.desc.toLowerCase().includes(slashQuery),
		);
	}, [slashQuery, slashCommands]);

	const slashMenuOpen =
		slashQuery !== null && slashDismissedText !== text && filteredSlashCommands.length > 0;

	useEffect(() => {
		if (slashDismissedText !== null && slashDismissedText !== text) {
			setSlashDismissedText(null);
		}
		setSlashActiveIdx(0);
	}, [text, slashDismissedText]);

	const runSlashItem = (cmd: (typeof slashCommands)[number]) => {
		if (cmd.disabled || !onSlashAction) return;
		onDraftChange("");
		setSlashDismissedText(null);
		onSlashAction(cmd.id);
	};

	useEffect(() => {
		pendingAttachmentsRef.current = pendingAttachments;
	}, [pendingAttachments]);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			for (const item of pendingAttachmentsRef.current) {
				URL.revokeObjectURL(item.previewUrl);
			}
		};
	}, []);

	useEffect(() => {
		setAttachmentError(null);
		setVisionRejection(null);
		setIsDragOver(false);
		setPendingAttachments((prev) => {
			for (const item of prev) {
				URL.revokeObjectURL(item.previewUrl);
			}
			return [];
		});
	}, [thread.threadId]);

	// Focus input on fresh empty thread mount/switch without stealing focus mid-conversation or in Settings.
	useEffect(() => {
		if (settingsOpen || hasMessages) return;
		if (lastAutoFocusKeyRef.current === thread.threadId) return;
		lastAutoFocusKeyRef.current = thread.threadId;
		const active = document.activeElement;
		const tag = active?.tagName;
		if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
		textareaRef.current?.focus();
	}, [thread.threadId, hasMessages, settingsOpen]);

	useEffect(() => {
		if (!focusComposerNonce || settingsOpen) return;
		textareaRef.current?.focus();
	}, [focusComposerNonce, settingsOpen]);

	useEffect(() => {
		const el = textareaRef.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.min(180, Math.max(48, el.scrollHeight))}px`;
	}, [text]);

	const allModels = useMemo(
		() => buildAvailableModelCatalog(presets, authStatus, vaultSummary),
		[presets, authStatus, vaultSummary],
	);

	const currentCatalogEntry = useMemo(
		() => allModels.find((m) => m.providerId === thread.mainProviderId && m.modelId === thread.mainModelId),
		[allModels, thread.mainProviderId, thread.mainModelId],
	);
	const providerAuth = useMemo(
		() => authStatus.find((s) => s.providerId === thread.mainProviderId),
		[authStatus, thread.mainProviderId],
	);
	const providerVault = useMemo(
		() => vaultSummary.find((v) => v.providerId === thread.mainProviderId),
		[vaultSummary, thread.mainProviderId],
	);

	const mainSynced = currentCatalogEntry
		? currentCatalogEntry.synced
		: Boolean(providerAuth?.hasRuntimeKey || providerAuth?.hasEnvKey);
	const mainConfigured = currentCatalogEntry
		? currentCatalogEntry.configured
		: Boolean(mainSynced || providerVault?.hasSavedKey);
	const hasUnsyncedKey = useMemo(() => {
		if (currentCatalogEntry?.hasSavedKeyNotSynced) return true;
		if (!currentCatalogEntry && providerVault?.hasSavedKey && !mainSynced) return true;
		return allModels.some((m) => m.hasSavedKeyNotSynced) && !mainSynced;
	}, [allModels, currentCatalogEntry, providerVault, mainSynced]);

	const currentModelSupportsImages = currentCatalogEntry
		? Boolean(currentCatalogEntry.supportsImages)
		: Boolean(modelCapabilities?.supportsImages);
	const effectiveVisionBridgeLabel = modelCapabilities?.visionBridgeModel ?? visionBridgeLabel ?? null;
	const visionBridgeActive =
		!currentModelSupportsImages && Boolean(modelCapabilities?.visionBridgeAvailable || effectiveVisionBridgeLabel);
	const canUploadImages = currentModelSupportsImages || visionBridgeActive;
	const currentModelSupportsReasoning = currentCatalogEntry ? Boolean(currentCatalogEntry.reasoning) : false;
	const selectableThinkingLevels = useMemo(
		() =>
			resolveSelectableThinkingLevels({
				backendLevels: availableThinkingLevels,
				supportsReasoning: currentModelSupportsReasoning,
			}),
		[availableThinkingLevels, currentModelSupportsReasoning],
	);
	const thinkingLockedOff = selectableThinkingLevels.length <= 1 && selectableThinkingLevels[0] === "off";
	const rawThinkingCandidate = effectiveThinkingLevel ?? thread.thinkingLevel ?? "off";
	const displayedThinkingLevel = (selectableThinkingLevels as readonly string[]).includes(rawThinkingCandidate)
		? rawThinkingCandidate
		: (selectableThinkingLevels as readonly string[]).includes("medium")
			? "medium"
			: selectableThinkingLevels[0];

	const activeStyle: DesktopInteractionStyle =
		interactionStyle === "concise" || interactionStyle === "warm" || interactionStyle === "claude"
			? interactionStyle
			: "claude";
	const styleIndex = activeStyle === "claude" ? 0 : activeStyle === "warm" ? 1 : 2;

	const recommendedVisionModel = useMemo(() => {
		const synced = allModels.find((m) => m.supportsImages && m.synced);
		if (synced) return synced;
		const configured = allModels.find((m) => m.supportsImages && m.configured);
		if (configured) return configured;
		return allModels.find((m) => m.supportsImages);
	}, [allModels]);

	useEffect(() => {
		if (currentModelSupportsImages) {
			setVisionRejection(null);
		}
	}, [currentModelSupportsImages]);

	const uploadBrowserFiles = async (rawFiles: File[]) => {
		if (rawFiles.length === 0) return;
		const remainingSlots = Math.max(0, MAX_COMPOSER_IMAGES - pendingAttachmentsRef.current.length);
		if (remainingSlots === 0) {
			setAttachmentError(`每条消息最多附带 ${MAX_COMPOSER_IMAGES} 张图片，请先移除部分图片。`);
			return;
		}
		setAttachmentError(null);
		setVisionRejection(null);
		const targetThreadId = thread.threadId;
		const toProcess = rawFiles.slice(0, remainingSlots);
		const errors: string[] = [];
		if (rawFiles.length > remainingSlots) {
			errors.push(`最多可再添加 ${remainingSlots} 张图片，多余文件已忽略。`);
		}

		setUploadingImages(true);
		const uploadedItems: PendingAttachmentItem[] = [];
		try {
			for (const file of toProcess) {
				const displayName = file.name || "clipboard-image";
				if (file.size > MAX_COMPOSER_IMAGE_BYTES) {
					errors.push(`${displayName}：超过 5 MB 大小限制。`);
					continue;
				}
				try {
					const bytes = new Uint8Array(await file.arrayBuffer());
					const res = await desktopApi.uploadThreadAttachment(targetThreadId, {
						bytes,
						mimeType: file.type || undefined,
						originalName: file.name || undefined,
					});
					const blobUrl = URL.createObjectURL(new Blob([bytes], { type: res.attachment.mimeType }));
					uploadedItems.push({ record: res.attachment, previewUrl: blobUrl });
				} catch (err) {
					errors.push(`${displayName}：${err instanceof Error ? err.message : String(err)}`);
				}
			}
			if (!mountedRef.current) {
				for (const item of uploadedItems) URL.revokeObjectURL(item.previewUrl);
				return;
			}
			if (uploadedItems.length > 0) {
				setPendingAttachments((prev) => [...prev, ...uploadedItems]);
			}
			if (errors.length > 0) {
				setAttachmentError(errors.join("；"));
			}
		} finally {
			if (mountedRef.current) {
				setUploadingImages(false);
			}
		}
	};

	const handlePickImages = async () => {
		const remainingSlots = Math.max(0, MAX_COMPOSER_IMAGES - pendingAttachmentsRef.current.length);
		if (remainingSlots === 0) {
			setAttachmentError(`每条消息最多附带 ${MAX_COMPOSER_IMAGES} 张图片，请先移除部分图片。`);
			return;
		}
		setAttachmentError(null);
		setVisionRejection(null);
		setUploadingImages(true);
		const targetThreadId = thread.threadId;
		try {
			const res = await desktopApi.pickAndUploadThreadImages(targetThreadId, remainingSlots);
			if (res.canceled) return;
			const created: PendingAttachmentItem[] = [];
			const errs = [...(res.errors ?? [])];
			for (const att of res.attachments) {
				try {
					const fetched = await desktopApi.getThreadAttachment(targetThreadId, att.attachmentId);
					const copy = new Uint8Array(fetched.bytes.byteLength);
					copy.set(fetched.bytes);
					const url = URL.createObjectURL(new Blob([copy], { type: fetched.mimeType || att.mimeType }));
					created.push({ record: att, previewUrl: url });
				} catch (err) {
					errs.push(err instanceof Error ? err.message : String(err));
				}
			}
			if (!mountedRef.current) {
				for (const item of created) URL.revokeObjectURL(item.previewUrl);
				return;
			}
			if (created.length > 0) {
				setPendingAttachments((prev) => [...prev, ...created]);
			}
			if (errs.length > 0) {
				setAttachmentError(errs.join("；"));
			}
		} catch (err) {
			if (mountedRef.current) {
				setAttachmentError(err instanceof Error ? err.message : String(err));
			}
		} finally {
			if (mountedRef.current) {
				setUploadingImages(false);
			}
		}
	};

	const handleRemoveAttachment = (attachmentId: string) => {
		setVisionRejection(null);
		setAttachmentError(null);
		setPendingAttachments((prev) => {
			const removed = prev.find((item) => item.record.attachmentId === attachmentId);
			if (removed) {
				URL.revokeObjectURL(removed.previewUrl);
			}
			return prev.filter((item) => item.record.attachmentId !== attachmentId);
		});
		void desktopApi.deleteThreadAttachment(thread.threadId, attachmentId).catch(() => {});
	};

	const handleClearAllAttachments = () => {
		const snapshot = pendingAttachmentsRef.current;
		setPendingAttachments([]);
		setVisionRejection(null);
		setAttachmentError(null);
		for (const item of snapshot) {
			URL.revokeObjectURL(item.previewUrl);
			void desktopApi.deleteThreadAttachment(thread.threadId, item.record.attachmentId).catch(() => {});
		}
	};

	const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
		const items = Array.from(e.clipboardData?.items ?? []);
		const pastedImages: File[] = [];
		for (const item of items) {
			if (item.kind === "file") {
				const f = item.getAsFile();
				if (f && (f.type.startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(f.name))) {
					pastedImages.push(f);
				}
			}
		}
		if (pastedImages.length === 0 && e.clipboardData?.files?.length) {
			for (const f of Array.from(e.clipboardData.files)) {
				if (f.type.startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(f.name)) {
					pastedImages.push(f);
				}
			}
		}
		if (pastedImages.length > 0) {
			if (!e.clipboardData?.getData("text")) {
				e.preventDefault();
			}
			void uploadBrowserFiles(pastedImages);
		}
	};

	const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
		if (Array.from(e.dataTransfer?.types ?? []).includes("Files")) {
			e.preventDefault();
			e.dataTransfer.dropEffect = "copy";
			setIsDragOver(true);
		}
	};

	const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
		if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
			setIsDragOver(false);
		}
	};

	const handleDrop = (e: DragEvent<HTMLDivElement>) => {
		e.preventDefault();
		setIsDragOver(false);
		const files = Array.from(e.dataTransfer?.files ?? []);
		if (files.length > 0) {
			void uploadBrowserFiles(files);
		}
	};

	const canSend =
		(Boolean(text.trim()) || pendingAttachments.length > 0) && !sending && !uploadingImages;

	const triggerSend = async (mode: "send" | "queue" | "steer") => {
		const trimmed = text.trim();
		const currentAttachments = pendingAttachmentsRef.current;
		if ((!trimmed && currentAttachments.length === 0) || sending || uploadingImages) return;

		setAttachmentError(null);
		if (!mainConfigured) {
			onOpenSettings();
			return;
		}
		if (hasUnsyncedKey && !mainSynced) {
			if (onResyncKeys) {
				await onResyncKeys();
			} else {
				onOpenSettings();
			}
			return;
		}
		if (currentAttachments.length > 0 && !canUploadImages) {
			setVisionRejection(
				`当前主模型「${thread.mainProviderId}/${thread.mainModelId}」不支持图片视觉输入，且未开启 DeepSeek 视觉桥接；请配置视觉桥接模型或切换多模态模型。`,
			);
			return;
		}

		setVisionRejection(null);
		setSending(true);
		const attachmentIds = currentAttachments.map((item) => item.record.attachmentId);
		try {
			onDraftChange("");
			setPendingAttachments([]);
			await onSend(trimmed, mode, attachmentIds.length > 0 ? attachmentIds : undefined);
			for (const item of currentAttachments) {
				URL.revokeObjectURL(item.previewUrl);
			}
		} catch (err) {
			onDraftChange(trimmed);
			setPendingAttachments(currentAttachments);
			const payload = err instanceof KernelApiError ? (err.payload as { code?: string } | undefined) : undefined;
			if (payload?.code === "vision_unsupported") {
				setVisionRejection(err instanceof Error ? err.message : String(err));
			}
			throw err;
		} finally {
			setSending(false);
		}
	};

	const showVisionWarning = Boolean(visionRejection) || (pendingAttachments.length > 0 && !canUploadImages);

	return (
		<div className="composer-wrap">
			{hasUnsyncedKey && (
				<div className="composer-warn-banner" role="alert">
					<span>本机密钥库已保存密钥，但运行时同步未完成；草稿已为你保留，可重试同步。</span>
					{onResyncKeys && (
						<button
							type="button"
							className="btn-secondary btn-xs"
							disabled={resyncingKeys}
							onClick={() => void onResyncKeys()}
						>
							{resyncingKeys ? "同步中…" : "重新同步密钥"}
						</button>
					)}
				</div>
			)}

			{!mainConfigured && !hasUnsyncedKey && (
				<div className="composer-warn-banner">
					<span>
						当前主模型（{thread.mainProviderId}）尚未配置 API 密钥；输入草稿会自动保留，配置完成后可直接发送。
					</span>
					<button type="button" className="btn-link" onClick={onOpenSettings}>
						前往配置密钥 →
					</button>
				</div>
			)}

			{switchedModelNotice && (
				<div className="composer-info-banner">
					已切换主模型：接下来新回合会重新预热新模型的 KV 前缀缓存（只改子代理模型则不会影响主缓存）。
				</div>
			)}

			{showVisionWarning && (
				<div className="composer-warn-banner composer-vision-banner" role="alert">
					<span>
						{visionRejection ??
							`当前主模型（${thread.mainProviderId}/${thread.mainModelId}）仅支持文本输入；在「设置 -> 模型 -> DeepSeek 视觉桥接」接入智谱 GLM-4V / Qwen-VL / Gemini / GPT 后即可让 DeepSeek 直接看图。`}
					</span>
					<div className="composer-vision-actions">
						<button type="button" className="btn-secondary btn-xs" onClick={onOpenSettings}>
							配置视觉桥接
						</button>
						{recommendedVisionModel && !isRunning && (
							<button
								type="button"
								className="btn-secondary btn-xs"
								onClick={() => {
									setVisionRejection(null);
									void onSwitchMainModel(recommendedVisionModel.providerId, recommendedVisionModel.modelId);
								}}
							>
								切换到 {recommendedVisionModel.modelId}
							</button>
						)}
						{pendingAttachments.length > 0 && (
							<button type="button" className="btn-danger-ghost btn-xs" onClick={handleClearAllAttachments}>
								移除图片
							</button>
						)}
					</div>
				</div>
			)}

			{attachmentError && (
				<div className="composer-warn-banner" role="status">
					<span>{attachmentError}</span>
					<button type="button" className="btn-link" onClick={() => setAttachmentError(null)}>
						关闭
					</button>
				</div>
			)}

			{replyToFinding && (
				<div className="reply-finding-chip" data-testid="reply-finding-chip" role="status">
					<span className="reply-finding-badge">回应红方 {replyToFinding.severity}</span>
					<span className="reply-finding-text" title={replyToFinding.summary}>
						<code>
							{replyToFinding.filePath}
							{replyToFinding.lineStart ? `:${replyToFinding.lineStart}` : ""}
						</code>{" "}
						— {replyToFinding.summary}
					</span>
					{onClearReplyToFinding && (
						<button
							type="button"
							className="reply-finding-clear"
							onClick={onClearReplyToFinding}
							title="取消针对此问题的回应"
							aria-label="取消关联问题"
						>
							<XIcon size={12} />
						</button>
					)}
				</div>
			)}

			<div
				className={`composer-box spotlight-surface ${isDragOver ? "is-drag-over" : ""}`}
				onMouseMove={handleSpotlightMove}
				onDragOver={handleDragOver}
				onDragLeave={handleDragLeave}
				onDrop={handleDrop}
			>
				{isDragOver && (
					<div className="composer-drop-veil" aria-hidden="true">
						<span>松开即可附加图片到当前对话（支持最多 4 张）</span>
					</div>
				)}
				{slashMenuOpen && (
					<div className="slash-menu" data-testid="slash-command-menu" role="listbox" aria-label="快捷指令">
						<div className="slash-menu-head">快捷指令 · 输入 / 随时呼出</div>
						{filteredSlashCommands.map((cmd, idx) => {
							const active = idx === slashActiveIdx;
							return (
								<button
									key={cmd.id}
									type="button"
									role="option"
									aria-selected={active}
									className={`slash-menu-item ${active ? "is-active" : ""}`}
									data-testid={`slash-cmd-${cmd.id}`}
									disabled={cmd.disabled}
									onMouseEnter={() => setSlashActiveIdx(idx)}
									onMouseDown={(e) => e.preventDefault()}
									onClick={() => runSlashItem(cmd)}
								>
									<span className="slash-menu-cmd">{cmd.slash}</span>
									<span className="slash-menu-copy">
										<strong>{cmd.title}</strong>
										<span>{cmd.desc}</span>
									</span>
								</button>
							);
						})}
					</div>
				)}
				{pendingAttachments.length > 0 && (
					<div className="composer-attachments-strip" aria-label="待发送图片附件">
						{pendingAttachments.map((item) => (
							<div key={item.record.attachmentId} className="composer-att-card">
								<img
									src={item.previewUrl}
									alt={item.record.originalName || "待发送图片"}
									className="composer-att-thumb"
								/>
								<div className="composer-att-meta">
									<span className="composer-att-name" title={item.record.originalName || item.record.attachmentId}>
										{item.record.originalName || item.record.attachmentId}
									</span>
									<span className="composer-att-dims">
										{item.record.width}×{item.record.height} · {formatImageSizeLabel(item.record.byteLength)}
									</span>
								</div>
								<button
									type="button"
									className="composer-att-remove"
									title="移除此图片"
									aria-label={`移除 ${item.record.originalName || "图片"}`}
									onClick={() => handleRemoveAttachment(item.record.attachmentId)}
								>
									<XIcon size={11} />
								</button>
							</div>
						))}
					</div>
				)}

				<textarea
					ref={textareaRef}
					className="composer-textarea"
					placeholder={
						isRunning
							? sendKeyMode === "ctrl-enter"
								? "还在推进中… Ctrl+Enter 可插话，或点右侧「排队」"
								: "还在推进中… Enter 可插话，或点右侧「排队」"
							: isUnbound
								? sendKeyMode === "ctrl-enter"
									? "想聊点什么、贴张截图，或先选择项目文件夹开始改代码？（Ctrl+Enter 发送）"
									: "想聊点什么、贴张截图，或先选择项目文件夹开始改代码？（Enter 发送）"
								: sendKeyMode === "ctrl-enter"
									? "想聊点什么，或者输入 / 打开快捷指令（Ctrl+Enter 发送，Enter 换行）"
									: "想聊点什么，或者输入 / 打开快捷指令（Enter 发送，Shift+Enter 换行）"
					}
					value={text}
					onChange={(e) => onDraftChange(e.target.value)}
					onPaste={handlePaste}
					onKeyDown={(e) => {
						if (e.nativeEvent.isComposing || e.keyCode === 229) return;
						if (slashMenuOpen) {
							if (e.key === "ArrowDown") {
								e.preventDefault();
								setSlashActiveIdx((prev) => (prev + 1) % filteredSlashCommands.length);
								return;
							}
							if (e.key === "ArrowUp") {
								e.preventDefault();
								setSlashActiveIdx(
									(prev) => (prev - 1 + filteredSlashCommands.length) % filteredSlashCommands.length,
								);
								return;
							}
							if (e.key === "Escape") {
								e.preventDefault();
								setSlashDismissedText(text);
								return;
							}
							if ((e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) || e.key === "Tab") {
								const target = filteredSlashCommands[slashActiveIdx] ?? filteredSlashCommands[0];
								if (target && !target.disabled) {
									e.preventDefault();
									runSlashItem(target);
									return;
								}
							}
						}
						const shouldSend =
							sendKeyMode === "ctrl-enter"
								? e.key === "Enter" && (e.ctrlKey || e.metaKey)
								: e.key === "Enter" && !e.shiftKey;
						if (shouldSend) {
							e.preventDefault();
							if (canSend) {
								void triggerSend(isRunning ? "steer" : "send");
							}
						}
					}}
				/>

				<div className="composer-toolbar">
					<div className="composer-controls">
						<button
							type="button"
							className="btn-attach-image"
							disabled={sending || uploadingImages || pendingAttachments.length >= MAX_COMPOSER_IMAGES}
							onClick={() => void handlePickImages()}
							title={
								visionBridgeActive && effectiveVisionBridgeLabel
									? `已启用 DeepSeek 视觉桥接（${effectiveVisionBridgeLabel}）：附加图片将自动由视觉模型解析后交给 DeepSeek`
									: "附加 PNG / JPEG / WebP 图片（支持 Ctrl+V 粘贴或拖入，最多 4 张，单张 ≤ 5 MB）"
							}
						>
							<ImageIcon size={13} />
							<span>
								{uploadingImages
									? "上传中…"
									: pendingAttachments.length > 0
										? `图片 ${pendingAttachments.length}/${MAX_COMPOSER_IMAGES}`
										: "图片"}
							</span>
							{visionBridgeActive && (
								<span
									className="composer-vision-tag"
									data-testid="composer-vision-bridge-badge"
									title={`视觉桥接：${effectiveVisionBridgeLabel}`}
								>
									桥接
								</span>
							)}
						</button>

						{onChangeThinkingLevel && (
							<label
								className={`composer-thinking-pill ${thinkingLockedOff ? "is-locked" : ""}`}
								title={
									thinkingLockedOff
										? `${thread.mainModelId} 为非推理模型，思考深度固定关闭；切换推理模型或在自定义模型开启「支持推理」即可自由调节`
										: `思考深度：${THINKING_DEPTH_SHORT_LABELS[displayedThinkingLevel as keyof typeof THINKING_DEPTH_SHORT_LABELS] ?? displayedThinkingLevel}`
								}
							>
								<span className="composer-thinking-dot" aria-hidden="true" />
								<select
									className="composer-thinking-select"
									data-testid="composer-thinking-select"
									aria-label="思考深度"
									disabled={thinkingLockedOff || isRunning}
									value={displayedThinkingLevel}
									onChange={(e) => void onChangeThinkingLevel(e.target.value as ThinkingLevel)}
								>
									{selectableThinkingLevels.map((lvl) => (
										<option key={lvl} value={lvl}>
											{`思考 · ${THINKING_DEPTH_SHORT_LABELS[lvl] ?? lvl}`}
										</option>
									))}
								</select>
							</label>
						)}

						{isUnbound && onBindWorkspace && (
							<button
								type="button"
								className="btn-attach-image"
								onClick={onBindWorkspace}
								title="挂载本地项目文件夹后即可在本对话中读写代码"
							>
								<FolderIcon size={13} />
								<span>选择项目文件夹</span>
							</button>
						)}

						{onChangeInteractionStyle && (
							<div
								className="style-pill-track"
								data-testid="claude-style-control"
								role="radiogroup"
								aria-label="对话风格"
								style={{ "--style-idx": styleIndex } as CSSProperties}
								title="一键切换注入模型的对话风格：Claude 温润（极致温柔共情 / 去 AI 味）、标准伙伴、极简干练"
							>
								<span className="style-pill-thumb" aria-hidden="true" />
								<button
									type="button"
									role="radio"
									aria-checked={activeStyle === "claude"}
									className={`style-pill-btn ${activeStyle === "claude" ? "is-active" : ""}`}
									data-testid="composer-style-claude"
									disabled={isRunning}
									onClick={() => onChangeInteractionStyle("claude")}
								>
									<SparklesIcon size={11} />
									<span>Claude 温润</span>
								</button>
								<button
									type="button"
									role="radio"
									aria-checked={activeStyle === "warm"}
									className={`style-pill-btn ${activeStyle === "warm" ? "is-active" : ""}`}
									data-testid="composer-style-warm"
									disabled={isRunning}
									onClick={() => onChangeInteractionStyle("warm")}
								>
									<span>伙伴</span>
								</button>
								<button
									type="button"
									role="radio"
									aria-checked={activeStyle === "concise"}
									className={`style-pill-btn ${activeStyle === "concise" ? "is-active" : ""}`}
									data-testid="composer-style-concise"
									disabled={isRunning}
									onClick={() => onChangeInteractionStyle("concise")}
								>
									<span>干练</span>
								</button>
							</div>
						)}
					</div>

					<div className="composer-actions">
						{isRunning ? (
							<>
								<button
									type="button"
									className="btn-secondary btn-sm"
									disabled={!canSend}
									onClick={() => void triggerSend("queue")}
								>
									排队
								</button>
								<button
									type="button"
									className="btn-secondary btn-sm"
									disabled={!canSend}
									onClick={() => void triggerSend("steer")}
								>
									插话调整
								</button>
								<button type="button" className="btn-danger btn-sm" onClick={() => void onAbort()}>
									<StopIcon size={12} />
									<span>停止</span>
								</button>
							</>
						) : (
							<PaperPlaneSendButton
								disabled={!canSend}
								onSend={() => void triggerSend("send")}
								title={mainConfigured ? "发送消息" : "配置密钥并发送"}
								ariaLabel="发送消息"
							>
								<SendIcon size={15} />
							</PaperPlaneSendButton>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
