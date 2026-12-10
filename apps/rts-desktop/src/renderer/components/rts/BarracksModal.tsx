import { useEffect, useState } from "react";
import { desktopApi } from "../../api.ts";
import type { ProviderPreset, SquadMemberProfile } from "../../types.ts";

interface BarracksModalProps {
	open: boolean;
	presets: ProviderPreset[];
	defaultProviderId: string;
	defaultModelId: string;
	onClose: () => void;
}

const ALL_ROLES: Array<{ id: SquadMemberProfile["role"]; label: string }> = [
	{ id: "scout", label: "侦察 Scout" },
	{ id: "builder", label: "建造工兵 Builder" },
	{ id: "repair", label: "前线抢修 Repair" },
	{ id: "tester", label: "红军验审 Tester" },
	{ id: "security", label: "安全审查 Security" },
	{ id: "architect", label: "架构 Architect" },
	{ id: "custom", label: "自定义 Custom" },
];

export function BarracksModal({
	open,
	presets,
	defaultProviderId,
	defaultModelId,
	onClose,
}: BarracksModalProps) {
	const [members, setMembers] = useState<SquadMemberProfile[]>([]);
	const [selectedId, setSelectedId] = useState<string>("");
	const [draft, setDraft] = useState<SquadMemberProfile | null>(null);
	const [toolsInput, setToolsInput] = useState("");
	const [statusMsg, setStatusMsg] = useState<string | null>(null);
	const [errMsg, setErrMsg] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const loadRoster = async (focusId?: string) => {
		const res = await desktopApi.getRosterRegistry();
		setMembers(res.members);
		const target =
			res.members.find((m) => m.id === (focusId ?? selectedId)) ?? res.members[0] ?? null;
		if (target) {
			setSelectedId(target.id);
			setDraft(structuredClone(target));
			setToolsInput(target.allowedTools.join(", "));
		} else {
			setSelectedId("");
			setDraft(null);
			setToolsInput("");
		}
	};

	useEffect(() => {
		if (!open) return;
		setErrMsg(null);
		setStatusMsg(null);
		void loadRoster().catch((err) => setErrMsg(err instanceof Error ? err.message : String(err)));
	}, [open]);

	if (!open) return null;

	const selectMember = (m: SquadMemberProfile) => {
		setSelectedId(m.id);
		setDraft(structuredClone(m));
		setToolsInput(m.allowedTools.join(", "));
		setErrMsg(null);
		setStatusMsg(null);
	};

	const handleAddMember = () => {
		const freshId = `custom-unit-${Math.random().toString(36).slice(2, 6)}`;
		const next: SquadMemberProfile = {
			id: freshId,
			name: "新增专精单位",
			adapterType: "pi-model",
			faction: "blue",
			role: "builder",
			providerId: defaultProviderId,
			modelId: defaultModelId,
			inheritDefaultModel: true,
			systemPrompt: "Deliver clean, modular code strictly inside your assigned writeRoots.",
			allowedTools: ["read", "write", "edit", "grep", "find", "ls"],
			budgetSharePct: 50,
		};
		setSelectedId(freshId);
		setDraft(next);
		setToolsInput(next.allowedTools.join(", "));
		setErrMsg(null);
		setStatusMsg("请填写配置后点击「保存兵种」");
	};

	const handleSaveMember = async () => {
		if (!draft) return;
		setBusy(true);
		setErrMsg(null);
		setStatusMsg(null);
		try {
			const tools = toolsInput
				.split(/[,\s]+/)
				.map((t) => t.trim())
				.filter(Boolean);
			const payload: SquadMemberProfile = {
				...draft,
				allowedTools: tools.length > 0 ? tools : ["read"],
			};
			const res = await desktopApi.upsertRosterMember(payload);
			await loadRoster(res.member.id);
			setStatusMsg(`已保存「${res.member.name}」（持久化到 SQLite，不含敏感密钥）`);
		} catch (err) {
			setErrMsg(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const handleDeleteMember = async (id: string) => {
		setBusy(true);
		setErrMsg(null);
		setStatusMsg(null);
		try {
			await desktopApi.removeRosterMember(id);
			await loadRoster();
			setStatusMsg(`已移除兵种 ${id}`);
		} catch (err) {
			setErrMsg(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const handleReset = async () => {
		setBusy(true);
		setErrMsg(null);
		setStatusMsg(null);
		try {
			await desktopApi.resetRosterDefaults(defaultProviderId, defaultModelId);
			await loadRoster();
			setStatusMsg("已恢复默认蓝红 4 兵种编队");
		} catch (err) {
			setErrMsg(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const currentPreset = presets.find((p) => p.id === (draft?.providerId || defaultProviderId));

	return (
		<div className="rts-modal-backdrop" role="dialog" aria-modal="true" aria-label="兵营与红蓝兵种编队">
			<div className="rts-modal-card rts-barracks-modal">
				<header className="rts-modal-head">
					<div>
						<h3>兵营与红蓝兵种编队（Barracks）</h3>
						<p className="muted-sm">
							所有修改永久保存；默认勾选「跟随当前战役默认模型」时自动随主帅模型切换，取消勾选可为特定工兵固定专属模型。
						</p>
					</div>
					<div className="rts-modal-head-actions">
						<button type="button" className="btn-secondary btn-sm" onClick={handleAddMember} disabled={busy}>
							+ 新增兵种
						</button>
						<button type="button" className="btn-secondary btn-sm" onClick={() => void handleReset()} disabled={busy}>
							恢复默认
						</button>
						<button type="button" className="btn-mono-primary btn-sm" onClick={onClose}>
							关闭
						</button>
					</div>
				</header>

				{(errMsg || statusMsg) && (
					<div className={errMsg ? "composer-warn-banner" : "composer-info-banner"}>{errMsg || statusMsg}</div>
				)}

				<div className="rts-barracks-body">
					<aside className="rts-barracks-list">
						{members.map((m) => (
							<button
								key={m.id}
								type="button"
								className={`rts-roster-item ${selectedId === m.id ? "is-selected" : ""}`}
								onClick={() => selectMember(m)}
							>
								<div className="rts-roster-top">
									<span className={`rts-faction-pill is-${m.faction}`}>
										{m.faction === "blue" ? "蓝军" : "红军"}
									</span>
									<span className="rts-roster-name">{m.name}</span>
								</div>
								<div className="rts-roster-sub">
									<span>{m.role}</span>
									<span>·</span>
									<span>{m.inheritDefaultModel ? "跟随默认模型" : `${m.providerId}/${m.modelId}`}</span>
								</div>
							</button>
						))}
					</aside>

					{draft ? (
						<div className="rts-barracks-editor">
							<div className="rts-form-grid">
								<label className="field-block">
									<span>单位 ID</span>
									<input
										type="text"
										value={draft.id}
										onChange={(e) => setDraft({ ...draft, id: e.target.value })}
									/>
								</label>
								<label className="field-block">
									<span>显示名称</span>
									<input
										type="text"
										value={draft.name}
										onChange={(e) => setDraft({ ...draft, name: e.target.value })}
									/>
								</label>
								<label className="field-block">
									<span>阵营</span>
									<select
										value={draft.faction}
										onChange={(e) =>
											setDraft({ ...draft, faction: e.target.value === "red" ? "red" : "blue" })
										}
									>
										<option value="blue">蓝军（侦察 / 建设 / 抢修）</option>
										<option value="red">红军（对抗验审）</option>
									</select>
								</label>
								<label className="field-block">
									<span>兵种职能</span>
									<select
										value={draft.role}
										onChange={(e) =>
											setDraft({ ...draft, role: e.target.value as SquadMemberProfile["role"] })
										}
									>
										{ALL_ROLES.map((r) => (
											<option key={r.id} value={r.id}>
												{r.label}
											</option>
										))}
									</select>
								</label>
							</div>

							<label className="rts-checkbox-row">
								<input
									type="checkbox"
									checked={Boolean(draft.inheritDefaultModel)}
									onChange={(e) => setDraft({ ...draft, inheritDefaultModel: e.target.checked })}
								/>
								<span>
									跟随当前战役默认模型（当前：{defaultProviderId} / {defaultModelId}）
								</span>
							</label>

							{!draft.inheritDefaultModel && (
								<div className="rts-form-grid">
									<label className="field-block">
										<span>专属服务商</span>
										<select
											value={draft.providerId}
											onChange={(e) => {
												const nextPid = e.target.value;
												const found = presets.find((p) => p.id === nextPid);
												setDraft({
													...draft,
													providerId: nextPid,
													modelId: found?.models[0]?.id ?? draft.modelId,
												});
											}}
										>
											{presets.map((p) => (
												<option key={p.id} value={p.id}>
													{p.name} ({p.id})
												</option>
											))}
										</select>
									</label>
									<label className="field-block">
										<span>专属模型 ID</span>
										<input
											type="text"
											list="barracks-model-options"
											value={draft.modelId}
											onChange={(e) => setDraft({ ...draft, modelId: e.target.value })}
										/>
										<datalist id="barracks-model-options">
											{(currentPreset?.models ?? []).map((m) => (
												<option key={m.id} value={m.id} />
											))}
										</datalist>
									</label>
								</div>
							)}

							<div className="rts-form-grid">
								<label className="field-block">
									<span>允许工具（逗号分隔）</span>
									<input
										type="text"
										value={toolsInput}
										onChange={(e) => setToolsInput(e.target.value)}
									/>
								</label>
								<label className="field-block">
									<span>单单位矿脉上限占比 (%)</span>
									<input
										type="number"
										min={5}
										max={100}
										value={draft.budgetSharePct}
										onChange={(e) =>
											setDraft({ ...draft, budgetSharePct: Math.max(5, Math.min(100, Number(e.target.value) || 50)) })
										}
									/>
								</label>
							</div>

							<label className="field-block">
								<span>单位战术指令（System Prompt，严禁写入明文 API Key）</span>
								<textarea
									rows={4}
									className="rts-prompt-textarea"
									value={draft.systemPrompt}
									onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })}
								/>
							</label>

							<div className="rts-editor-actions">
								<button
									type="button"
									className="btn-danger-ghost btn-sm"
									onClick={() => void handleDeleteMember(draft.id)}
									disabled={busy}
								>
									删除此兵种
								</button>
								<button
									type="button"
									className="btn-mono-primary btn-sm"
									onClick={() => void handleSaveMember()}
									disabled={busy}
								>
									保存兵种配置
								</button>
							</div>
						</div>
					) : (
						<div className="rts-empty-panel">兵营为空，请点击「新增兵种」或「恢复默认」。</div>
					)}
				</div>
			</div>
		</div>
	);
}
