import type { ApprovalMode } from "../types.ts";
import { IconPlay, IconStop } from "./Icons.tsx";

interface WishComposerProps {
	goal: string;
	onChangeGoal: (goal: string) => void;
	approvalMode: ApprovalMode;
	onChangeApprovalMode: (mode: ApprovalMode) => void;
	maxCostUsd: number;
	onChangeMaxCostUsd: (usd: number) => void;
	maxConcurrency: number;
	onChangeMaxConcurrency: (n: number) => void;
	enableLlmRedCritic: boolean;
	onToggleRedCritic: (v: boolean) => void;
	isRunning: boolean;
	submitting: boolean;
	onLaunch: () => void;
	onCancel: () => void;
}

const STARTER_WISHES: Array<{ label: string; prompt: string }> = [
	{
		label: "鹈鹕骑自行车 SVG",
		prompt:
			"Draw a detailed, expressive pelican riding a bicycle in pure inline SVG inside a single standalone HTML file (index.html). Include proper viewBox framing, realistic pelican anatomy (long beak with pouch, wings, feet on pedals, head/eyes), complete bicycle geometry (two spoked wheels, frame, chain/pedals, handlebars, seat), scenic background, clean responsive centering, and subtle smooth animation. Include a concise footer note stating AI-assisted generation.",
	},
	{
		label: "无锡 OPC 排期平台",
		prompt:
			"为无锡高新区打造一个「OPC 超级个体接单与漫剧排期平台」可运行原型：包含需求看板（待接单/制作中/红蓝验收/已交付）、多智能体排期甘特视图、预算估算器，并附带测试与 AI 辅助说明。",
	},
	{
		label: "Node 工具与单测",
		prompt:
			"Create a clean Node.js ESM utility module in src/utils.mjs with clamp, slugify, and formatCurrency helpers plus comprehensive unit tests in test/utils.test.mjs using node:test and node:assert/strict.",
	},
];

export function WishComposer(props: WishComposerProps) {
	return (
		<div className="wish-composer">
			<div className="wish-templates">
				<span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)" }}>快捷模板</span>
				{STARTER_WISHES.map((item) => (
					<button
						key={item.label}
						type="button"
						className="template-chip"
						onClick={() => props.onChangeGoal(item.prompt)}
					>
						{item.label}
					</button>
				))}
			</div>

			<div className="wish-row">
				<textarea
					className="wish-input"
					value={props.goal}
					onChange={(e) => props.onChangeGoal(e.target.value)}
					placeholder="描述你想构建的项目、网页或脚本目标..."
				/>
				{props.isRunning ? (
					<button type="button" className="btn btn-danger" onClick={props.onCancel}>
						<IconStop size={13} />
						<span>中止执行</span>
					</button>
				) : (
					<button
						type="button"
						className="btn btn-primary"
						disabled={props.submitting || !props.goal.trim()}
						onClick={props.onLaunch}
					>
						<IconPlay size={13} />
						<span>{props.submitting ? "启动中..." : "发起任务"}</span>
					</button>
				)}
			</div>

			<div className="wish-options">
				<div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
					<label className="inline-ctrl">
						<span>审批策略</span>
						<select
							value={props.approvalMode}
							onChange={(e) => props.onChangeApprovalMode(e.target.value as ApprovalMode)}
						>
							<option value="auto">自动托管 (Auto)</option>
							<option value="plan">蓝图先审 (Plan)</option>
							<option value="strict">严格把关 (Strict)</option>
						</select>
					</label>
					<label className="inline-ctrl">
						<span>预算 ($)</span>
						<input
							type="number"
							min={0.05}
							max={10}
							step={0.05}
							value={props.maxCostUsd}
							onChange={(e) => props.onChangeMaxCostUsd(Number(e.target.value) || 0.25)}
							style={{ width: 64 }}
						/>
					</label>
					<label className="inline-ctrl">
						<span>并发</span>
						<select
							value={props.maxConcurrency}
							onChange={(e) => props.onChangeMaxConcurrency(Number(e.target.value))}
						>
							<option value={1}>1 路</option>
							<option value={2}>2 路</option>
							<option value={3}>3 路</option>
							<option value={4}>4 路</option>
						</select>
					</label>
					<label className="inline-ctrl" style={{ cursor: "pointer" }}>
						<input
							type="checkbox"
							checked={props.enableLlmRedCritic}
							onChange={(e) => props.onToggleRedCritic(e.target.checked)}
						/>
						<span>红队双引擎审查</span>
					</label>
				</div>
				<span style={{ fontSize: 11, color: "var(--text-muted)" }}>
					密钥请在左侧「设置」中填入（仅存内存）
				</span>
			</div>
		</div>
	);
}
