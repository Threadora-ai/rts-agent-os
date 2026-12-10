interface IconProps {
	size?: number;
	className?: string;
}

export function FolderIcon({ size = 15, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M1.75 3.75A1.25 1.25 0 0 1 3 2.5h3.1l1.25 1.5H13a1.25 1.25 0 0 1 1.25 1.25v6.5A1.25 1.25 0 0 1 13 13H3a1.25 1.25 0 0 1-1.25-1.25V3.75Z"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function PlusIcon({ size = 15, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path d="M8 3.25v9.5M3.25 8h9.5" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
		</svg>
	);
}

export function DiffIcon({ size = 15, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M3 2.75h10v10.5H3V2.75ZM5.75 6h4.5M8 3.75v4.5M5.75 10.5h4.5"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function CodeIcon({ size = 15, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5M9 3l-2 10"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function EyeIcon({ size = 15, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M1.75 8S4 4 8 4s6.25 4 6.25 4S12 12 8 12 1.75 8 1.75 8Z"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinejoin="round"
			/>
			<circle cx="8" cy="8" r="1.75" stroke="currentColor" strokeWidth="1.3" />
		</svg>
	);
}

export function TerminalIcon({ size = 15, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<rect x="2" y="2.75" width="12" height="10.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
			<path d="M4.5 6 6.75 8 4.5 10M7.75 10h3.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
		</svg>
	);
}

export function ShieldIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M8 2 3 4v3.8c0 3.2 2.15 5.45 5 6.2 2.85-.75 5-3 5-6.2V4L8 2Z"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function CpuIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<rect x="4.25" y="4.25" width="7.5" height="7.5" rx="1" stroke="currentColor" strokeWidth="1.3" />
			<path
				d="M6.5 1.75v2M9.5 1.75v2M6.5 12.25v2M9.5 12.25v2M1.75 6.5h2M1.75 9.5h2M12.25 6.5h2M12.25 9.5h2"
				stroke="currentColor"
				strokeWidth="1.25"
				strokeLinecap="round"
			/>
		</svg>
	);
}

export function LayersIcon({ size = 15, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M8 2.25 2 5.5 8 8.75l6-3.25-6-3.25ZM2 8.25l6 3.25 6-3.25M2 11l6 3.25 6-3.25"
				stroke="currentColor"
				strokeWidth="1.25"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function SettingsIcon({ size = 15, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<circle cx="8" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.3" />
			<path
				d="M8 1.75v1.5M8 12.75v1.5M2.6 4.85l1.3.75M12.1 10.4l1.3.75M2.6 11.15l1.3-.75M12.1 5.6l1.3-.75"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinecap="round"
			/>
		</svg>
	);
}

export function SunIcon({ size = 15, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<circle cx="8" cy="8" r="2.8" stroke="currentColor" strokeWidth="1.3" />
			<path
				d="M8 1.5v1.4M8 13.1v1.4M1.5 8h1.4M13.1 8h1.4M3.4 3.4l1 1M11.6 11.6l1 1M12.6 3.4l-1 1M4.4 11.6l-1 1"
				stroke="currentColor"
				strokeWidth="1.25"
				strokeLinecap="round"
			/>
		</svg>
	);
}

export function MoonIcon({ size = 15, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M12.8 10.2A5.2 5.2 0 0 1 5.8 3.2a5.25 5.25 0 1 0 7 7Z"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function SendIcon({ size = 15, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path d="M8 12.75V3.25M4 7l4-3.75L12 7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
		</svg>
	);
}

export function StopIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<rect x="4" y="4" width="8" height="8" rx="1.2" fill="currentColor" />
		</svg>
	);
}

export function CopyIcon({ size = 13, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<rect x="5.5" y="5.5" width="7.75" height="7.75" rx="1.2" stroke="currentColor" strokeWidth="1.25" />
			<path d="M3.25 10.5v-6.5A1.25 1.25 0 0 1 4.5 2.75h6.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
		</svg>
	);
}

export function TrashIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M3 4.25h10M6 4.25V2.75h4v1.5M4.75 4.25l.5 8.75h5.5l.5-8.75"
				stroke="currentColor"
				strokeWidth="1.25"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function CheckIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path d="M3.5 8.25 6.5 11.25 12.5 4.75" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
		</svg>
	);
}

export function ChevronIcon({ size = 13, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
		</svg>
	);
}

export function BoltIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M9 1.75 3.75 9H8l-1 5.25L12.25 7H8l1-5.25Z"
				stroke="currentColor"
				strokeWidth="1.25"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function ExternalIcon({ size = 13, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M6.5 3.25H3.75A1.25 1.25 0 0 0 2.5 4.5v7.75a1.25 1.25 0 0 0 1.25 1.25h7.75a1.25 1.25 0 0 0 1.25-1.25V9.5M9.25 2.5h4.25v4.25M7.25 8.75l6.25-6.25"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function SearchIcon({ size = 13, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<circle cx="7.25" cy="7.25" r="4.5" stroke="currentColor" strokeWidth="1.3" />
			<path d="m10.75 10.75 3 3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
		</svg>
	);
}

export function PinIcon({ size = 13, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="m9.5 2.25 4.25 4.25-1.4 1.4-.95-.25-2.6 2.6.35 1.9-1.2 1.2-2.25-2.25-2.7 2.7m4.45-4.45L5.2 7.2l1.9.35 2.6-2.6-.25-.95 1.4-1.4"
				stroke="currentColor"
				strokeWidth="1.25"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function EditIcon({ size = 13, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M11.2 2.5 13.5 4.8 5.4 12.9H3.1v-2.3l8.1-8.1Z"
				stroke="currentColor"
				strokeWidth="1.25"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function MoreIcon({ size = 13, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<circle cx="3.5" cy="8" r="1.15" fill="currentColor" />
			<circle cx="8" cy="8" r="1.15" fill="currentColor" />
			<circle cx="12.5" cy="8" r="1.15" fill="currentColor" />
		</svg>
	);
}

export function ArrowLeftIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path d="M13 8H3.5M7.5 4 3.5 8l4 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
		</svg>
	);
}

export function SlidersIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
			<circle cx="5.5" cy="4.5" r="1.4" fill="var(--bg-sidebar)" stroke="currentColor" strokeWidth="1.25" />
			<circle cx="10.5" cy="8" r="1.4" fill="var(--bg-sidebar)" stroke="currentColor" strokeWidth="1.25" />
			<circle cx="6.5" cy="11.5" r="1.4" fill="var(--bg-sidebar)" stroke="currentColor" strokeWidth="1.25" />
		</svg>
	);
}

export function KeyIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<circle cx="5.5" cy="8" r="2.75" stroke="currentColor" strokeWidth="1.3" />
			<path d="M8.25 8H14M11.75 8v2M13.5 8v1.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
		</svg>
	);
}

export function ActivityIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M1.75 8.5h2.6l1.7-4.5 2.7 8 1.9-5 1.35 1.5h2.25"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function InfoIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.3" />
			<path d="M8 7.25v4M8 5.25h.01" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
		</svg>
	);
}

export function ImageIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<rect x="2" y="2.75" width="12" height="10.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
			<circle cx="5.4" cy="6" r="1.15" fill="currentColor" />
			<path
				d="m3.5 11.75 3.1-3.3 2.15 2.15 1.75-1.85 2.25 3"
				stroke="currentColor"
				strokeWidth="1.25"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function XIcon({ size = 12, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
		</svg>
	);
}

export function RefreshIcon({ size = 13, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M13.25 7.5a5.25 5.25 0 1 1-1.3-3.46M13.25 2.75v2.75H10.5"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function ArrowDownIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M8 3.25v9.5M4.25 9 8 12.75 11.75 9"
				stroke="currentColor"
				strokeWidth="1.45"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function SparklesIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M8 2.25 9.35 5.8 13 7.15 9.35 8.5 8 12.05 6.65 8.5 3 7.15 6.65 5.8 8 2.25Z"
				stroke="currentColor"
				strokeWidth="1.25"
				strokeLinejoin="round"
			/>
			<path d="M12.5 10.75v2.2M11.4 11.85h2.2" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
		</svg>
	);
}

export function MessageCircleIcon({ size = 14, className }: IconProps) {
	return (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
			<path
				d="M13.25 7.75a5.25 5.25 0 0 1-7.55 4.72L2.75 13.25l.82-2.75A5.25 5.25 0 1 1 13.25 7.75Z"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function RtsPrismMark({ size = 16, className }: IconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			className={`rts-main-cat ${className ?? ""}`.trim()}
			aria-hidden="true"
		>
			<path
				d="M9.8 8.3L6.6 5.1L5.9 10.6C5.1 12.2 5.1 14.5 6.1 16.3C7.3 18.4 9.5 19.5 12 19.5C14.5 19.5 16.7 18.4 17.9 16.3C18.9 14.5 18.9 12.2 18.1 10.6"
				stroke="#EA6A32"
				strokeWidth="1.85"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
			<path d="M9.8 8.3C11.2 7.9 12.8 7.9 14.2 8.3" stroke="#EA6A32" strokeWidth="1.85" strokeLinecap="round" />
			<path
				d="M14.2 8.3L17.6 4.8L18.1 10.6"
				stroke="#F0783A"
				strokeWidth="1.85"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
			<circle cx="9.3" cy="12.6" r="1.15" fill="#EA6A32" />
			<circle cx="14.7" cy="12.6" r="1.15" fill="#EA6A32" />
			<path
				d="M11.3 14.4H12.7L12 15.3L11.3 14.4Z"
				fill="#F0783A"
				stroke="#F0783A"
				strokeWidth="0.6"
				strokeLinejoin="round"
			/>
			<path d="M3.1 13.4L5.2 13.9M3.2 15.4L5.3 15.1" stroke="#F6A344" strokeWidth="1.35" strokeLinecap="round" />
			<path d="M20.9 13.4L18.8 13.9M20.8 15.4L18.7 15.1" stroke="#F6A344" strokeWidth="1.35" strokeLinecap="round" />
		</svg>
	);
}

export function RtsThinkingGlyph({
	size = 16,
	active = true,
	className,
}: IconProps & { active?: boolean }) {
	if (!active) {
		return <RtsPrismMark size={size} className={className} />;
	}
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			className={`rts-thinking-glyph is-active ${className ?? ""}`.trim()}
			aria-hidden="true"
		>
			<g className="rts-cat-think-head">
				<path
					d="M5.6 11.4C5.6 11.4 6.4 6.5 7.2 6.1C8 5.8 10.1 8 10.6 8.3C11.5 8.1 12.5 8.1 13.4 8.3C13.9 8 16 5.8 16.8 6.1C17.6 6.5 18.4 11.4 18.4 11.4C19.1 13.2 18.7 15.6 17.4 17.2C16.1 18.8 14.2 19.6 12 19.6C9.8 19.6 7.9 18.8 6.6 17.2C5.3 15.6 4.9 13.2 5.6 11.4Z"
					stroke="#EA6A32"
					strokeWidth="1.85"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
				<path
					d="M8.1 13L9.4 11.8L10.6 13M13.4 13L14.6 11.8L15.9 13"
					stroke="#EA6A32"
					strokeWidth="1.65"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
				<path d="M11.4 15Q12 15.7 12.6 15" stroke="#F0783A" strokeWidth="1.5" strokeLinecap="round" />
			</g>
			<circle className="rts-cat-think-dot-a" cx="20.2" cy="6.2" r="1.45" fill="#F6A344" />
			<circle className="rts-cat-think-dot-b" cx="18.1" cy="8.7" r="0.85" fill="#F0783A" fillOpacity="0.82" />
		</svg>
	);
}

export function RtsRedCatMark({
	size = 16,
	active = false,
	className,
}: IconProps & { active?: boolean }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			className={`rts-red-cat ${active ? "is-active" : ""} ${className ?? ""}`.trim()}
			aria-hidden="true"
		>
			<g className="rts-red-cat-head">
				<path
					d="M5.4 10.7L6.3 5.5L10.1 8.4C11.3 8.1 12.7 8.1 13.9 8.4L17.7 5.5L18.6 10.7C19.9 12.6 19.8 15.5 18.2 17.3C16.6 18.9 14.4 19.6 12 19.6C9.6 19.6 7.4 18.9 5.8 17.3C4.2 15.5 4.1 12.6 5.4 10.7Z"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
				<path
					d="M7 9L7.4 7.3L8.8 8.4M17 9L16.6 7.3L15.2 8.4"
					stroke="currentColor"
					strokeOpacity="0.55"
					strokeWidth="1.25"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
				<circle cx="9.1" cy="12.9" r="1.15" fill="currentColor" />
				<circle cx="14.9" cy="12.9" r="1.15" fill="currentColor" />
				<ellipse cx="7.4" cy="14.6" rx="1.25" ry="0.72" fill="#F48C6F" fillOpacity="0.58" />
				<ellipse cx="16.6" cy="14.6" rx="1.25" ry="0.72" fill="#F48C6F" fillOpacity="0.58" />
				<path
					d="M10.3 15.3Q11.15 16.3 12 15.15Q12.85 16.3 13.7 15.3"
					stroke="currentColor"
					strokeWidth="1.4"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
				<g className="rts-red-cat-whiskers">
					<path
						d="M2.6 13.5L4.9 14M2.8 15.5L5.1 15.2"
						stroke="currentColor"
						strokeOpacity="0.75"
						strokeWidth="1.3"
						strokeLinecap="round"
					/>
					<path
						d="M21.4 13.5L19.1 14M21.2 15.5L18.9 15.2"
						stroke="currentColor"
						strokeOpacity="0.75"
						strokeWidth="1.3"
						strokeLinecap="round"
					/>
				</g>
			</g>
		</svg>
	);
}

export function RtsWaveBars({ className }: { className?: string }) {
	return (
		<span className={`rts-wave-bars ${className ?? ""}`.trim()} aria-hidden="true">
			<i />
			<i />
			<i />
		</span>
	);
}
