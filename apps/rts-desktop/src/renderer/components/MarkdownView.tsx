import { createLowlight, common } from "lowlight";
import { Marked, type Token, type Tokens } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";
import { Fragment, type ReactNode, useMemo, useState } from "react";
import { desktopApi } from "../api.ts";
import { CheckIcon, ChevronIcon, CopyIcon, FolderIcon } from "./Icons.tsx";
import { SmoothCollapse } from "./SmoothCollapse.tsx";

const lowlight = createLowlight(common);
const markdownParser = new Marked({ gfm: true, breaks: true }).use(markedCjkFriendly());

interface HastNode {
	type: string;
	value?: string;
	tagName?: string;
	properties?: {
		className?: string[] | string;
	};
	children?: HastNode[];
}

export function renderHastToReact(node: HastNode, keyPrefix: string): ReactNode {
	if (node.type === "text") {
		return node.value ?? "";
	}
	if (node.type === "element" && node.tagName) {
		const rawClass = node.properties?.className;
		const className = Array.isArray(rawClass) ? rawClass.join(" ") : rawClass;
		const children = (node.children ?? []).map((child, idx) => renderHastToReact(child, `${keyPrefix}-${idx}`));
		const Tag = node.tagName as keyof React.JSX.IntrinsicElements;
		return (
			<Tag key={keyPrefix} className={className}>
				{children}
			</Tag>
		);
	}
	if (Array.isArray(node.children)) {
		return node.children.map((child, idx) => renderHastToReact(child, `${keyPrefix}-${idx}`));
	}
	return null;
}

export function highlightCodeNodes(code: string, lang?: string): ReactNode {
	const normalized = (lang ?? "").trim().toLowerCase();
	try {
		if (normalized && lowlight.registered(normalized)) {
			const tree = lowlight.highlight(normalized, code) as unknown as HastNode;
			return renderHastToReact(tree, "hl");
		}
		if (code.length <= 40_000) {
			const tree = lowlight.highlightAuto(code) as unknown as HastNode;
			return renderHastToReact(tree, "hl");
		}
	} catch {
		// Fall back to plain text if highlighting fails
	}
	return code;
}

function CodeBlock({ code, lang }: { code: string; lang?: string }) {
	const [copied, setCopied] = useState(false);
	const [collapsed, setCollapsed] = useState(false);
	const highlighted = useMemo(() => highlightCodeNodes(code, lang), [code, lang]);
	const lineCount = useMemo(() => (code ? code.split(/\r?\n/).length : 0), [code]);

	const handleCopy = () => {
		void navigator.clipboard?.writeText(code).then(() => {
			setCopied(true);
			setTimeout(() => setCopied(false), 1500);
		});
	};

	return (
		<div className={`md-code-block ${collapsed ? "is-collapsed" : ""}`}>
			<div className="md-code-header">
				<div className="md-code-header-left">
					<span className="md-code-lang">{lang?.trim() || "text"}</span>
					<span className="md-code-lines">{lineCount} 行</span>
				</div>
				<div className="md-code-header-actions">
					<button
						type="button"
						className="icon-btn"
						data-testid="code-collapse-btn"
						aria-expanded={!collapsed}
						onClick={() => setCollapsed((v) => !v)}
						title={collapsed ? "展开这段代码" : "收起这段代码"}
					>
						<span className={`chevron ${collapsed ? "" : "is-open"}`}>
							<ChevronIcon size={11} />
						</span>
						<span>{collapsed ? "展开代码" : "收起"}</span>
					</button>
					<button type="button" className="icon-btn" onClick={handleCopy} title="复制代码">
						{copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
						<span>{copied ? "已复制" : "复制"}</span>
					</button>
				</div>
			</div>
			<SmoothCollapse open={!collapsed}>
				<pre className="md-code-pre">
					<code className="hljs">{highlighted}</code>
				</pre>
			</SmoothCollapse>
		</div>
	);
}

function renderInlineTokens(
	tokens: Token[] | undefined,
	keyPrefix: string,
	threadId?: string,
): ReactNode {
	if (!tokens || tokens.length === 0) return null;
	return tokens.map((token, idx) => {
		const key = `${keyPrefix}-${idx}`;
		switch (token.type) {
			case "text": {
				const t = token as Tokens.Text;
				return t.tokens ? <Fragment key={key}>{renderInlineTokens(t.tokens, key, threadId)}</Fragment> : t.text;
			}
			case "escape":
				return (token as Tokens.Escape).text;
			case "strong":
				return <strong key={key}>{renderInlineTokens((token as Tokens.Strong).tokens, key, threadId)}</strong>;
			case "em":
				return <em key={key}>{renderInlineTokens((token as Tokens.Em).tokens, key, threadId)}</em>;
			case "del":
				return <del key={key}>{renderInlineTokens((token as Tokens.Del).tokens, key, threadId)}</del>;
			case "codespan":
				return (
					<code key={key} className="md-inline-code">
						{(token as Tokens.Codespan).text}
					</code>
				);
			case "br":
				return <br key={key} />;
			case "link": {
				const link = token as Tokens.Link;
				const href = link.href ?? "";
				const isWeb = /^https?:\/\//i.test(href);
				const isFile = /^file:\/\//i.test(href);
				if (isFile) {
					return (
						<span key={key} className="md-file-link-group">
							<a
								href={href}
								className="md-file-link"
								onClick={(e) => {
									e.preventDefault();
									void desktopApi.openLocalFile({ path: href, threadId });
								}}
								title={`点击打开文件：${href}`}
							>
								{renderInlineTokens(link.tokens, key, threadId)}
							</a>
							<button
								type="button"
								className="md-file-reveal-btn"
								onClick={() => void desktopApi.revealInExplorer({ path: href, threadId })}
								title="在资源管理器中打开所在文件夹"
							>
								<FolderIcon size={11} />
							</button>
						</span>
					);
				}
				return (
					<a
						key={key}
						href={href}
						className="md-link"
						onClick={(e) => {
							e.preventDefault();
							if (isWeb) void desktopApi.openExternal(href);
						}}
						title={href}
					>
						{renderInlineTokens(link.tokens, key, threadId)}
					</a>
				);
			}
			case "html":
				return <span key={key}>{(token as Tokens.HTML).raw}</span>;
			default:
				return <span key={key}>{"raw" in token ? String(token.raw ?? "") : ""}</span>;
		}
	});
}

function renderBlockTokens(tokens: Token[], keyPrefix: string, threadId?: string): ReactNode {
	return tokens.map((token, idx) => {
		const key = `${keyPrefix}-${idx}`;
		switch (token.type) {
			case "space":
				return null;
			case "heading": {
				const h = token as Tokens.Heading;
				const inner = renderInlineTokens(h.tokens, key, threadId);
				if (h.depth === 1) return <h1 key={key}>{inner}</h1>;
				if (h.depth === 2) return <h2 key={key}>{inner}</h2>;
				if (h.depth === 3) return <h3 key={key}>{inner}</h3>;
				return <h4 key={key}>{inner}</h4>;
			}
			case "paragraph": {
				const p = token as Tokens.Paragraph;
				return <p key={key}>{renderInlineTokens(p.tokens, key, threadId)}</p>;
			}
			case "text": {
				const t = token as Tokens.Text;
				return <p key={key}>{t.tokens ? renderInlineTokens(t.tokens, key, threadId) : t.text}</p>;
			}
			case "code": {
				const c = token as Tokens.Code;
				return <CodeBlock key={key} code={c.text} lang={c.lang} />;
			}
			case "blockquote": {
				const bq = token as Tokens.Blockquote;
				return <blockquote key={key}>{renderBlockTokens(bq.tokens, key, threadId)}</blockquote>;
			}
			case "list": {
				const list = token as Tokens.List;
				const items = list.items.map((item, itemIdx) => (
					<li key={`${key}-li-${itemIdx}`}>
						{item.task && <input type="checkbox" checked={Boolean(item.checked)} readOnly className="md-task-check" />}
						{renderBlockTokens(item.tokens, `${key}-li-${itemIdx}`, threadId)}
					</li>
				));
				return list.ordered ? (
					<ol key={key} start={typeof list.start === "number" ? list.start : 1}>
						{items}
					</ol>
				) : (
					<ul key={key}>{items}</ul>
				);
			}
			case "hr":
				return <hr key={key} />;
			case "table": {
				const table = token as Tokens.Table;
				return (
					<div key={key} className="md-table-wrap">
						<table className="md-table">
							<thead>
								<tr>
									{table.header.map((cell, ci) => (
										<th key={`${key}-th-${ci}`} style={{ textAlign: table.align[ci] ?? "left" }}>
											{renderInlineTokens(cell.tokens, `${key}-th-${ci}`, threadId)}
										</th>
									))}
								</tr>
							</thead>
							<tbody>
								{table.rows.map((row, ri) => (
									<tr key={`${key}-tr-${ri}`}>
										{row.map((cell, ci) => (
											<td key={`${key}-td-${ri}-${ci}`} style={{ textAlign: table.align[ci] ?? "left" }}>
												{renderInlineTokens(cell.tokens, `${key}-td-${ri}-${ci}`, threadId)}
											</td>
										))}
									</tr>
								))}
							</tbody>
						</table>
					</div>
				);
			}
			case "html":
				return (
					<pre key={key} className="md-raw-html">
						{(token as Tokens.HTML).raw}
					</pre>
				);
			default:
				return (
					<p key={key}>
						{"raw" in token ? String(token.raw ?? "") : ""}
					</p>
				);
		}
	});
}

export function MarkdownView({ content, threadId }: { content: string; threadId?: string }) {
	const rendered = useMemo(() => {
		if (!content) return null;
		const tokens = markdownParser.lexer(content);
		return renderBlockTokens(tokens, "md", threadId);
	}, [content, threadId]);

	return <div className="md-root">{rendered}</div>;
}
