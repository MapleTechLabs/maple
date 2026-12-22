import type { McpToolOutputs } from "@maple/mcp-outputs"

export type Output<T extends keyof typeof McpToolOutputs> = (typeof McpToolOutputs)[T]["Type"]
export type ReadTool = "inspect_trace" | "inspect_span" | "search_traces" | "inspect_chart_data"
export type Args = Record<string, string | number | boolean | readonly string[] | undefined>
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
let pickers = 0
/** The app's dropdown: a button and its listbox. The button keeps the focus while the list is open. */
export function picker(
	name: string,
	choices: readonly { value: string; text: string }[],
	onpick: (value: string) => void,
) {
	const id = `picker-${++pickers}`
	const root = div("picker")
	const list = div("choices")
	list.id = id
	list.hidden = true
	list.setAttribute("role", "listbox")
	list.setAttribute("aria-label", name)
	let picked = 0
	let active = 0
	const toggle = button("", () => {
		if (list.hidden === true) open()
		else close()
	})
	const text = label("", "clip")
	toggle.append(text, label("⌄", "muted"))
	toggle.setAttribute("role", "combobox")
	toggle.setAttribute("aria-label", name)
	toggle.setAttribute("aria-haspopup", "listbox")
	toggle.setAttribute("aria-expanded", "false")
	toggle.setAttribute("aria-controls", id)
	const options = choices.map((choice, i) => {
		const option = div("choice", choice.text)
		option.id = `${id}-${i}`
		option.setAttribute("role", "option")
		option.setAttribute("aria-selected", "false")
		option.onpointermove = () => highlight(i)
		option.onclick = () => pick(i)
		return option
	})
	list.append(...options)
	// A press in the list must not take focus from the button, because losing it closes the list.
	list.onmousedown = (event) => event.preventDefault()
	function highlight(i: number) {
		options[active]?.classList.remove("active")
		active = i
		const option = required(options[i])
		option.classList.add("active")
		toggle.setAttribute("aria-activedescendant", option.id)
	}
	function move(i: number) {
		highlight(Math.max(0, Math.min(options.length - 1, i)))
		required(options[active]).scrollIntoView({ block: "nearest" })
	}
	function open() {
		list.hidden = false
		toggle.setAttribute("aria-expanded", "true")
		toggle.focus()
		// The host sizes the frame to the body, and the list can hang below it.
		const bottom = list.getBoundingClientRect().bottom + window.scrollY
		document.body.style.minHeight = Math.ceil(bottom + 8) + "px"
		move(picked)
	}
	function close() {
		list.hidden = true
		toggle.setAttribute("aria-expanded", "false")
		toggle.removeAttribute("aria-activedescendant")
		document.body.style.minHeight = ""
	}
	function set(i: number) {
		required(options[picked]).setAttribute("aria-selected", "false")
		picked = i
		required(options[i]).setAttribute("aria-selected", "true")
		text.textContent = required(choices[i]).text
	}
	function pick(i: number) {
		close()
		if (i === picked) return
		set(i)
		onpick(required(choices[i]).value)
	}
	toggle.onblur = close
	toggle.onkeydown = (event) => {
		const { key } = event
		if (event.ctrlKey || event.metaKey || event.altKey) return
		if (list.hidden === true) {
			// Enter and Space already click the button.
			if (key !== "ArrowDown" && key !== "ArrowUp") return
			open()
		} else if (key === "ArrowDown") move(active + 1)
		else if (key === "ArrowUp") move(active - 1)
		else if (key === "Home") move(0)
		else if (key === "End") move(options.length - 1)
		else if (key === "Enter" || key === " ") pick(active)
		else if (key === "Tab") {
			// The highlighted choice is kept, and focus moves on.
			pick(active)
			return
		} else if (key === "Escape") close()
		else if (key.length === 1) {
			// A letter goes to the next choice that starts with it.
			const next = choices
				.map((_, i) => (active + 1 + i) % choices.length)
				.find((i) => required(choices[i]).text.toLowerCase().startsWith(key.toLowerCase()))
			if (next !== undefined) move(next)
		} else return
		event.preventDefault()
	}
	set(0)
	root.append(toggle, list)
	return {
		root,
		get value() {
			return required(choices[picked]).value
		},
		/** Shows a value without calling `onpick`. */
		show(value: string) {
			const i = choices.findIndex((choice) => choice.value === value)
			if (i >= 0) set(i)
		},
	}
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
	select?: Host["select"]
}
