import { useState } from "react";
import { checkCliCapability, deleteMember, exportPreset, importPreset, upsertMember } from "../api.ts";
import type { RegistryResponse, SquadMemberProfile, WorkerAdapterType, WorkerFaction, WorkerRole } from "../types.ts";

interface BarracksPageProps {
	registry?: RegistryResponse;
	onRefreshRegistry: () => Promise<void>;
	onNotify: (msg: string) => void;
}

export function BarracksPage(props: BarracksPageProps) {
	const members = props.registry?.members ?? [];
	const [id, setId] = useState("blue-custom-1");
	const [name, setName] = useState("特种矢量专家");
	const [faction, setFaction] = useState<WorkerFaction>("blue");
	const [role, setRole] = useState<WorkerRole>("builder");
	const [adapterType, setAdapterType] = useState<WorkerAdapterType>("pi-model");
	const [providerId, setProviderId] = useState("deepseek");
	const [modelId, setModelId] = useState("deepseek-chat");
	const [budgetSharePct, setBudgetSharePct] = useState(50);
	const [cliCommand, setCliCommand] = useState("codex exec -");
	const [mcpJsonText, setMcpJsonText] = useState(
		'{\n  "docs": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-everything"] }\n}',
	);
	const [systemPrompt, setSystemPrompt] = useState("高质量完成分配的工程扇区任务，写完后自行验证。");
	const [cliProbeResult, setCliProbeResult] = useState<string>("");
	const [presetText, setPresetText] = useState("");
	const [presetFormat, setPresetFormat] = useState<"json" | "yaml">("json");

	const handleSaveMember = async (): Promise<void> => {
		try {
			const payload: Partial<SquadMemberProfile> = {
				id: id.trim(),
				name: name.trim(),
				faction,
				role,
				adapterType,
				providerId: providerId.trim(),
				modelId: modelId.trim(),
				systemPrompt: systemPrompt.trim(),
				allowedTools:
					faction === "red" || role === "scout"
						? ["read", "grep", "find", "ls"]
						: ["read", "write", "edit", "grep", "find", "ls", "powershell", "bash"],
				budgetSharePct,
				...(adapterType === "external-cli" ? { cliCommand: cliCommand.trim() } : {}),
				...(adapterType === "mcp-specialist" && mcpJsonText.trim()
					? { mcpServers: JSON.parse(mcpJsonText) as Record<string, unknown> }
					: {}),
			};
			await upsertMember(payload);
			await props.onRefreshRegistry();
			props.onNotify(`已保存编队单位：${payload.name}`);
		} catch (err) {
			props.onNotify(`保存失败：${err instanceof Error ? err.message : String(err)}`);
		}
	};

	const handleProbeCli = async (): Promise<void> => {
		try {
			const res = await checkCliCapability(cliCommand);
			setCliProbeResult(res.ok ? `可用：${res.executable}` : `不可用：${res.reason ?? "未找到可执行文件"}`);
		} catch (err) {
			setCliProbeResult(`检测失败：${err instanceof Error ? err.message : String(err)}`);
		}
	};

	const handleDelete = async (memberId: string): Promise<void> => {
		try {
			await deleteMember(memberId);
			await props.onRefreshRegistry();
			props.onNotify(`已移除单位：${memberId}`);
		} catch (err) {
			props.onNotify(`移除失败：${err instanceof Error ? err.message : String(err)}`);
		}
	};

	const handleExport = async (fmt: "json" | "yaml"): Promise<void> => {
		try {
			const res = await exportPreset(fmt);
			setPresetFormat(fmt);
			setPresetText(res.content);
			props.onNotify(`已导出 ${fmt.toUpperCase()} 编队配置（已自动剔除密钥）`);
		} catch (err) {
			props.onNotify(`导出失败：${err instanceof Error ? err.message : String(err)}`);
		}
	};

	const handleImport = async (): Promise<void> => {
		try {
			await importPreset(presetFormat, presetText);
			await props.onRefreshRegistry();
			props.onNotify("已导入编队配置");
		} catch (err) {
			props.onNotify(`导入失败：${err instanceof Error ? err.message : String(err)}`);
		}
	};

	return (
		<div className="page-scroll">
			<div>
				<h1 className="page-title">兵营与工具编制</h1>
				<p className="page-desc">
					自由配置蓝队（构建/修复）与红队（测试/对抗）成员，支持原生 API 模型、MCP 外部工具及本机 CLI 代理。
				</p>
			</div>

			<div className="card-grid">
				{members.map((m) => (
					<div key={m.id} className="panel-card">
						<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
							<span className={`pill ${m.faction === "red" ? "pill-danger" : "pill-accent"}`}>
								{m.faction === "red" ? "红队" : "蓝队"} · {m.role}
							</span>
							<button type="button" className="btn btn-sm btn-danger" onClick={() => void handleDelete(m.id)}>
								移除
							</button>
						</div>
						<div>
							<div style={{ fontWeight: 600, fontSize: 15 }}>{m.name}</div>
							<div style={{ fontSize: 12, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
								{m.id} · {m.adapterType}
							</div>
						</div>
						<div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
							{m.providerId} / {m.modelId} · 单兵预算配额 {m.budgetSharePct}%
						</div>
						{m.cliCommand && (
							<div style={{ fontSize: 11.5, fontFamily: "var(--font-mono)", color: "var(--accent)" }}>
								CLI: {m.cliCommand}
							</div>
						)}
					</div>
				))}
			</div>

			<div className="panel-card">
				<h3 style={{ margin: 0, fontSize: 15 }}>添加或更新智能体单位</h3>
				<div className="form-grid">
					<div className="field">
						<label>单位编号 ID</label>
						<input value={id} onChange={(e) => setId(e.target.value)} />
					</div>
					<div className="field">
						<label>显示名称</label>
						<input value={name} onChange={(e) => setName(e.target.value)} />
					</div>
					<div className="field">
						<label>阵营</label>
						<select value={faction} onChange={(e) => setFaction(e.target.value as WorkerFaction)}>
							<option value="blue">蓝队（侦察 / 构建 / 修复）</option>
							<option value="red">红队（测试 / 安全对抗）</option>
						</select>
					</div>
					<div className="field">
						<label>职责角色</label>
						<select value={role} onChange={(e) => setRole(e.target.value as WorkerRole)}>
							<option value="scout">scout（侦察规划）</option>
							<option value="builder">builder（模块建造）</option>
							<option value="repair">repair（定点修复）</option>
							<option value="tester">tester（测试检验）</option>
							<option value="security">security（安全红队）</option>
						</select>
					</div>
					<div className="field">
						<label>适配器类型</label>
						<select value={adapterType} onChange={(e) => setAdapterType(e.target.value as WorkerAdapterType)}>
							<option value="pi-model">内置大模型引擎 (pi-model)</option>
							<option value="mcp-specialist">挂载 MCP 工具专家</option>
							<option value="external-cli">外部本机 CLI 代理</option>
						</select>
					</div>
					<div className="field">
						<label>供应商 ID</label>
						<input value={providerId} onChange={(e) => setProviderId(e.target.value)} />
					</div>
					<div className="field">
						<label>模型 ID</label>
						<input value={modelId} onChange={(e) => setModelId(e.target.value)} />
					</div>
					<div className="field">
						<label>单兵矿石占额 (%)</label>
						<input
							type="number"
							min={5}
							max={100}
							value={budgetSharePct}
							onChange={(e) => setBudgetSharePct(Number(e.target.value) || 50)}
						/>
					</div>
				</div>

				{adapterType === "external-cli" && (
					<div className="field">
						<label>外部 CLI 启动命令</label>
						<div style={{ display: "flex", gap: 8 }}>
							<input value={cliCommand} onChange={(e) => setCliCommand(e.target.value)} style={{ flex: 1 }} />
							<button type="button" className="btn" onClick={() => void handleProbeCli()}>
								检测本机命令
							</button>
						</div>
						{cliProbeResult && <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>{cliProbeResult}</span>}
					</div>
				)}

				{adapterType === "mcp-specialist" && (
					<div className="field">
						<label>MCP 服务器配置 (JSON)</label>
						<textarea rows={4} value={mcpJsonText} onChange={(e) => setMcpJsonText(e.target.value)} />
					</div>
				)}

				<div className="field">
					<label>角色系统指令 (System Prompt)</label>
					<textarea rows={2} value={systemPrompt} onChange={(e) => setSystemPrompt(e.target.value)} />
				</div>

				<div>
					<button type="button" className="btn btn-primary" onClick={() => void handleSaveMember()}>
						保存到兵营
					</button>
				</div>
			</div>

			<div className="panel-card">
				<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
					<h3 style={{ margin: 0, fontSize: 15 }}>无密钥配置导入 / 导出</h3>
					<div style={{ display: "flex", gap: 6 }}>
						<button type="button" className="btn btn-sm" onClick={() => void handleExport("json")}>
							导出 JSON
						</button>
						<button type="button" className="btn btn-sm" onClick={() => void handleExport("yaml")}>
							导出 YAML
						</button>
					</div>
				</div>
				<div className="field">
					<textarea
						rows={5}
						value={presetText}
						onChange={(e) => setPresetText(e.target.value)}
						placeholder="点击导出获取当前无密钥配置，或粘贴 JSON/YAML 配置导入（若含明文 API Key 将自动拦截）"
					/>
				</div>
				<div style={{ display: "flex", gap: 8, alignItems: "center" }}>
					<select value={presetFormat} onChange={(e) => setPresetFormat(e.target.value as "json" | "yaml")}>
						<option value="json">JSON</option>
						<option value="yaml">YAML</option>
					</select>
					<button
						type="button"
						className="btn btn-primary btn-sm"
						disabled={!presetText.trim()}
						onClick={() => void handleImport()}
					>
						导入编队
					</button>
				</div>
			</div>
		</div>
	);
}
