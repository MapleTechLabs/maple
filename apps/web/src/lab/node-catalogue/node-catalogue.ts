/**
 * Every state the provenance canvas can draw, on one canvas.
 *
 * The page only ever shows the handful of states a real investigation happens to
 * be in, so most of this surface — ten action glyphs, two edge kinds doubled by
 * `live` — has never been seen side by side. That is the
 * one view in which "does this read as one system?" is answerable at all, and
 * this builder is it.
 *
 * It emits the *same* `ProvenanceNode` / `ProvenanceEdge` shapes
 * `buildProvenanceGraph` does, so the studio can hand them to the production node
 * components untouched. What it does not do is share the layout: the real graph
 * is a causal chain in columns, this is a labelled grid, and forcing one to
 * produce the other would mean bending the chain's arithmetic around a catalogue.
 *
 * Free of rendering code: coverage over the state space is a fact about this array, and it should be
 * assertable without mounting a canvas.
 */
import type { Tone } from "@maple/ui/lib/tone"
import {
	ACTION_KIND_LABEL,
	ACTION_KINDS,
	type ActionKind,
	type ActionTarget,
} from "@maple/web-data/investigations/action-target"
import {
	ACTION_HEIGHT,
	ACTION_WIDTH,
	HEADING_HEIGHT,
	SPINE_HEIGHT,
	SPINE_HEIGHT_CURRENT,
	SPINE_HEIGHT_LIVE,
	SPINE_HEIGHT_TALL,
	SPINE_WIDTH,
	type FlowGlyph,
	type ProvenanceEdge,
	type ProvenanceNode,
	type SpineNodeData,
	type XY,
} from "@maple/web-data/investigations/provenance-graph"
import { Number as Num, Array as Arr, String as Str } from "effect"

/* -------------------------------------------------------------------------------------------------
 * Grid
 * -----------------------------------------------------------------------------------------------*/

/**
 * Cells wrap past this.
 *
 * Sized to the content column of a laptop window with the sidebar open, not to
 * the widest row the cells could form: the canvas pans but the page does not
 * scroll sideways, so anything past the pane's right edge is a cell nobody knows
 * is there. Wrapping more often is the cheaper mistake.
 */
const ROW_MAX = 940
const CELL_GAP_X = 28
const CELL_GAP_Y = 34
/** Each cell's caption rides above it, the same 20px the real column headings use. */
const LABEL_OFFSET = 18
const SECTION_GAP = 56
/** Section titles get the full row to themselves. */
const SECTION_TITLE_WIDTH = ROW_MAX
/** The gap an edge cell leaves between its two anchors, wide enough to read the strand and its label. */
const EDGE_SPAN = 96

export interface NodeCatalogue {
	readonly nodes: ReadonlyArray<ProvenanceNode>
	readonly edges: ReadonlyArray<ProvenanceEdge>
	readonly width: number
	readonly height: number
}

/**
 * The cursor the section helpers below write through.
 *
 * A closure rather than an exported class: everything about this layout is
 * private to one function call, and the only thing worth handing out is the
 * finished arrays.
 */
function grid() {
	const nodes: Array<ProvenanceNode> = []
	const edges: Array<ProvenanceEdge> = []
	let x = 0
	let y = 0
	let rowHeight = 0
	let seq = 0

	const nextId = (prefix: string) => {
		const value = `${prefix}-${seq}`
		seq = Num.increment(seq)
		return value
	}

	const label = (text: string, at: XY, width: number) => {
		nodes.push({
			id: nextId("label"),
			type: "heading",
			position: { x: at.x, y: Num.subtract(at.y, LABEL_OFFSET) },
			width,
			height: HEADING_HEIGHT,
			data: { text },
		})
	}

	/** Claim a cell of this size, wrapping the row if it no longer fits, and caption it. */
	const reserve = (caption: string, width: number, height: number): XY => {
		if (x > 0 && Num.sum(x, width) > ROW_MAX) {
			y = Num.sum(y, Num.sum(Num.sum(rowHeight, CELL_GAP_Y), LABEL_OFFSET))
			x = 0
			rowHeight = 0
		}
		const at = { x, y }
		label(caption, at, width)
		x = Num.sum(x, Num.sum(width, CELL_GAP_X))
		rowHeight = Num.ReducerMax.combine(rowHeight, height)
		return at
	}

	const section = (title: string) => {
		if (nodes.length > 0) y = Num.sum(y, Num.sum(rowHeight, SECTION_GAP))
		x = 0
		rowHeight = 0
		nodes.push({
			id: nextId("section"),
			type: "heading",
			position: { x: 0, y },
			width: SECTION_TITLE_WIDTH,
			height: HEADING_HEIGHT,
			data: { text: title },
		})
		y = Num.sum(y, Num.sum(Num.sum(HEADING_HEIGHT, LABEL_OFFSET), LABEL_OFFSET))
	}

	return { nodes, edges, nextId, reserve, section, bounds: () => ({ x, y, rowHeight }) }
}

type Grid = ReturnType<typeof grid>

const isCard = (node: ProvenanceNode) => node.type === "spine" || node.type === "pendingVerdict"

/** Spine cards sharing a row take the row's tallest height, so a row reads as one strip. */
const evenRows = (nodes: ReadonlyArray<ProvenanceNode>): ReadonlyArray<ProvenanceNode> => {
	const tallest = new Map<number, number>()
	Arr.forEach(Arr.filter(nodes, isCard), (node) => {
		tallest.set(node.position.y, Num.ReducerMax.combine(tallest.get(node.position.y) ?? 0, node.height))
	})
	return Arr.map(nodes, (node) =>
		isCard(node) ? { ...node, height: tallest.get(node.position.y) ?? node.height } : node,
	)
}

/* -------------------------------------------------------------------------------------------------
 * Cells
 * -----------------------------------------------------------------------------------------------*/

/**
 * The same height rule the real builder applies, so a cell that clips here clips
 * on the page — the whole point of previewing in the production renderer.
 */
const spineHeight = (data: SpineNodeData): number => {
	if (data.live) return SPINE_HEIGHT_LIVE
	if (data.current) return SPINE_HEIGHT_CURRENT
	return data.note || data.status ? SPINE_HEIGHT_TALL : SPINE_HEIGHT
}

const spineCell = (g: Grid, caption: string, data: SpineNodeData) => {
	const height = spineHeight(data)
	const position = g.reserve(caption, SPINE_WIDTH, height)
	g.nodes.push({ id: g.nextId("spine"), type: "spine", position, width: SPINE_WIDTH, height, data })
}

const pendingVerdictCell = (g: Grid, caption: string, word: string, note: string | null) => {
	const position = g.reserve(caption, SPINE_WIDTH, SPINE_HEIGHT_TALL)
	g.nodes.push({
		id: g.nextId("pending"),
		type: "pendingVerdict",
		position,
		width: SPINE_WIDTH,
		height: SPINE_HEIGHT_TALL,
		data: { word, note },
	})
}

const actionCell = (
	g: Grid,
	caption: string,
	data: {
		text: string
		kind: ActionKind
		target?: ActionTarget | null
		promise?: "Autofix soon" | "Pull request soon"
		ordinal?: string
	},
) => {
	const position = g.reserve(caption, ACTION_WIDTH, ACTION_HEIGHT)
	g.nodes.push({
		id: g.nextId("action"),
		type: "action",
		position,
		width: ACTION_WIDTH,
		height: ACTION_HEIGHT,
		data: {
			index: 0,
			ordinal: data.ordinal ?? "01",
			text: data.text,
			kind: data.kind,
			target: data.target ?? null,
			promise: data.promise ?? "Autofix soon",
		},
	})
}

const ghostCell = (g: Grid, caption: string, slot: number) => {
	const position = g.reserve(caption, ACTION_WIDTH, ACTION_HEIGHT)
	g.nodes.push({
		id: g.nextId("ghost"),
		type: "actionGhost",
		position,
		width: ACTION_WIDTH,
		height: ACTION_HEIGHT,
		data: { slot },
	})
}

/**
 * Two anchors with one strand between them.
 *
 * Real spine nodes rather than bare points, because that is what an edge on this
 * canvas actually connects — and only nodes that render `<Ports />` have handles
 * for a strand to land on. The anchors are deliberately plain so the eye goes to
 * the line.
 */
const edgeCell = (
	g: Grid,
	caption: string,
	edge: { kind: ProvenanceEdge["kind"]; label?: string; live?: boolean },
) => {
	const width = Num.sum(Num.multiply(SPINE_WIDTH, 2), EDGE_SPAN)
	const position = g.reserve(caption, width, SPINE_HEIGHT)
	const anchor = (at: XY, text: string): string => {
		const id = g.nextId("anchor")
		g.nodes.push({
			id,
			type: "spine",
			position: at,
			width: SPINE_WIDTH,
			height: SPINE_HEIGHT,
			data: { glyph: "check", eyebrow: "ANCHOR", title: text },
		})
		return id
	}
	const source = anchor(position, "from")
	const target = anchor({ x: Num.sum(Num.sum(position.x, SPINE_WIDTH), EDGE_SPAN), y: position.y }, "to")
	g.edges.push({
		id: g.nextId("edge"),
		source,
		target,
		kind: edge.kind,
		...(edge.label ? { label: edge.label } : undefined),
		...(edge.live ? { live: true } : undefined),
	})
}

/* -------------------------------------------------------------------------------------------------
 * Fixtures
 * -----------------------------------------------------------------------------------------------*/

const TONES: ReadonlyArray<Tone> = ["crit", "warn", "ok", "info", "neutral"]
const GLYPHS: ReadonlyArray<FlowGlyph> = ["issue", "check", "incident", "investigation", "verdict"]

/** Long enough to hit the two-line clamp and then overflow it. */
const LONG_TITLE = "CheckoutConnectionPoolExhaustedTimeoutError in payments-gateway::acquire"
const LONG_ACTION =
	"Roll back deploy 8f21c on checkout-api and payments-gateway, then hold the connection pool at its previous ceiling until the p99 acquire time settles under 40ms for a full hour"

const AT = "2026-08-01T14:02:00.000Z"

/* -------------------------------------------------------------------------------------------------
 * The catalogue
 * -----------------------------------------------------------------------------------------------*/

export function buildNodeCatalogue(): NodeCatalogue {
	const g = grid()

	/* --- spine: one cell per glyph ------------------------------------------- */

	g.section("SPINE · GLYPH")
	for (const glyph of GLYPHS) {
		spineCell(g, Str.toUpperCase(glyph), {
			glyph,
			eyebrow: Str.toUpperCase(glyph),
			title: "checkout-api",
			at: AT,
		})
	}

	/* --- spine: emphasis ------------------------------------------------------ */

	g.section("SPINE · EMPHASIS")
	spineCell(g, "PLAIN", { glyph: "incident", eyebrow: "INCIDENT", title: "checkout-api", at: AT })
	spineCell(g, "CURRENT", {
		glyph: "investigation",
		eyebrow: "INVESTIGATION",
		title: "Checkout timeouts",
		note: "manual · 38s",
		current: true,
		at: AT,
	})
	spineCell(g, "LIFTED (VERDICT)", {
		glyph: "verdict",
		eyebrow: "VERDICT",
		title: "Pool exhaustion",
		lifted: true,
		at: AT,
	})
	spineCell(g, "LIVE", {
		glyph: "investigation",
		eyebrow: "INVESTIGATION",
		title: "Checkout timeouts",
		phase: "FANNING OUT · 2/4",
		live: true,
		at: AT,
	})
	spineCell(g, "CURRENT + LIVE", {
		glyph: "investigation",
		eyebrow: "INVESTIGATION",
		title: "Checkout timeouts",
		note: "running",
		phase: "VALIDATING · 3/4",
		current: true,
		live: true,
		at: AT,
	})

	/* --- spine: content rows -------------------------------------------------- */

	g.section("SPINE · CONTENT")
	spineCell(g, "TITLE ONLY", { glyph: "issue", eyebrow: "ISSUE", title: "checkout-api" })
	spineCell(g, "STATUS + DETAIL", {
		glyph: "issue",
		eyebrow: "ISSUE",
		title: "CheckoutTimeoutError",
		status: "Open",
		detail: "1,284 events",
		at: AT,
	})
	spineCell(g, "NOTE", {
		glyph: "check",
		eyebrow: "CHECK",
		title: "p99 latency",
		note: "breached for 6m",
		at: AT,
	})
	spineCell(g, "LINKED (href)", {
		glyph: "incident",
		eyebrow: "INCIDENT",
		title: "einc_8Kd21mQr",
		titleHint: "Open the incident",
		href: "/alerts",
		at: AT,
	})
	spineCell(g, "NO TIMESTAMP", {
		glyph: "verdict",
		eyebrow: "VERDICT",
		title: "Pool exhaustion",
		lifted: true,
	})
	spineCell(g, "OVERFLOW", {
		glyph: "issue",
		eyebrow: "AN EYEBROW LONG ENOUGH TO TRUNCATE",
		title: LONG_TITLE,
		status: "INVESTIGATING",
		detail: "a detail line long enough to truncate against the status word",
		at: AT,
	})

	/* --- spine: status tones -------------------------------------------------- */

	g.section("SPINE · STATUS TONE")
	for (const tone of TONES) {
		spineCell(g, Str.toUpperCase(tone), {
			glyph: "check",
			eyebrow: "CHECK",
			title: "pool_active / pool_max",
			status: Str.toUpperCase(tone),
			statusTone: tone,
			detail: "0.94",
			at: AT,
		})
	}

	/* --- pending verdict ------------------------------------------------------ */

	g.section("PENDING VERDICT")
	pendingVerdictCell(g, "WITH NOTE", "AWAITING VERDICT", "closing out")
	pendingVerdictCell(g, "NO NOTE", "AWAITING VERDICT", null)

	/* --- actions -------------------------------------------------------------- */

	g.section("ACTION · KIND")
	let ordinal = 0
	for (const kind of ACTION_KINDS) {
		ordinal = Num.increment(ordinal)
		actionCell(g, Str.toUpperCase(kind), {
			kind,
			ordinal: Str.padStart(2, "0")(String(ordinal)),
			text: `${ACTION_KIND_LABEL[kind]}: what this kind of action reads like`,
		})
	}

	g.section("ACTION · TARGET & PROMISE")
	actionCell(g, "NO TARGET", { kind: "rollback", text: "Roll back deploy 8f21c on checkout-api" })
	actionCell(g, "WITH TARGET", {
		kind: "alert",
		text: "Alert on pool_active / pool_max > 0.8",
		target: { label: "Create alert", href: "/alerts" },
	})
	actionCell(g, "PULL REQ PROMISE", {
		kind: "code",
		text: "Add a bounded retry to the payments client",
		promise: "Pull request soon",
		target: { label: "View service", href: "/services/checkout-api" },
	})
	actionCell(g, "OVERFLOW", {
		kind: "config",
		ordinal: "10",
		text: LONG_ACTION,
		target: { label: "Open dashboards", href: "/dashboards" },
	})

	g.section("ACTION · GHOST")
	ghostCell(g, "SLOT 0", 0)
	ghostCell(g, "SLOT 1", 1)

	/* --- edges ---------------------------------------------------------------- */

	g.section("EDGE · KIND")
	edgeCell(g, "CAUSAL · BARE", { kind: "causal" })
	edgeCell(g, "CAUSAL · LABELLED", { kind: "causal", label: "SEEDED" })
	edgeCell(g, "CAUSAL · LIVE", { kind: "causal", label: "RUNNING", live: true })
	edgeCell(g, "ROADMAP", { kind: "roadmap", label: "AUTOFIX" })
	edgeCell(g, "ROADMAP · LIVE", { kind: "roadmap", label: "AUTOFIX", live: true })

	const { y, rowHeight } = g.bounds()
	return { nodes: evenRows(g.nodes), edges: g.edges, width: ROW_MAX, height: Num.sum(y, rowHeight) }
}
