import { useEffect, useMemo, useRef, useState } from "react";
import type { AvailableModelOption } from "../utils/model-resolver.ts";
import { CheckIcon, ChevronIcon, RefreshIcon, SearchIcon } from "./Icons.tsx";

interface ModelSelectorProps {
	value: string;
	currentLabel: string;
	readyModels: AvailableModelOption[];
	unconfiguredModels: AvailableModelOption[];
	disabled?: boolean;
	refreshing?: boolean;
	onRefreshModels?: () => void;
	onSelect: (providerId: string, modelId: string) => void;
}

export function ModelSelector({
	value,
	currentLabel,
	readyModels,
	unconfiguredModels,
	disabled = false,
	refreshing = false,
	onRefreshModels,
	onSelect,
}: ModelSelectorProps) {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [activeIndex, setActiveIndex] = useState(0);
	const wrapRef = useRef<HTMLDivElement | null>(null);
	const searchRef = useRef<HTMLInputElement | null>(null);

	const q = query.trim().toLowerCase();
	const filteredReady = useMemo(
		() =>
			q
				? readyModels.filter(
						(m) =>
							m.label.toLowerCase().includes(q) ||
							m.modelId.toLowerCase().includes(q) ||
							m.providerId.toLowerCase().includes(q),
					)
				: readyModels,
		[readyModels, q],
	);
	const filteredUnconfigured = useMemo(
		() =>
			q
				? unconfiguredModels.filter(
						(m) =>
							m.label.toLowerCase().includes(q) ||
							m.modelId.toLowerCase().includes(q) ||
							m.providerId.toLowerCase().includes(q),
					)
				: unconfiguredModels,
		[unconfiguredModels, q],
	);
	const flatOptions = useMemo(() => [...filteredReady, ...filteredUnconfigured], [filteredReady, filteredUnconfigured]);

	useEffect(() => {
		if (!open) return;
		setActiveIndex(Math.max(0, flatOptions.findIndex((o) => `${o.providerId}::${o.modelId}` === value)));
		const raf = requestAnimationFrame(() => searchRef.current?.focus());
		return () => cancelAnimationFrame(raf);
	}, [open, value, flatOptions]);

	useEffect(() => {
		if (!open) return;
		const onMouseDown = (e: MouseEvent) => {
			if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
				setOpen(false);
			}
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				setOpen(false);
			}
		};
		window.addEventListener("mousedown", onMouseDown);
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("mousedown", onMouseDown);
			window.removeEventListener("keydown", onKey);
		};
	}, [open]);

	const commitSelection = (opt: AvailableModelOption) => {
		setOpen(false);
		setQuery("");
		onSelect(opt.providerId, opt.modelId);
	};

	return (
		<div ref={wrapRef} className="model-selector-wrap">
			<button
				type="button"
				className={`session-model-select model-selector-trigger ${open ? "is-open" : ""}`}
				data-testid="model-selector-trigger"
				aria-label="选择当前主模型"
				aria-haspopup="listbox"
				aria-expanded={open}
				disabled={disabled}
				onClick={() => {
					setOpen((prev) => !prev);
					setQuery("");
				}}
			>
				<span className="model-selector-label">{currentLabel}</span>
				<span className={`model-selector-chevron ${open ? "is-open" : ""}`}>
					<ChevronIcon size={12} />
				</span>
			</button>

			{open && (
				<div
					className="model-selector-popover"
					data-testid="model-selector-popover"
					role="listbox"
					aria-label="可用模型列表"
				>
					<div className="model-selector-search">
						<SearchIcon size={12} className="model-selector-search-icon" />
						<input
							ref={searchRef}
							type="text"
							className="model-selector-search-input"
							placeholder="搜索模型或服务商…"
							value={query}
							onChange={(e) => {
								setQuery(e.target.value);
								setActiveIndex(0);
							}}
							onKeyDown={(e) => {
								if (flatOptions.length === 0) return;
								if (e.key === "ArrowDown") {
									e.preventDefault();
									setActiveIndex((prev) => (prev + 1) % flatOptions.length);
								} else if (e.key === "ArrowUp") {
									e.preventDefault();
									setActiveIndex((prev) => (prev - 1 + flatOptions.length) % flatOptions.length);
								} else if (e.key === "Enter") {
									e.preventDefault();
									const picked = flatOptions[activeIndex];
									if (picked) commitSelection(picked);
								}
							}}
						/>
						{onRefreshModels && (
							<button
								type="button"
								className="model-selector-refresh-btn"
								data-testid="model-selector-refresh-btn"
								disabled={refreshing}
								title="从已配置的 API 服务商实时拉取最新可用模型列表"
								onClick={(e) => {
									e.stopPropagation();
									onRefreshModels();
								}}
							>
								<RefreshIcon size={12} className={refreshing ? "is-spinning" : ""} />
								<span>{refreshing ? "拉取中" : "刷新"}</span>
							</button>
						)}
					</div>

					<div className="model-selector-list">
						{filteredReady.length > 0 && (
							<div className="model-selector-group">
								<div className="model-selector-group-label">已就绪模型</div>
								{filteredReady.map((opt, idx) => {
									const optKey = `${opt.providerId}::${opt.modelId}`;
									const isCurrent = optKey === value;
									const isFocused = idx === activeIndex;
									return (
										<button
											key={`ms-ready-${optKey}`}
											type="button"
											role="option"
											aria-selected={isCurrent}
											className={`model-selector-option ${isCurrent ? "is-selected" : ""} ${isFocused ? "is-active" : ""}`}
											onMouseEnter={() => setActiveIndex(idx)}
											onClick={() => commitSelection(opt)}
										>
											<span className="model-selector-opt-main">
												<span className="model-selector-opt-dot is-ready" aria-hidden="true" />
												<span className="model-selector-opt-label">{opt.label}</span>
												{opt.isDiscovered && <span className="model-selector-tag is-live">最新</span>}
												{opt.supportsImages && <span className="model-selector-tag">视觉</span>}
											</span>
											{isCurrent && <CheckIcon size={12} className="model-selector-check" />}
										</button>
									);
								})}
							</div>
						)}

						{filteredUnconfigured.length > 0 && (
							<div className="model-selector-group">
								<div className="model-selector-group-label">未配置密钥</div>
								{filteredUnconfigured.map((opt, idx) => {
									const flatIdx = filteredReady.length + idx;
									const optKey = `${opt.providerId}::${opt.modelId}`;
									const isCurrent = optKey === value;
									const isFocused = flatIdx === activeIndex;
									return (
										<button
											key={`ms-unconf-${optKey}`}
											type="button"
											role="option"
											aria-selected={isCurrent}
											className={`model-selector-option is-muted ${isCurrent ? "is-selected" : ""} ${isFocused ? "is-active" : ""}`}
											onMouseEnter={() => setActiveIndex(flatIdx)}
											onClick={() => commitSelection(opt)}
										>
											<span className="model-selector-opt-main">
												<span className="model-selector-opt-dot" aria-hidden="true" />
												<span className="model-selector-opt-label">{opt.label}</span>
												{opt.isDiscovered && <span className="model-selector-tag is-live">最新</span>}
												{opt.supportsImages && <span className="model-selector-tag">视觉</span>}
											</span>
											{isCurrent && <CheckIcon size={12} className="model-selector-check" />}
										</button>
									);
								})}
							</div>
						)}

						{flatOptions.length === 0 && <div className="model-selector-empty">没有找到匹配的模型</div>}
					</div>
				</div>
			)}
		</div>
	);
}
