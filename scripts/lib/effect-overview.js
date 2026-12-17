const workspace = (file) => file.split("/").slice(0, 2).join("/")
function svg(tag, attributes, parent = $("wheel")) {
	const node = document.createElementNS(parent.namespaceURI, tag)
	for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
	parent.append(node)
	return node
}

// Inlined into the offline report and the local dashboard. Use the same qualified
// IDs, direct dependency sets and source paths as the two detail views.
{
	const time = new Date(scannedAt)
	$("timestamp").textContent =
		"Scanned " + time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
	$("timestamp").title = time.toLocaleString()
	$("rescan").hidden = !served
	$("rescan").onclick = async () => {
		const action = $("rescan")
		action.disabled = true
		action.querySelector("span").textContent = "Scanning…"
		$("scan-error").hidden = true
		try {
			const response = await fetch("/rescan", { method: "POST" })
			if (!response.ok) throw new Error((await response.text()) || response.statusText)
			location.reload()
		} catch (error) {
			$("scan-error").textContent = "Showing the previous scan. " + error.message
			$("scan-error").hidden = false
			action.disabled = false
			action.querySelector("span").textContent = "Rescan"
		}
	}

	function openPath(node, key, query = "") {
		selectPath(node)
		showRows(key)
		$("scope-filter").value = query
		renderRows()
		showView("code")
		if (key !== "files") $("code-pages").scrollIntoView({ block: "nearest" })
	}
	function openService(s) {
		setExpanded(false)
		tab = "Reads"
		visit(s.id)
		showView("service")
	}
	for (const [label, count, key] of [
		["Repository files", repo.files, "files"],
		["Scanned files", files],
		["Effect keys", services.length, "keys"],
		["Dependencies", edges],
		["Service reads", repo.reads.length, "reads"],
		["Table writes", writes.length, "writes"],
		["Findings", findings.length, "issues"],
	]) {
		const stat = key ? button("", () => openPath(repo, key)) : element("div")
		stat.append(element("span", label), element("strong", format(count)))
		$("totals").append(stat)
	}

	const grouped = (items, identify) =>
		[...Map.groupBy(items, identify)].sort((a, b) =>
			b[1].length === a[1].length ? a[0].localeCompare(b[0]) : b[1].length - a[1].length,
		)
	function ranking(id, entries) {
		if (!entries.length) $(id).append(element("p", "No results in this scan.", "muted"))
		for (const [name, count, action, title] of entries.slice(0, 6)) {
			const row = button("", action, "rank")
			row.title = title || name
			const bar = element("span", "", "track")
			const fill = element("span")
			fill.style.width = (100 * count) / entries[0][1] + "%"
			bar.append(fill)
			row.append(element("span", name), bar, element("code", format(count)))
			$(id).append(row)
		}
	}
	ranking(
		"workspace-reads",
		grouped(repo.reads, (r) => workspace(r.file)).map(([name, reads]) => [
			name,
			reads.length,
			() => openPath(paths.get(name), "reads"),
		]),
	)
	ranking(
		"implementations",
		services
			.filter((s) => s.largest)
			.sort((a, b) => b.largest.lines - a.largest.lines)
			.map((s) => [s.name, s.largest.lines, () => openService(s), locationOf(s.largest)]),
	)
	const sharedByTable = new Map(graphIndex.sharedTables.map((t) => [t.table, t]))
	ranking(
		"tables",
		grouped(writes, (w) => w.table).map(([name, sites]) => {
			const shared = sharedByTable.get(name)
			const label = shared ? `${name} (${shared.writerCount}w)` : name
			const title = shared
				? `${name} · ${shared.writerCount} service writers (${shared.classification})`
				: name
			return [label, sites.length, () => openPath(repo, "writes", "table:" + name), title]
		}),
	)

	const wheel = $("wheel")
	const area = $("area")
	const query = $("query")
	const palette = [
		"#7262dc",
		"#1688be",
		"#009884",
		"#de7b36",
		"#ca5581",
		"#526cca",
		"#42a7ae",
		"#a061c4",
		"#bc8e24",
		"#548e50",
		"#d56158",
		"#5a86a4",
	]
	const groupOf = new Map()
	const ticks = new Map()
	const curves = []
	let groupsBySize,
		matches,
		sort = "in",
		ascending = false
	const point = (angle, radius) => [Math.cos(angle) * radius, Math.sin(angle) * radius]
	const coordinates = (angle, radius) => point(angle, radius).join(",")
	const turn = Math.PI * 2
	// Split the large backend workspace by service folder. Pool the small domains
	// only in this view so every key still has a tick and a searchable row.
	function regroup() {
		const domains = $("grouping").value === "domain"
		const domain = (s) => (domains ? s.domain : workspace(s.file))
		const counts = Map.groupBy(services, domain)
		groupsBySize = grouped(services, (s) => {
			const path = domain(s)
			if (!domains || counts.get(path).length >= 6) return path
			const family = path.split("/")[0]
			return family === "lib" ? "Libraries" : "Other " + (family === "backend" ? "services" : family)
		}).map(([name, keys], i) => {
			const group = { name, keys, color: palette[i % palette.length] }
			for (const s of keys) groupOf.set(s, group)
			return group
		})
		area.replaceChildren(new Option(domains ? "All domains" : "All workspaces", ""))
		for (const { name } of groupsBySize.toSorted((a, b) => a.name.localeCompare(b.name)))
			area.append(new Option(name, name))
		drawWheel()
		buildIndex()
	}

	function drawWheel() {
		wheel.replaceChildren()
		curves.length = 0
		ticks.clear()
		const lines = svg("g", { fill: "none", "pointer-events": "none" })
		// Distribute short labels around the rim instead of stacking them at one pole.
		const order = [...groupsBySize]
		for (let i = 1; i < order.length; i += 2) order.splice(i, 0, order.pop())
		const workspaces = $("grouping").value === "workspace"
		const gap = Math.min(workspaces ? 0.095 : 0.026, 2.5 / order.length)
		const step = (turn - gap * groupsBySize.length) / services.length
		let angle = workspaces ? (Math.PI - step * order[0].keys.length - gap) / 2 : -Math.PI / 2
		for (const group of order) {
			const start = angle + gap / 2
			const end = start + step * group.keys.length
			group.angle = (start + end) / 2
			const layer = svg("g", { color: group.color })
			group.layer = layer
			svg(
				"path",
				{
					d: `M${coordinates(start, 228)} A228,228 0 ${end - start > Math.PI ? 1 : 0} 1 ${coordinates(end, 228)}`,
					fill: "none",
					stroke: "currentColor",
					"stroke-width": 6,
				},
				layer,
			)
			for (const [i, s] of group.keys.entries()) {
				const a = start + (i + 0.5) * step
				const tick = svg(
					"path",
					{
						d: `M${coordinates(a, 207)} L${coordinates(a, 222)}`,
						stroke: "currentColor",
						"stroke-width": Math.min(10, step * 165),
						class: "tick",
					},
					layer,
				)
				tick.onpointerenter = () => highlight(s)
				tick.onpointerleave = () => highlight()
				tick.onclick = () => openService(s)
				ticks.set(s, { tick, angle: a })
			}
			angle = end + gap / 2
		}
		for (const from of services) {
			for (const id of from.dependencies.keys()) {
				const to = byId.get(id)
				const a = ticks.get(from).angle
				const b = ticks.get(to).angle
				const source = groupOf.get(from)
				const target = groupOf.get(to)
				// Bring nearby dependencies just inside the rim. Pull cross-group
				// links through the center to make shared hubs visible.
				const radius = source === target ? 158 : 86
				const link = svg(
					"path",
					{
						d: `M${coordinates(a, 205)} C${coordinates(a, radius)} ${coordinates(b, radius)} ${coordinates(b, 205)}`,
						stroke: source.color,
					},
					lines,
				)
				curves.push({ from, to, link })
			}
		}
		// Keep labels at least one line apart on either side of the circle.
		for (const sign of [-1, 1]) {
			const side = groupsBySize
				.filter((g) => Math.sign(Math.cos(g.angle)) === sign)
				.sort((a, b) => Math.sin(a.angle) - Math.sin(b.angle))
			let prev = -275
			const space = Math.min(24, 510 / side.length)
			for (const [i, group] of side.entries()) {
				const [x, y] = point(group.angle, 236)
				const top = Math.min(255 - space * (side.length - i - 1), Math.max(prev + space, y * 1.07))
				prev = top
				const left = sign * (Math.max(Math.abs(x), Math.sqrt(Math.max(0, 236 ** 2 - top ** 2))) + 22)
				const label = svg(
					"g",
					{
						role: "button",
						tabindex: 0,
						class: "group-label",
						"aria-label": group.name + ", " + group.keys.length + " keys",
					},
					group.layer,
				)
				svg("path", { d: `M${x},${y} L${left - sign * 6},${top}`, stroke: "currentColor" }, label)
				const text = svg(
					"text",
					{
						x: left,
						y: top + 4,
						"text-anchor": sign === 1 ? "start" : "end",
					},
					label,
				)
				const name = group.name.replace(/^backend\//, "").replace(/^packages\/(.{10,})$/, "pkg/$1")
				text.textContent = (name.length > 19 ? name.slice(0, 18) + "…" : name) + " "
				svg("tspan", {}, text).textContent = group.keys.length
				svg("title", {}, label).textContent = group.name
				label.onpointerenter = label.onfocus = () => highlight(undefined, group)
				label.onpointerleave = label.onblur = () => highlight()
				label.onclick = () => {
					area.value = area.value === group.name ? "" : group.name
					query.value = ""
					setExpanded(false)
					buildIndex()
				}
				label.onkeydown = (event) => {
					if (event.key === "Enter" || event.key === " ") {
						event.preventDefault()
						label.onclick()
					}
				}
			}
		}
	}

	function highlight(service, group) {
		const focused = service ? new Set([service]) : group ? new Set(group.keys) : matches
		const active = focused.size !== services.length
		for (const [s, { tick }] of ticks) tick.style.opacity = focused.has(s) ? 1 : 0.16
		for (const g of groupsBySize) g.layer.classList.toggle("dim", !g.keys.some((s) => focused.has(s)))
		for (const { from, to, link } of curves) {
			const incoming = focused.has(to)
			const outgoing = focused.has(from)
			link.style.opacity = !active ? 0.22 : incoming || outgoing ? 0.76 : 0.025
			link.style.strokeWidth = active && (incoming || outgoing) ? 1.6 : 1
			link.style.stroke =
				active && incoming !== outgoing
					? outgoing
						? "var(--violet)"
						: "var(--teal)"
					: groupOf.get(from).color
		}
		$("flow").hidden = active
		$("directions").hidden = !active
		$("hint").hidden = !service
		if (service)
			$("hint").textContent =
				`${service.name} · ${service.callers.size} callers · ${service.dependencies.size} dependencies`
	}

	function buildIndex() {
		const term = query.value.trim().toLowerCase()
		const filtered = services.filter(
			(s) =>
				(!area.value || groupOf.get(s).name === area.value) &&
				(!term || [s.id, s.key, s.name].some((v) => v.toLowerCase().includes(term))),
		)
		matches = new Set(filtered)
		$("clear").hidden = !area.value && !query.value
		$("count").textContent = format(filtered.length)
		for (const b of $("sort").children)
			b.dataset.direction = sort !== b.dataset.field ? "" : ascending ? " ↑" : " ↓"
		const metric = sort === "in" ? "callers" : "dependencies"
		filtered.sort((a, b) => {
			const name = a.name.localeCompare(b.name)
			const delta = sort === "name" ? name : a[metric].size - b[metric].size
			return (ascending ? delta : -delta) || name
		})
		const list = $("index")
		list.replaceChildren()
		list.scrollTop = 0
		if (!filtered.length)
			list.append(element("p", "No matching keys. Try clearing the filters.", "muted"))
		for (const s of filtered) {
			const row = button("", () => openService(s), "index-row")
			const name = element("span", s.name)
			name.append(element("small", groupOf.get(s).name))
			row.style.setProperty("--color", groupOf.get(s).color)
			row.title = locationOf(s)
			row.onpointerenter = row.onfocus = () => highlight(s)
			row.onpointerleave = row.onblur = () => highlight()
			row.append(name, element("code", s.callers.size), element("code", s.dependencies.size))
			list.append(row)
		}
		highlight()
	}
	function setExpanded(state) {
		$("network").classList.toggle("expanded", state)
		const canvas = $("canvas")
		canvas.scrollLeft = state ? (canvas.scrollWidth - canvas.clientWidth) / 2 : 0
		$("expand").setAttribute("aria-pressed", state)
		$("expand").title = state ? "Collapse map" : "Expand map"
		$("expand").setAttribute("aria-label", $("expand").title)
	}
	$("expand").onclick = () => setExpanded(!$("network").classList.contains("expanded"))
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape") setExpanded(false)
	})
	for (const b of $("sort").children)
		b.onclick = () => {
			const field = b.dataset.field
			ascending = field === sort ? !ascending : field === "name"
			sort = field
			buildIndex()
		}
	$("clear").onclick = () => {
		query.value = area.value = ""
		buildIndex()
	}
	area.onchange = query.oninput = buildIndex
	$("grouping").onchange = regroup
	regroup()
}
