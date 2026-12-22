// Suggestions under a text input: the items that contain what is typed. Picking one fills the input
// and calls `onpick`. The input keeps focus; Enter with nothing highlighted is left to its form.
// oxlint-disable-next-line no-unused-vars -- effect-audit.html, which this is embedded in, calls it.
function suggest(input, list, items, onpick) {
	const LIMIT = 50
	let active = -1
	const isOpen = () => list.matches(":popover-open")
	const highlight = (index) => {
		list.children[active]?.removeAttribute("data-active")
		active = index
		const option = list.children[index]
		option?.setAttribute("data-active", "")
		if (option) input.setAttribute("aria-activedescendant", option.id)
		else input.removeAttribute("aria-activedescendant")
	}
	const close = () => {
		if (isOpen()) list.hidePopover()
		input.setAttribute("aria-expanded", "false")
		highlight(-1)
	}
	const pick = (value) => {
		input.value = value
		input.setCustomValidity("")
		close()
		onpick()
	}
	const update = () => {
		const term = input.value.trim().toLowerCase()
		const matches = items
			.filter(({ value, note }) => (value + "\n" + note).toLowerCase().includes(term))
			.slice(0, LIMIT)
		if (matches.length === 0) return close()
		list.replaceChildren(
			...matches.map(({ value, note }, index) => {
				const option = document.createElement("div")
				option.id = list.id + "-" + index
				option.setAttribute("role", "option")
				option.setAttribute("aria-selected", "false")
				const small = document.createElement("small")
				small.textContent = note
				option.append(value, small)
				option.onpointermove = () => highlight(index)
				option.onclick = () => pick(value)
				return option
			}),
		)
		if (!isOpen()) list.showPopover()
		input.setAttribute("aria-expanded", "true")
		highlight(-1)
		const box = input.getBoundingClientRect()
		const width = Math.min(Math.max(box.width, 280), innerWidth - 16)
		list.style.width = width + "px"
		list.style.top = box.bottom + 4 + "px"
		list.style.left = Math.max(8, Math.min(box.left, innerWidth - width - 8)) + "px"
	}
	input.addEventListener("input", update)
	input.addEventListener("click", update)
	input.addEventListener("blur", close)
	// A press in the list must not take focus from the input, because losing it closes the list.
	list.addEventListener("mousedown", (event) => event.preventDefault())
	input.addEventListener("keydown", (event) => {
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault()
			if (!isOpen()) return update()
			const step = event.key === "ArrowDown" ? 1 : -1
			highlight(Math.max(0, Math.min(list.childElementCount - 1, active + step)))
			list.children[active].scrollIntoView({ block: "nearest" })
		} else if (event.key === "Enter" && active >= 0) {
			event.preventDefault()
			list.children[active].click()
		} else if (event.key === "Escape" && isOpen()) {
			event.preventDefault()
			event.stopPropagation()
			close()
		} else if (event.key === "Enter") close()
	})
}
