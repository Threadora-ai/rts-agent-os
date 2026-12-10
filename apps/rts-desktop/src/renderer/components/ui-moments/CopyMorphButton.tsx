import { useEffect, useRef, useState } from "react";

interface CopyMorphButtonProps {
	text: string;
	label?: string;
	copiedLabel?: string;
	title?: string;
	className?: string;
	size?: number;
	testId?: string;
	onCopied?: () => void;
}

/**
 * Dual-SVG clipboard->checkmark morph button adapted from guanmo-ai/ui-moments ("Copy Button", MIT License).
 */
export function CopyMorphButton({
	text,
	label = "复制",
	copiedLabel = "已复制",
	title = "复制内容",
	className,
	size = 12,
	testId,
	onCopied,
}: CopyMorphButtonProps) {
	const [copied, setCopied] = useState(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (timerRef.current) clearTimeout(timerRef.current);
		};
	}, []);

	const handleCopy = () => {
		void Promise.resolve(navigator.clipboard?.writeText(text))
			.catch(() => {})
			.finally(() => {
				setCopied(true);
				onCopied?.();
				if (timerRef.current) clearTimeout(timerRef.current);
				timerRef.current = setTimeout(() => setCopied(false), 1600);
			});
	};

	return (
		<button
			type="button"
			className={`um-copy-btn ${className ?? ""}`}
			data-testid={testId}
			data-done={copied ? "true" : undefined}
			onClick={handleCopy}
			title={title}
			aria-live="polite"
		>
			<span className="um-copy-icon" aria-hidden="true" style={{ width: size, height: size }}>
				<svg className="um-copy-clip" viewBox="0 0 20 20">
					<rect x="6.5" y="6.5" width="10" height="10" rx="2.4" />
					<path d="M13.5 6.5V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v7A1.5 1.5 0 0 0 5 13.5h1.5" />
				</svg>
				<svg className="um-copy-check" viewBox="0 0 20 20">
					<path d="M4.5 10.5 8 14l7.5-8" />
				</svg>
			</span>
			<span className="um-copy-swap">
				<span>{label}</span>
				<span aria-hidden={!copied}>{copiedLabel}</span>
			</span>
		</button>
	);
}
