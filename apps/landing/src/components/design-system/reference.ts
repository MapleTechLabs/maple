import { writeLocalStorage } from "@maple/ui/lib/local-storage"
import * as Num from "effect/Number"
import { writeClipboardText } from "@maple/ui/lib/clipboard"

const all = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector))
const status = document.getElementById("ds-status")
let timeout: number
function announce(message: string) {
	if (!status) return
	window.clearTimeout(timeout)
	status.textContent = message
	timeout = window.setTimeout(() => {
		status.textContent = ""
	}, 2200)
}

async function copy(value: string, label: string) {
	announce(
		(await writeClipboardText(value)) ? `Copied ${label}` : "Copy failed. Check clipboard permissions.",
	)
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
		if (svg && icon.dataset.icon) void copy(new XMLSerializer().serializeToString(svg), icon.dataset.icon)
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
filter?.addEventListener("input", () => {
	const query = filter.value.trim().toLowerCase()
	for (const link of entries) link.hidden = !link.textContent.toLowerCase().includes(query)
	if (empty) empty.hidden = entries.some((link) => link.hidden === false)
	if (index) index.scrollTop = 0
})
menu?.addEventListener("click", () => {
	menu.ariaExpanded = String(menu.ariaExpanded !== "true")
	if (menu.ariaExpanded === "true") revealCurrent()
})
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape" && menu?.ariaExpanded === "true") {
		menu.ariaExpanded = "false"
		menu.focus()
	}
})
document.addEventListener("click", (event) => {
	if (menu && event.target instanceof Node && !index?.contains(event.target)) menu.ariaExpanded = "false"
})

const sort = document.getElementById("ds-sort")
sort?.addEventListener("click", () => {
	const header = sort.closest("th")
	const body = sort.closest("table")?.tBodies.item(0)
	if (!header || !body) return
	const descending = header.ariaSort !== "descending"
	header.ariaSort = descending ? "descending" : "ascending"
	const rows = Array.from(body.rows).sort((a, b) =>
		Num.subtract(Number(a.dataset.duration), Number(b.dataset.duration)),
	)
	body.append(...(descending ? rows.reverse() : rows))
})

const container = document.querySelector<HTMLElement>('#table [data-slot="table-container"]')
for (const control of document.querySelectorAll<HTMLSelectElement>("[data-table-option]")) {
	control.addEventListener("change", () => {
		const option = control.dataset.tableOption
		if (container && (option === "variant" || option === "size"))
			container.dataset[option] = control.value
	})
}
