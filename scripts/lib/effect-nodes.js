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
	from.append(new Option("All callers", ""))
	to.append(new Option("All destinations", ""))
	for (const name of [...new Set(services.map((s) => s.domain))].sort((a, b) => a.localeCompare(b))) {
		from.append(new Option(name, name))
		to.append(new Option(name, name))
	}

	const modes = {
		split: [
			"Split review",
			"Review the largest implementation and distinct dependencies. The audit flags implementations at 1,000 lines or 10 dependencies. These filters only change this view.",
		],
		cross: [
			"Across domains",
			"Ranked by the number of other domains each service reads. Check whether a caller should go through a public service. Shared infrastructure can be intentional.",
		],
		issues: [
			"Audit findings",
			"These services have findings from the CLI. Select a service to see the rule, source location and dependency context.",
		],
		all: [
			"All services",
			"Each node is an Effect key. Select one to inspect its callers and dependencies. Drag to pan and scroll to zoom.",
		],
	}
	let results, visible, connections, pinned
	let scale = 1,
		dx = 0,
		dy = 0
	function update() {
		const mode = lens.value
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
		pinned = undefined
		list()
		drawNodes(new Set(results))
		$("node-empty").textContent =
			mode === "issues" && !findings.length
				? "No audit findings in this scan."
				: "No matches. Change the filters or choose All services."
	}
	function drawNodes(roots) {
		$("node-tip").hidden = true
		const included = new Set([...roots, ...connections.flatMap((e) => [e.source, e.target])])
		visible = new Map(
			[...included].map((s, i) => {
				const r = 5 + Math.sqrt(s.dependencies.size) * 3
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
		$("node-count").textContent =
			(pinned ? "Neighborhood · " : "") +
			`${visible.size} ${visible.size === 1 ? "node" : "nodes"} · ${connections.length} ${connections.length === 1 ? "link" : "links"}`
		$("node-empty").hidden = visible.size > 0
		layout()
		fit()
	}

	function serviceSummary(s) {
		return [
			s.dependencies.size + " deps",
			lines(s) ? format(lines(s)) + " lines" : "No factory",
			outside(s).length + " cross-domain",
		].join(" · ")
	}
	function row(s, action) {
		const b = button("", action)
		b.append(element("strong", s.name), element("small", s.domain))
		b.onpointerenter = b.onfocus = () => highlight(s)
		b.onpointerleave = b.onblur = () => highlight(pinned)
		body.append(b)
		return b
	}
	function list() {
		const [title, help] = modes[lens.value]
		$("review-title").textContent = title + " · " + results.length
		$("unpin").hidden = true
		body.replaceChildren(element("p", help, "muted"))
		for (const s of results) {
			const b = row(s, () => select(s))
			if (lens.value === "cross") {
				const targets = [...destinations(s)]
				b.append(element("small", "→ " + targets.join(", "), "cross"))
			} else b.append(element("small", serviceSummary(s)))
			if (s.issues.length) b.append(element("small", s.issues[0].message, "issue"))
		}
		body.scrollTop = 0
	}
	function inspect(s, site) {
		tab = "Reads"
		visit(s.id, site)
		showView("service")
	}
	function select(s) {
		if (!s) return update()
		pinned = s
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
		for (const [label, items, other] of [
			["Depends on", outgoing.get(s) || [], "target"],
			["Used by", incoming.get(s) || [], "source"],
		]) {
			body.append(element("h3", label + " · " + items.length))
			for (const link of items.toSorted((a, b) => Number(b.cross) - Number(a.cross))) {
				const neighbor = link[other]
				const b = row(neighbor, () => select(neighbor))
				if (link.cross) b.querySelector("small").className = "cross"
				b.append(element("code", link.site.via + " · " + locationOf(link.site)))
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
		for (const color of ["cross", "violet"]) {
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
			const bend = e.target.dependencies.has(e.source.id) ? 0.21 : 0
			const mx = a.cx + x / 2 - y * bend
			const my = a.cy + y / 2 + x * bend
			const offset = (b.radius + 2) / Math.max(1, Math.hypot(b.cx - mx, b.cy - my))
			const color = e.cross ? "cross" : "violet"
			const d =
				a === b
					? `M${a.cx},${a.cy} c-40,-42 40,-42 0,${-a.radius}`
					: `M${a.cx},${a.cy} Q${mx},${my} ${b.cx - (b.cx - mx) * offset},${b.cy - (b.cy - my) * offset}`
			e.path = svg(
				"path",
				{
					d,
					fill: "none",
					stroke: "var(--" + color + ")",
					"marker-end": "url(#arrow-" + color + ")",
				},
				graph,
			)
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
					"aria-label": s.name + " in " + s.file,
					tabindex: 0,
					class: pinned === s ? "pinned" : "",
				},
				graph,
			)
			const color = s.issues.length ? "var(--issue)" : a.primary ? "var(--violet)" : "var(--sub)"
			svg("circle", { r: radius, stroke: "var(--paper)", "stroke-width": 1.5, fill: color }, a.group)
			a.text = svg("text", { "text-anchor": "middle" }, a.group)
			a.text.textContent = s.name
			const half = s.name.length * 3.55 + 3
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
				$("node-tip").textContent = s.name + " · " + serviceSummary(s)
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
