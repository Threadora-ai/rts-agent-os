import type { ToastItem } from "../types.ts";
import { XIcon } from "./Icons.tsx";

interface ToastStackProps {
	toasts: ToastItem[];
	onDismiss: (id: string) => void;
}

export function ToastStack({ toasts, onDismiss }: ToastStackProps) {
	if (toasts.length === 0) return null;

	return (
		<div className="toast-stack" data-testid="toast-stack" role="status" aria-live="polite">
			{toasts.map((toast) => (
				<div key={toast.id} className={`toast-pill is-${toast.kind}`} data-testid="toast-pill">
					<span className="toast-dot" aria-hidden="true" />
					<span className="toast-text">{toast.message}</span>
					<button
						type="button"
						className="toast-close"
						aria-label="关闭提示"
						onClick={() => onDismiss(toast.id)}
					>
						<XIcon size={11} />
					</button>
				</div>
			))}
		</div>
	);
}
