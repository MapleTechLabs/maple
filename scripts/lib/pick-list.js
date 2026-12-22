// <pick-list>: the report's dropdown. It holds <option> children and reads like a select from
// script (value, options, disabled, input and change events), but draws its own list.
{
	const shadow = `<style>
		:host { display: inline-flex; align-items: center; justify-content: space-between; gap: 8px; cursor: pointer; user-select: none; white-space: nowrap }
		:host([hidden]) { display: none }
		:host([aria-disabled="true"]) { opacity: 0.4; cursor: default }
		:host(:focus-visible) { outline: 2px solid var(--violet); outline-offset: 1px }
		#text { overflow: hidden; text-overflow: ellipsis }
		#list { position: fixed; inset: auto; margin: 0; padding: 4px; overflow: auto; max-height: 280px; max-width: calc(100vw - 16px); color: var(--ink); background: var(--paper); border: 1px solid var(--line); border-radius: 8px; box-shadow: 0 6px 20px #0003 }
		::slotted(option) { display: block; padding: 5px 8px; border-radius: 4px; font: inherit; color: inherit }
		::slotted(option[aria-selected="true"]) { font-weight: 600 }
		::slotted(option[data-active]) { background: var(--soft) }
		::slotted(option:disabled) { opacity: 0.4 }
	</style><span id="text"></span><span aria-hidden="true">⌄</span><div id="list" role="listbox" popover="manual"><slot></slot></div>`
	let serial = 0

	class PickList extends HTMLElement {
		#picked
		#active
		#text
		#list
		constructor() {
			super()
			const root = this.attachShadow({ mode: "open" })
			root.innerHTML = shadow
			this.#text = root.getElementById("text")
			this.#list = root.getElementById("list")
			root.querySelector("slot").onslotchange = () => this.#draw()
			this.addEventListener("click", (event) => {
				const option = event.target.closest("option")
				if (option) this.#pick(option)
				else if (this.#open) this.#close()
				else this.#show()
			})
			this.addEventListener("pointermove", (event) => {
				const option = event.target.closest("option")
				if (option && !option.disabled) this.#highlight(option)
			})
			this.addEventListener("keydown", (event) => this.#key(event))
			this.addEventListener("blur", () => this.#close())
		}
		connectedCallback() {
			this.setAttribute("role", "combobox")
			this.setAttribute("aria-haspopup", "listbox")
			this.setAttribute("aria-expanded", "false")
			this.tabIndex = this.disabled ? -1 : 0
			this.#draw()
		}
		get options() {
			return [...this.querySelectorAll("option")]
		}
		get value() {
			return this.#selected?.value ?? ""
		}
		set value(value) {
			this.#picked = this.options.find((option) => option.value === value)
			this.#draw()
		}
		get disabled() {
			return this.getAttribute("aria-disabled") === "true"
		}
		set disabled(disabled) {
			this.setAttribute("aria-disabled", String(disabled))
			this.tabIndex = disabled ? -1 : 0
			if (disabled) this.#close()
		}
		// Like a select, it falls back to the first option once the picked one is gone.
		get #selected() {
			return this.#picked?.parentNode === this ? this.#picked : this.options[0]
		}
		get #open() {
			return this.#list.matches(":popover-open")
		}
		#draw() {
			const selected = this.#selected
			for (const option of this.options) {
				option.id ||= "pick-option-" + ++serial
				option.setAttribute("role", "option")
				option.setAttribute("aria-selected", String(option === selected))
				option.setAttribute("aria-disabled", String(option.disabled))
			}
			this.#text.textContent = selected?.label ?? ""
		}
		#highlight(option) {
			this.#active?.removeAttribute("data-active")
			this.#active = option
			option.setAttribute("data-active", "")
			this.setAttribute("aria-activedescendant", option.id)
		}
		#move(option) {
			if (!option) return
			this.#highlight(option)
			option.scrollIntoView({ block: "nearest" })
		}
		#show() {
			if (this.disabled || !this.#selected) return
			this.#draw()
			this.#list.showPopover()
			this.setAttribute("aria-expanded", "true")
			const box = this.getBoundingClientRect()
			const list = this.#list
			list.style.minWidth = box.width + "px"
			const below = innerHeight - box.bottom - 12
			const above = box.top - 12
			const up = list.offsetHeight > below && above > below
			list.style.maxHeight = Math.min(280, up ? above : below) + "px"
			list.style.top = (up ? box.top - list.offsetHeight - 4 : box.bottom + 4) + "px"
			list.style.left = Math.max(8, Math.min(box.left, innerWidth - list.offsetWidth - 8)) + "px"
			this.#move(this.#selected)
		}
		#close() {
			if (!this.#open) return
			this.#list.hidePopover()
			this.setAttribute("aria-expanded", "false")
			this.removeAttribute("aria-activedescendant")
		}
		#pick(option) {
			if (!option || option.disabled) return
			this.#close()
			if (option === this.#selected) return
			this.#picked = option
			this.#draw()
			this.dispatchEvent(new Event("input", { bubbles: true }))
			this.dispatchEvent(new Event("change", { bubbles: true }))
		}
		#key(event) {
			const { key } = event
			if (this.disabled || event.ctrlKey || event.metaKey || event.altKey) return
			if (!this.#open) {
				if (!["ArrowDown", "ArrowUp", "Enter", " "].includes(key)) return
				event.preventDefault()
				return this.#show()
			}
			const options = this.options.filter((option) => !option.disabled)
			const at = options.indexOf(this.#active)
			if (key === "ArrowDown") this.#move(options[Math.min(options.length - 1, at + 1)])
			else if (key === "ArrowUp") this.#move(options[Math.max(0, at - 1)])
			else if (key === "Home") this.#move(options[0])
			else if (key === "End") this.#move(options.at(-1))
			else if (key === "Enter" || key === " ") this.#pick(this.#active)
			else if (key === "Tab") {
				// The highlighted option is kept, and focus moves on.
				this.#pick(this.#active)
				return
			} else if (key === "Escape") this.#close()
			else if (key.length === 1) {
				// A letter goes to the next option that starts with it.
				const after = [...options.slice(at + 1), ...options.slice(0, at + 1)]
				this.#move(after.find((option) => option.label.toLowerCase().startsWith(key.toLowerCase())))
			} else return
			event.preventDefault()
			// The page has its own Escape shortcut.
			event.stopPropagation()
		}
	}
	customElements.define("pick-list", PickList)
}
