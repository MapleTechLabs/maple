// Follows the visitor's colour scheme; the shared tokens key their dark theme off `.dark`.
;(() => {
	const query = window.matchMedia("(prefers-color-scheme: dark)")
	const apply = () => document.documentElement.classList.toggle("dark", query.matches)
	apply()
	query.addEventListener("change", apply)
})()
