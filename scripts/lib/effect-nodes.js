// The review filters select callers. Include the other end of every visible
// edge, even if it is outside the chosen domain or below the size threshold.
{
	const graph = $("connections")
	const lens = $("lens")
	const from = $("from-domain")
	const to = $("to-domain")
	const search = $("node-search")
	const body = $("review-body")
	const { outgoing, incoming } = graphIndex
	const lines = (s) => s.largest?.lines || 0
	const outside = (s) => (outgoing.get(s) || []).filter((e) => e.cross)
	const destinations = (s) =>
		new Set(
			outside(s)
				.map((e) => e.target.domain)
				.filter((name) => !to.value || to.value === name),
		)
	const classificationMeta = {
		"repository-violation": ["Repository violation", "issue"],
		"cross-domain-review": ["Cross-domain review", "cross"],
		"same-domain-review": ["Same-domain review", "review"],
	}
	from.append(new Option("All callers", ""))
	to.append(new Option("All destinations", ""))
	for (const name of [...new Set(services.map((s) => s.domain))].sort((a, b) => a.localeCompare(b))) {
		from.append(new Option(name, name))
		to.append(new Option(name, name))
	}

	const modes = {
		split: [
			"Split review",
			"Review the largest implementation and direct dependencies. The audit flags implementations at 1,000 lines or 10 direct dependencies. These filters only change this view.",
		],
		cross: [
			"Across domains",
			"Ranked by the number of other domains each service reaches. Solid lines show direct reads. Dashed lines show dependencies supplied through layers.",
		],
		issues: [
			"Audit findings",
			"These services have strict guardrail findings from the CLI. Select a service to see the rule, source location and dependency context.",
		],
		writes: [
			"Shared table writes",
			"Arrows point from each service to the tables it writes. Select a square to isolate one table, or a circle to inspect a service. Audit findings flag repository violations.",
		],
		all: [
			"All services",
			"Each node is an Effect key. Solid lines show direct reads. Dashed lines show dependencies supplied through layers. Drag to pan and scroll to zoom.",
		],
	}
	let results, visible, connections, activeSharedTables, pinned
	let scale = 1,
		dx = 0,
		dy = 0
	function update() {
		const mode = lens.value
		search.placeholder =
			mode === "writes" ? "Filter tables, writers or paths…" : "Filter callers or paths…"
		$("limits").hidden = mode !== "split"
		to.hidden = mode !== "cross"
		const selection = queryGraph(graphIndex, {
			mode,
			from: from.value,
			to: to.value,
			search: search.value,
			minDeps: Math.max(1, $("min-deps").valueAsNumber || 8),
			minLines: Math.max(1, $("min-lines").valueAsNumber || 900),
		})
		results = selection.results
		connections = selection.connections
		activeSharedTables = selection.sharedTables || []
		pinned = undefined
		list()
		drawNodes(new Set(results))
		$("node-empty").textContent =
			mode === "issues" && !findings.length
				? "No audit findings in this scan."
				: mode === "writes" && !graphIndex.sharedTables.length
					? "No multi-writer tables in this scan."
					: "No matches. Change the filters or choose All services."
	}
	function drawNodes(roots) {
		$("node-tip").hidden = true
		const writes = lens.value === "writes" && (!pinned || Boolean(pinned.table))
		$("write-legend").hidden = !writes
		$("dependency-legend").hidden = writes
		graph.setAttribute(
			"aria-label",
			writes ? "Services writing shared tables" : "Caller to dependency graph",
		)
		// Shared storage is a relationship with a table. It says nothing about calls between writers.
		if (writes) {
			connections = activeSharedTables.flatMap((target) =>
				target.writers.map((writer) => ({
					source: byId.get(writer.serviceId),
					target,
					kind: "write",
				})),
			)
		}
		const included = new Set([...roots, ...connections.flatMap((e) => [e.source, e.target])])
		visible = new Map(
			[...included].map((s, i) => {
				const r = s.table ? 10 : 5 + Math.sqrt(s.dependencies.size) * 3
				const angle = i * 2.4
				const distance = Math.sqrt(i) * 45
				return [
					s,
					{
						s,
						r,
						primary: roots.has(s),
						x: Math.cos(angle) * distance,
						y: Math.sin(angle) * distance,
					},
				]
			}),
		)
		const layerCount = connections.filter((e) => e.kind === "layer-provision").length
		const linkSummary =
			`${connections.length} ${connections.length === 1 ? "link" : "links"}` +
			(layerCount ? ` (${layerCount} layer)` : "")
		$("node-count").textContent =
			(pinned ? "Neighborhood · " : "") +
			`${visible.size} ${visible.size === 1 ? "node" : "nodes"} · ${linkSummary}`
		$("node-empty").hidden = visible.size > 0
		layout()
		fit()
	}

	function serviceSummary(s) {
		if (s.table) return s.writerCount + " writers · " + s.domains.join(", ")
		const parts = [
			s.dependencies.size +
				" deps" +
				(s.provisionOnlyDependencies.size ? ` (+${s.provisionOnlyDependencies.size} layer)` : ""),
			lines(s) ? format(lines(s)) + " lines" : "No factory",
			outside(s).length + " cross-domain",
		]
		if (s.writes.length) parts.push(`${s.writes.length} ${s.writes.length === 1 ? "write" : "writes"}`)
		return parts.join(" · ")
	}
	function formatWriteLocation(w) {
		const op = (w.source === "raw-sql" ? "raw SQL " : "") + w.operation
		const helper = w.helper
			? ` · via ${w.helper}${w.callChain?.length ? ` (${w.callChain.map(locationOf).join(" → ")})` : ""}`
			: ""
		return `${op} · ${locationOf(w)}${helper}`
	}
	function row(s, action) {
		const b = button("", action)
		b.append(element("strong", s.name), element("small", s.domain))
		b.onpointerenter = b.onfocus = () => highlight(s)
		b.onpointerleave = b.onblur = () => highlight(pinned)
		body.append(b)
		return b
	}
	function appendLimitationsNote() {
		if (!limitations) return
		const parts = [
			`Helper calls tracked up to ${limitations.helperWriteMaxDepth} levels`,
			limitations.unattributedWrites
				? `${limitations.unattributedWrites} writes without a known owner`
				: "0 unattributed writes",
		]
		body.append(element("p", parts.join(" · ") + ".", "limitation-note"))
	}
	function list() {
		const [title, help] = modes[lens.value]
		$("review-title").textContent =
			pinned?.table ||
			title + " · " + (lens.value === "writes" ? activeSharedTables.length : results.length)
		$("unpin").hidden = !pinned
		body.replaceChildren(element("p", help, "muted"))
		if (lens.value === "writes" && activeSharedTables.length) {
			for (const t of activeSharedTables) {
				const [label, cls] = classificationMeta[t.classification] || [t.classification, "review"]
				const head = pinned
					? element("div", "", "shared-head")
					: button("", () => select(t), "shared-head")
				head.onpointerenter = head.onfocus = () => highlight(t)
				head.onpointerleave = head.onblur = () => highlight(pinned)
				const heading = element("strong", t.table)
				heading.append(element("span", label, "badge " + cls))
				head.append(heading, element("small", `${t.writerCount} writers · ${t.domains.join(", ")}`))
				body.append(head)
				for (const writer of t.writers) {
					const target = byId.get(writer.serviceId)
					if (!target) continue
					const b = row(target, () => select(target))
					const first = writer.writes[0]
					if (first) {
						const more = writer.writes.length > 1 ? ` (+${writer.writes.length - 1} more)` : ""
						b.append(element("code", formatWriteLocation(first) + more))
					}
				}
			}
			appendLimitationsNote()
			body.scrollTop = 0
			return
		}
		for (const s of results) {
			const b = row(s, () => select(s))
			if (lens.value === "cross") {
				const targets = [...destinations(s)]
				b.append(element("small", "→ " + targets.join(", "), "cross"))
			} else b.append(element("small", serviceSummary(s)))
			if (s.issues.length) b.append(element("small", s.issues[0].message, "issue"))
			else if (s.sharedTables.length) {
				const top = s.sharedTables[0]
				const [label, cls] = classificationMeta[top.classification] || [top.classification, "review"]
				b.append(
					element(
						"small",
						`${label}: ${top.table} (${top.writerCount} writers)` +
							(s.sharedTables.length > 1 ? ` +${s.sharedTables.length - 1} more` : ""),
						cls,
					),
				)
			}
		}
		appendLimitationsNote()
		body.scrollTop = 0
	}
	function inspect(s, site) {
		tab = site?.operation ? "Writes" : "Reads"
		visit(s.id, site)
		showView("service")
	}
	function renderLinkRow(link, other) {
		const neighbor = link[other]
		const b = row(neighbor, () => select(neighbor))
		if (link.cross) b.querySelector("small").className = "cross"
		if (link.sites.length) {
			const first = link.sites[0]
			const more = link.sites.length > 1 ? ` (+${link.sites.length - 1})` : ""
			b.append(element("code", first.via + " · " + locationOf(first) + more))
		}
		if (link.provisionSites.length) {
			const first = link.provisionSites[0]
			const more = link.provisionSites.length > 1 ? ` (+${link.provisionSites.length - 1})` : ""
			const prefix = link.sites.length ? "+ " : ""
			b.append(element("code", prefix + first.via + " · " + locationOf(first) + more, "provision-note"))
		}
	}
	function select(s) {
		if (!s) return update()
		pinned = s
		if (s.table) {
			activeSharedTables = [s]
			list()
			drawNodes(new Set([s]))
			return
		}
		$("unpin").hidden = false
		connections = queryGraph(graphIndex, { focus: s.id }).connections
		drawNodes(new Set([s]))

		$("review-title").textContent = s.name
		const source = button("Open service graph →", () => inspect(s, s.largest || s), "open-source")
		source.append(element("code", locationOf(s.largest || s)))
		body.replaceChildren(element("p", s.domain + " · " + serviceSummary(s)), source)
		for (const f of s.issues) {
			const b = button(f.message, () => inspect(s, f), "issue")
			b.append(element("code", locationOf(f)))
			body.append(b)
		}
		const sortLinks = (items) => items.toSorted((a, b) => Number(b.cross) - Number(a.cross))
		const directOut = sortLinks((outgoing.get(s) || []).filter((l) => l.kind !== "layer-provision"))
		const layerOut = sortLinks((outgoing.get(s) || []).filter((l) => l.kind === "layer-provision"))
		const directIn = sortLinks((incoming.get(s) || []).filter((l) => l.kind !== "layer-provision"))
		const layerIn = sortLinks((incoming.get(s) || []).filter((l) => l.kind === "layer-provision"))

		for (const [label, items, other] of [
			["Depends on", directOut, "target"],
			["Used by", directIn, "source"],
		]) {
			body.append(element("h3", label + " · " + items.length))
			for (const link of items) renderLinkRow(link, other)
		}
		if (layerOut.length) {
			body.append(element("h3", "Layer-provisioned · " + layerOut.length))
			body.append(
				element(
					"p",
					"Provision evidence from Layer composition — excluded from split counts.",
					"muted",
				),
			)
			for (const link of layerOut) renderLinkRow(link, "target")
		}
		if (layerIn.length) {
			body.append(element("h3", "Provisioned by · " + layerIn.length))
			for (const link of layerIn) renderLinkRow(link, "source")
		}
		if (s.sharedTables.length) {
			body.append(element("h3", "Shared tables · " + s.sharedTables.length))
			for (const t of s.sharedTables) {
				const [label, cls] = classificationMeta[t.classification] || [t.classification, "review"]
				const head = element("div", "", "shared-head")
				const heading = element("strong", t.table)
				heading.append(element("span", label, "badge " + cls))
				head.append(heading, element("small", `${t.writerCount} writers · ${t.domains.join(", ")}`))
				body.append(head)
				for (const writer of t.writers) {
					if (writer.serviceId === s.id) continue
					const other = byId.get(writer.serviceId)
					if (!other) continue
					const b = row(other, () => select(other))
					const first = writer.writes[0]
					if (first) {
						const more = writer.writes.length > 1 ? ` (+${writer.writes.length - 1} more)` : ""
						b.append(element("code", formatWriteLocation(first) + more))
					}
				}
			}
		}
		if (s.writes.length) {
			body.append(element("h3", "Table writes · " + s.writes.length))
			for (const w of s.writes) {
				const b = button("", () => inspect(s, w))
				const head = element(
					"strong",
					(w.source === "raw-sql" ? "raw SQL " : "") + w.operation + " · " + w.table,
				)
				b.append(head, element("code", locationOf(w)))
				if (w.helper) {
					const chain = w.callChain?.length ? ` (${w.callChain.map(locationOf).join(" → ")})` : ""
					b.append(element("small", "via " + w.helper + chain))
				}
				body.append(b)
			}
		}
		body.scrollTop = 0
	}
	$("unpin").onclick = () => select()
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && pinned && !$("nodes").hidden) select()
	})

	// Settle the deterministic spring layout once per graph, before interaction.
	function layout() {
		const points = [...visible.values()]
		if (pinned && points.length <= 20) {
			// A stable ring keeps the selected key and all its direct links readable.
			for (const [i, a] of points.slice(1).entries()) {
				const angle = (Math.PI * 2 * i) / (points.length - 1)
				a.x = 170 * Math.cos(angle)
				a.y = 115 * Math.sin(angle)
			}
			return
		}
		for (let iteration = 0; iteration < 110; iteration++) {
			const heat = 1 - iteration / 110
			for (const a of points) {
				a.vx = -a.x * 0.012
				a.vy = -a.y * 0.021
			}
			for (let i = 0; i < points.length; i++) {
				const a = points[i]
				for (let j = 0; j < i; j++) {
					const b = points[j]
					const x = a.x - b.x,
						y = a.y - b.y
					const strength = 135 / Math.max(4, x * x + y * y)
					a.vx += strength * x
					a.vy += strength * y
					b.vx -= strength * x
					b.vy -= strength * y
				}
			}
			for (const { source, target } of connections) {
				const a = visible.get(source),
					b = visible.get(target)
				const x = a.x - b.x,
					y = a.y - b.y
				const pull = 0.07 * (1 - 68 / Math.max(1, Math.hypot(x, y)))
				a.vx -= pull * x
				a.vy -= pull * y
				b.vx += pull * x
				b.vy += pull * y
			}
			for (const a of points) {
				const step = Math.min(1, 16 / Math.max(1, Math.hypot(a.vx, a.vy))) * heat
				a.x += step * a.vx
				a.y += step * a.vy
			}
		}
	}

	function fit() {
		const points = [...visible.values()]
		const w = graph.clientWidth,
			h = graph.clientHeight
		if (!w || !h) return
		for (const [key, span] of [
			["x", w],
			["y", h],
		]) {
			const values = points.map((a) => a[key])
			const min = Math.min(...values),
				max = Math.max(...values)
			const factor = Math.min(2, (span - 85) / Math.max(1, max - min))
			// Spread out the dense center while preserving order on each axis.
			const spread = points.length < 24 ? 0 : 0.62
			const sorted = points.toSorted((a, b) => a[key] - b[key])
			for (const [i, p] of sorted.entries()) {
				const position = span / 2 + (p[key] - (max + min) / 2) * factor
				const rank = 42 + ((span - 84) * i) / Math.max(1, sorted.length - 1)
				p[key + "0"] = position * (1 - spread) + rank * spread
			}
		}
		const density = Math.min(1, Math.sqrt((w * h) / (points.length * 3300)))
		for (const p of points) p.baseRadius = p.r * density
		// Resolve residual overlaps in screen coordinates after fitting.
		for (let pass = 0; pass < 12; pass++) {
			for (let i = 0; i < points.length; i++) {
				const a = points[i]
				for (let j = 0; j < i; j++) {
					const b = points[j]
					const x = a.x0 - b.x0,
						y = a.y0 - b.y0
					const min = a.baseRadius + b.baseRadius + 10 * density
					if (x * x + y * y >= min * min) continue
					const amount = (min / Math.max(0.01, Math.hypot(x, y)) - 1) / 2
					a.x0 += x * amount
					a.y0 += y * amount
					b.x0 -= x * amount
					b.y0 -= y * amount
				}
			}
		}
		scale = 1
		dx = dy = 0
		render()
	}
	function highlight(s) {
		const focus = visible.has(s) ? s : undefined
		const active = new Set([focus])
		for (const e of connections) {
			const lit = focus && (e.source === focus || e.target === focus)
			if (lit) {
				active.add(e.source)
				active.add(e.target)
			}
			e.path.style.opacity = lit ? 1 : focus ? 0.075 : 0.54
			e.path.style.strokeWidth = lit ? 2 : 1.15
		}
		for (const a of visible.values()) {
			a.group.style.opacity = !focus || active.has(a.s) ? 1 : 0.19
			a.text.style.display = a.showLabel || a.s === focus ? "" : "none"
		}
	}
	function render() {
		$("node-tip").hidden = true
		graph.replaceChildren()
		const defs = svg("defs", {}, graph)
		for (const color of ["cross", "violet", "layer"]) {
			const arrow = svg(
				"marker",
				{
					id: "arrow-" + color,
					markerWidth: 7,
					markerHeight: 7,
					refX: 6,
					refY: 3.5,
					orient: "auto",
					markerUnits: "userSpaceOnUse",
				},
				defs,
			)
			svg("path", { d: "M0 0 L7 3.5 L0 7Z", fill: "var(--" + color + ")" }, arrow)
		}
		const points = [...visible.values()]
		const w = graph.clientWidth,
			h = graph.clientHeight
		for (const a of points) {
			a.cx = a.x0 * scale + dx
			a.cy = a.y0 * scale + dy
			a.radius = a.baseRadius * Math.min(1.25, Math.sqrt(scale))
		}
		for (const e of connections) {
			const a = visible.get(e.source),
				b = visible.get(e.target)
			const x = b.cx - a.cx,
				y = b.cy - a.cy
			// Bend reciprocal links apart so both arrowheads stay visible.
			const reciprocal =
				!e.target.table &&
				(e.target.dependencies.has(e.source.id) || e.target.layerDependencies.has(e.source.id))
			const bend = reciprocal ? 0.21 : 0
			const mx = a.cx + x / 2 - y * bend
			const my = a.cy + y / 2 + x * bend
			const offset = (b.radius + 2) / Math.max(1, Math.hypot(b.cx - mx, b.cy - my))
			const isProvisionOnly = e.kind === "layer-provision"
			const color = e.cross ? "cross" : isProvisionOnly ? "layer" : "violet"
			const d =
				a === b
					? `M${a.cx},${a.cy} c-40,-42 40,-42 0,${-a.radius}`
					: `M${a.cx},${a.cy} Q${mx},${my} ${b.cx - (b.cx - mx) * offset},${b.cy - (b.cy - my) * offset}`
			const attrs = {
				d,
				fill: "none",
				stroke: "var(--" + color + ")",
				"marker-end": "url(#arrow-" + color + ")",
				"data-kind": e.kind,
			}
			if (isProvisionOnly) attrs["stroke-dasharray"] = "5 4"
			e.path = svg("path", attrs, graph)
		}
		// Prefer labels for the selected service, its neighbors, then the
		// ranked callers. Keep the labels at reading size at every zoom level.
		const boxes = points.map(({ cx, cy, radius }) => [cx - radius, cy - radius, cx + radius, cy + radius])
		for (const a of points) {
			const { s, cx, cy, radius } = a
			a.group = svg(
				"g",
				{
					transform: `translate(${cx} ${cy})`,
					role: "button",
					"aria-label": s.table
						? s.table + " table, " + s.writerCount + " writers"
						: s.name + " in " + s.file,
					tabindex: 0,
					class: pinned === s ? "pinned" : "",
				},
				graph,
			)
			const name = s.table || s.name
			const color = s.table
				? "var(--teal)"
				: s.issues.length
					? "var(--issue)"
					: a.primary || pinned?.table
						? "var(--violet)"
						: "var(--sub)"
			const dimensions = s.table
				? { x: -radius, y: -radius, width: radius * 2, height: radius * 2, rx: 3 }
				: { r: radius }
			svg(
				s.table ? "rect" : "circle",
				{ ...dimensions, stroke: "var(--paper)", "stroke-width": 1.5, fill: color },
				a.group,
			)
			a.text = svg("text", { "text-anchor": "middle" }, a.group)
			a.text.textContent = name
			const half = name.length * 3.55 + 3
			const left = Math.max(half + 2, Math.min(w - half - 2, cx))
			a.text.setAttribute("x", left - cx)
			a.showLabel = false
			for (const side of [1, -1]) {
				const top = cy + side * (radius + 11)
				a.text.setAttribute("y", top - cy + 4)
				if (top < 10 || top > h - 10 || cx < 0 || cx > w) continue
				if (
					s !== pinned &&
					boxes.some(
						([x1, y1, x2, y2]) =>
							x1 < left + half && x2 > left - half && y1 < top + 9 && y2 > top - 9,
					)
				)
					continue
				boxes.push([left - half, top - 9, left + half, top + 9])
				a.showLabel = true
				break
			}
			a.group.onpointerenter = a.group.onfocus = () => {
				highlight(s)
				$("node-tip").textContent = name + " · " + serviceSummary(s)
				$("node-tip").hidden = false
			}
			a.group.onpointerleave = a.group.onblur = () => {
				highlight(pinned)
				$("node-tip").hidden = true
			}
			a.group.onkeydown = (event) => {
				if (event.key === "Enter" || event.key === " ") {
					event.preventDefault()
					select(s)
				}
			}
			a.group.onclick = () => select(s)
		}
		highlight(pinned)
	}
	function zoom(factor, x = graph.clientWidth / 2, y = graph.clientHeight / 2) {
		const next = Math.min(8, Math.max(0.5, scale * factor))
		dx = x - ((x - dx) * next) / scale
		dy = y - ((y - dy) * next) / scale
		scale = next
		render()
	}
	$("zoom-in").onclick = () => zoom(1.4)
	$("zoom-out").onclick = () => zoom(1 / 1.4)
	$("fit").onclick = fit
	graph.onwheel = (event) => {
		event.preventDefault()
		const box = graph.getBoundingClientRect()
		if (!drag) zoom(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX - box.left, event.clientY - box.top)
	}
	let drag
	graph.onpointerdown = (event) => {
		if (event.target.closest("g") || drag) return
		graph.setPointerCapture(event.pointerId)
		drag = { x: event.clientX - dx, y: event.clientY - dy }
	}
	graph.onpointermove = (event) => {
		if (!drag) return
		const x = event.clientX - drag.x
		const y = event.clientY - drag.y
		graph.setAttribute("viewBox", [dx - x, dy - y, graph.clientWidth, graph.clientHeight].join(" "))
		drag.nextX = x
		drag.nextY = y
	}
	graph.onlostpointercapture = () => {
		if (!drag) return
		dx = drag.nextX ?? dx
		dy = drag.nextY ?? dy
		drag = undefined
		graph.removeAttribute("viewBox")
		render()
	}
	for (const id of ["lens", "from-domain", "to-domain", "min-deps", "min-lines", "node-search"])
		$(id).oninput = update
	if (!services.some((s) => s.dependencies.size >= 8 || lines(s) >= 900)) lens.value = "all"
	new ResizeObserver(() => {
		if (!graph.clientWidth) return
		if (visible) fit()
		else update()
	}).observe(graph)
}
