import { writeLocalStorage } from "@maple/ui/lib/local-storage"
import * as Num from "effect/Number"
import { writeClipboardText } from "@maple/ui/lib/clipboard"

const all = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector))
const status = document.getElementById("ds-status")
let timeout: number
let copiedIcon: HTMLElement | undefined
function announce(message: string, icon?: HTMLElement) {
	if (!status) return
	window.clearTimeout(timeout)
	copiedIcon?.removeAttribute("data-copied")
	copiedIcon = icon
	copiedIcon?.setAttribute("data-copied", "")
	status.textContent = message
	timeout = window.setTimeout(() => {
		copiedIcon?.removeAttribute("data-copied")
		status.textContent = ""
	}, 2200)
}

async function copy(value: string, label: string, icon?: HTMLElement) {
	if (await writeClipboardText(value)) announce(`Copied ${label}`, icon)
	else announce("Copy failed. Check clipboard permissions.")
}

// Let the browser resolve aliases and map wide-gamut colors to an sRGB pixel.
const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
function hex(color: string) {
	if (!context) return color
	context.fillStyle = color
	context.fillRect(0, 0, 1, 1)
	const rgb = context.getImageData(0, 0, 1, 1).data.slice(0, 3)
	return (
		"#" +
		Array.from(rgb, (channel) => channel.toString(16).padStart(2, "0"))
			.join("")
			.toUpperCase()
	)
}

const swatches = all("[data-token]")
function renderColors() {
	const format = document.querySelector<HTMLElement>("[data-format][aria-pressed=true]")?.dataset.format
	const styles = getComputedStyle(document.documentElement)
	for (const swatch of swatches) {
		const token = swatch.dataset.token
		const code = swatch.querySelector("code")
		if (!token || !code) continue
		const color = styles.getPropertyValue(token).trim()
		const value = format === "CSS" ? `var(${token})` : format === "HEX" ? hex(color) : color
		code.textContent = value
		swatch.title = `Copy ${token} as ${value}`
	}
}
renderColors()
for (const swatch of swatches) {
	swatch.addEventListener("click", () => {
		const value = swatch.querySelector("code")?.textContent
		if (value) void copy(value, value)
	})
}
for (const choice of all("[data-theme]")) {
	choice.ariaPressed = String(
		(choice.dataset.theme === "dark") === document.documentElement.classList.contains("dark"),
	)
}
for (const group of all(".ds-segment")) {
	const choices = group.querySelectorAll("button")
	for (const choice of choices) {
		choice.addEventListener("click", () => {
			for (const button of choices) button.ariaPressed = String(choice === button)
			if (choice.dataset.theme) {
				writeLocalStorage("maple.design.theme", choice.dataset.theme)
				document.documentElement.classList.toggle("dark", choice.dataset.theme === "dark")
			}
			renderColors()
		})
	}
}

const icons = all("[data-icon]")
const search = document.querySelector<HTMLInputElement>("#ds-search")
search?.addEventListener("input", () => {
	const query = search.value.toLowerCase().replace(/[\s_-]+/g, "")
	for (const icon of icons) icon.hidden = !icon.dataset.icon?.toLowerCase().includes(query)
	const empty = document.getElementById("ds-empty")
	if (empty) empty.hidden = icons.some((icon) => icon.hidden === false)
})
for (const icon of icons) {
	icon.addEventListener("click", () => {
		const svg = icon.querySelector("svg")
		if (svg && icon.dataset.icon)
			void copy(new XMLSerializer().serializeToString(svg), icon.dataset.icon, icon)
	})
}

document.getElementById("ds-play")?.addEventListener("click", () => {
	for (const dot of all(".ds-dot")) dot.style.left = dot.style.left === "100%" ? "0%" : "100%"
})
for (const button of all("[data-copy-example]")) {
	button.addEventListener("click", () => {
		const code = document.getElementById(button.dataset.copyExample ?? "")?.textContent
		if (code) void copy(code, "example code")
	})
}

// Copy the actual example sources and the settings needed to reproduce this preview.
document.querySelector("[data-copy-markdown]")?.addEventListener("click", () => {
	const source = document.querySelector<HTMLAnchorElement>("[data-kit-source]")
	const title = document.querySelector(".ds-title h1")?.textContent
	const description = document.querySelector(".ds-title p")?.textContent
	const settings = all(".ds-picker").map((picker) => {
		const name = picker.querySelector("label")?.textContent
		const value = picker.querySelector('[data-slot="select-value"]')?.textContent
		return `- ${name} — ${value}`
	})
	const notes = all(".ds-notes h2").map(
		(heading) => `## ${heading.textContent}\n\n${heading.nextElementSibling?.textContent}`,
	)
	const files = all(".ds-source-file").map((file) => {
		const name = file.querySelector("code")?.textContent
		const code = file.querySelector("pre")?.textContent
		return [`### ${name}`, "", "```ts", code, "```"].join("\n")
	})
	const markdown = [
		`# ${title}`,
		description,
		`[View source](${source?.href})`,
		...(settings.length > 0 ? ["## Preview settings", settings.join("\n")] : []),
		...notes,
		"## Example",
		...files,
	].join("\n\n")
	void copy(markdown, "Markdown")
})

const index = document.querySelector<HTMLElement>(".ds-index")
const current = index?.querySelector<HTMLElement>("[aria-current]")
const menu = document.querySelector<HTMLButtonElement>(".ds-menu")
const filter = document.querySelector<HTMLInputElement>(".ds-filter input")
const entries = all("#ds-links a")
const empty = document.querySelector<HTMLElement>("[data-empty-pages]")

function revealCurrent() {
	if (index && current && Num.sum(current.offsetTop, current.offsetHeight) > index.clientHeight)
		index.scrollTop = Num.subtract(current.offsetTop, Num.divideUnsafe(index.clientHeight, 2))
}
index?.setAttribute("data-ready", "")
revealCurrent()
const shortcut = document.querySelector<HTMLElement>("[data-filter-shortcut]")
if (shortcut && /Mac|iPhone|iPad/.test(navigator.platform)) shortcut.textContent = "Cmd K"

function filterPages() {
	const query = filter?.value.trim().toLowerCase() ?? ""
	for (const link of entries) link.hidden = !link.textContent.toLowerCase().includes(query)
	if (empty) empty.hidden = entries.some((link) => link.hidden === false)
	if (index) index.scrollTop = 0
}
filter?.addEventListener("input", filterPages)
filter?.addEventListener("keydown", (event) => {
	if (event.isComposing) return
	const first = entries.find((link) => link.hidden === false)
	if (event.key === "Enter" && filter.value.trim()) {
		event.preventDefault()
		first?.click()
	} else if (event.key === "ArrowDown" && first) {
		event.preventDefault()
		first.focus()
	}
})
menu?.addEventListener("click", () => {
	menu.ariaExpanded = String(menu.ariaExpanded !== "true")
	if (menu.ariaExpanded === "true") revealCurrent()
})
let returnFocus: HTMLElement | undefined
document.addEventListener("keydown", (event) => {
	if (event.defaultPrevented || event.isComposing || !filter || !menu) return
	if (
		(event.metaKey || event.ctrlKey) &&
		!event.altKey &&
		!event.shiftKey &&
		event.key.toLowerCase() === "k"
	) {
		if (document.querySelector('[aria-modal="true"], dialog[open]')) return
		event.preventDefault()
		if (document.activeElement instanceof HTMLElement && !index?.contains(document.activeElement))
			returnFocus = document.activeElement
		if (menu.offsetHeight > 0) menu.ariaExpanded = "true"
		filter.focus()
		filter.select()
		return
	}
	if (event.key !== "Escape") return
	if (
		menu.ariaExpanded === "true" ||
		document.activeElement === filter ||
		(filter.value !== "" && index?.contains(document.activeElement))
	) {
		event.preventDefault()
		filter.value = ""
		filterPages()
		revealCurrent()
		if (menu.ariaExpanded === "true") {
			menu.ariaExpanded = "false"
			menu.focus()
		} else if (returnFocus?.isConnected && returnFocus !== document.body) returnFocus.focus()
		else filter.blur()
		returnFocus = undefined
	}
})
document.addEventListener("click", (event) => {
	if (menu && event.target instanceof Node && !index?.contains(event.target)) menu.ariaExpanded = "false"
})
