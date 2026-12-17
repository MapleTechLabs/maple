import type { McpToolOutputs } from "@maple/domain/mcp-outputs"

export type Output<T extends keyof typeof McpToolOutputs> = (typeof McpToolOutputs)[T]["Type"]
export type ReadTool =
	| "inspect_trace"
	| "inspect_span"
	| "search_traces"
	| "find_slow_traces"
	| "inspect_chart_data"
export type Args = Record<string, string | number | boolean | undefined>
export interface Host {
	read?: (name: ReadTool, args: Args) => Promise<Record<string, unknown>>
	select?: (traceId: string, spanId: string) => Promise<void>
}
export function required<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("Missing Maple view element or record")
	return value
}
export const main = required(document.querySelector("main"))
export const status = required(document.getElementById("status"))
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") {
	const node = document.createElement(tag)
	node.className = cls
	node.textContent = text
	return node
}
export const div = (cls = "", text = "") => el("div", cls, text)
export const label = (text: string, cls = "") => el("span", cls, text)
export function button(text: string, action: () => void, cls = "") {
	const b = el("button", cls, text)
	b.onclick = action
	return b
}
export function line(...children: (Node | string)[]) {
	const row = div("line")
	row.append(...children)
	return row
}
export function heading(title: string, subtitle: string) {
	const box = div("heading")
	box.append(el("h2", "", title), div("muted", subtitle))
	return box
}
export function fields(data: Record<string, unknown>) {
	const list = el("dl")
	for (const [k, v] of Object.entries(data)) {
		if (v === undefined || v === "") continue
		list.append(el("dt", "", k), el("dd", "", typeof v === "string" ? v : JSON.stringify(v)))
	}
	return list
}
export function paint(element: HTMLElement, index: number) {
	element.style.setProperty(
		"--ink",
		["#4387eb", "#a176dc", "#16aa94", "#dc8b24", "#d26aa6", "#668ba5"][index % 6] ?? "#4387eb",
	)
	return element
}
export const number = (n: number) => n.toLocaleString("en-US", { maximumSignificantDigits: 4 })
export const ms = (n: number) => (n >= 1000 ? number(n / 1000) + " s" : number(n) + " ms")
export function epoch(s = "") {
	const iso = s.trim().replace(" ", "T")
	const timestamp = new Date(/Z$|[+-]\d\d:\d\d$/i.test(iso) ? iso : iso + "Z").getTime()
	// ClickHouse span timestamps retain sub-millisecond offsets.
	const fraction = iso.match(/\.\d{3}(\d+)/)?.[1]
	return timestamp + (fraction ? Number("0." + fraction) : 0)
}
export function stamp(t: number) {
	return new Date(t).toISOString().slice(0, 19).replace("T", " ")
}
export const clock = (s = "") => s.slice(11, 19) || s
export function warning(text: string) {
	return div("warning", text)
}
export const empty = (text: string) => div("empty", text)
export interface Actions {
	open?: (name: ReadTool, args: Args) => void
	select?: (b: HTMLButtonElement, traceId: string, spanId: string) => void
}
