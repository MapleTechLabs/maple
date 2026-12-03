// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import "../../service-map/graph/service-map.css"
import type { Html } from "@effect/ui/html"
import { Eyebrow } from "../Eyebrow"
import { VStack } from "../Stack"
import { styleText } from "../style-text"

// The service map's loading state: a fixed ghost topology, generated once since it carries no data.

/** The map's loading skeleton (Effect UI), as `service-map/map/loading`. */
export const ServiceMapLoading = <Message>(h: Html.H<Message>) =>
	VStack(h, {
		gap: "6",
		align: "center",
		justify: "center",
		className: "service-map-loading h-full w-full px-6",
	}).children(
		h.svg
			.class("h-auto w-full max-w-[520px]")
			.attrs({ "aria-label": "Loading service map", fill: "none", role: "img", viewBox: "0 0 520 280" })
			.children(
				h.defs(
					h.pattern
						.attrs({
							height: "16",
							id: "sm-load-grid",
							patternUnits: "userSpaceOnUse",
							width: "16",
						})
						.children(
							h.circle.attrs({
								cx: "1",
								cy: "1",
								fill: "var(--muted-foreground)",
								opacity: "0.06",
								r: "1",
							}),
						),
					h.linearGradient
						.attrs({
							gradientUnits: "userSpaceOnUse",
							id: "sm-load-grad-0-1",
							x1: "144",
							x2: "198",
							y1: "140",
							y2: "62",
						})
						.children(
							h.stop
								.attr("offset", "0%")
								.attr("style", styleText({ stopColor: "var(--service-1)" })),
							h.stop
								.attr("offset", "100%")
								.attr("style", styleText({ stopColor: "var(--service-6)" })),
						),
					h.linearGradient
						.attrs({
							gradientUnits: "userSpaceOnUse",
							id: "sm-load-grad-0-2",
							x1: "144",
							x2: "198",
							y1: "140",
							y2: "218",
						})
						.children(
							h.stop
								.attr("offset", "0%")
								.attr("style", styleText({ stopColor: "var(--service-1)" })),
							h.stop
								.attr("offset", "100%")
								.attr("style", styleText({ stopColor: "var(--service-3)" })),
						),
					h.linearGradient
						.attrs({
							gradientUnits: "userSpaceOnUse",
							id: "sm-load-grad-1-3",
							x1: "322",
							x2: "376",
							y1: "62",
							y2: "108",
						})
						.children(
							h.stop
								.attr("offset", "0%")
								.attr("style", styleText({ stopColor: "var(--service-6)" })),
							h.stop
								.attr("offset", "100%")
								.attr("style", styleText({ stopColor: "var(--service-11)" })),
						),
					h.linearGradient
						.attrs({
							gradientUnits: "userSpaceOnUse",
							id: "sm-load-grad-2-3",
							x1: "322",
							x2: "376",
							y1: "218",
							y2: "108",
						})
						.children(
							h.stop
								.attr("offset", "0%")
								.attr("style", styleText({ stopColor: "var(--service-3)" })),
							h.stop
								.attr("offset", "100%")
								.attr("style", styleText({ stopColor: "var(--service-11)" })),
						),
					h.linearGradient
						.attrs({
							gradientUnits: "userSpaceOnUse",
							id: "sm-load-grad-2-4",
							x1: "322",
							x2: "376",
							y1: "218",
							y2: "218",
						})
						.children(
							h.stop
								.attr("offset", "0%")
								.attr("style", styleText({ stopColor: "var(--service-3)" })),
							h.stop
								.attr("offset", "100%")
								.attr("style", styleText({ stopColor: "var(--service-13)" })),
						),
				),
				h.rect.attrs({ fill: "url(#sm-load-grid)", height: "280", width: "520", x: "0", y: "0" }),
				h.g(
					h.g
						.class("sm-load-edge")
						.attr("style", styleText({ animationDelay: "0.15s" }))
						.children(
							h.path.attrs({
								d: "M144,140 C184,140 158,62 198,62",
								stroke: "url(#sm-load-grad-0-1)",
								"stroke-linecap": "round",
								"stroke-opacity": "0.0575",
								"stroke-width": "21",
							}),
							h.path.attrs({
								d: "M144,140 C184,140 158,62 198,62",
								stroke: "url(#sm-load-grad-0-1)",
								"stroke-opacity": "0.2025",
								"stroke-width": "7",
							}),
							h.path
								.attrs({
									d: "M144,140 C184,140 158,62 198,62",
									"stroke-opacity": "0.61",
									"stroke-width": "3",
								})
								.attr(
									"style",
									styleText({ stroke: "var(--service-map-edge-core, var(--background))" }),
								),
							h.path.attrs({
								d: "M144,140 C184,140 158,62 198,62",
								stroke: "url(#sm-load-grad-0-1)",
								"stroke-opacity": "0.2875",
								"stroke-width": "1.2000000000000002",
							}),
						),
					h.g
						.class("sm-load-particle")
						.attr(
							"style",
							styleText({
								offsetPath: 'path("M 144 140 C 184 140 158 62 198 62")',
								animationDelay: "0.8s",
							}),
						)
						.children(
							h.circle.attrs({ fill: "var(--service-1)", opacity: "0.22", r: "5" }),
							h.circle.attr("fill", "#ffffff").attrs({ opacity: "0.95", r: "1.6" }),
						),
				),
				h.g(
					h.g
						.class("sm-load-edge")
						.attr("style", styleText({ animationDelay: "0.25s" }))
						.children(
							h.path.attrs({
								d: "M144,140 C184,140 158,218 198,218",
								stroke: "url(#sm-load-grad-0-2)",
								"stroke-linecap": "round",
								"stroke-opacity": "0.0575",
								"stroke-width": "21",
							}),
							h.path.attrs({
								d: "M144,140 C184,140 158,218 198,218",
								stroke: "url(#sm-load-grad-0-2)",
								"stroke-opacity": "0.2025",
								"stroke-width": "7",
							}),
							h.path
								.attrs({
									d: "M144,140 C184,140 158,218 198,218",
									"stroke-opacity": "0.61",
									"stroke-width": "3",
								})
								.attr(
									"style",
									styleText({ stroke: "var(--service-map-edge-core, var(--background))" }),
								),
							h.path.attrs({
								d: "M144,140 C184,140 158,218 198,218",
								stroke: "url(#sm-load-grad-0-2)",
								"stroke-opacity": "0.2875",
								"stroke-width": "1.2000000000000002",
							}),
						),
					h.g
						.class("sm-load-particle")
						.attr(
							"style",
							styleText({
								offsetPath: 'path("M 144 140 C 184 140 158 218 198 218")',
								animationDelay: "1.02s",
							}),
						)
						.children(
							h.circle.attrs({ fill: "var(--service-1)", opacity: "0.22", r: "5" }),
							h.circle.attr("fill", "#ffffff").attrs({ opacity: "0.95", r: "1.6" }),
						),
				),
				h.g(
					h.g
						.class("sm-load-edge")
						.attr("style", styleText({ animationDelay: "0.35s" }))
						.children(
							h.path.attrs({
								d: "M322,62 C362,62 336,108 376,108",
								stroke: "url(#sm-load-grad-1-3)",
								"stroke-linecap": "round",
								"stroke-opacity": "0.0575",
								"stroke-width": "21",
							}),
							h.path.attrs({
								d: "M322,62 C362,62 336,108 376,108",
								stroke: "url(#sm-load-grad-1-3)",
								"stroke-opacity": "0.2025",
								"stroke-width": "7",
							}),
							h.path
								.attrs({
									d: "M322,62 C362,62 336,108 376,108",
									"stroke-opacity": "0.61",
									"stroke-width": "3",
								})
								.attr(
									"style",
									styleText({ stroke: "var(--service-map-edge-core, var(--background))" }),
								),
							h.path.attrs({
								d: "M322,62 C362,62 336,108 376,108",
								stroke: "url(#sm-load-grad-1-3)",
								"stroke-opacity": "0.2875",
								"stroke-width": "1.2000000000000002",
							}),
						),
					h.g
						.class("sm-load-particle")
						.attr(
							"style",
							styleText({
								offsetPath: 'path("M 322 62 C 362 62 336 108 376 108")',
								animationDelay: "1.24s",
							}),
						)
						.children(
							h.circle.attrs({ fill: "var(--service-6)", opacity: "0.22", r: "5" }),
							h.circle.attr("fill", "#ffffff").attrs({ opacity: "0.95", r: "1.6" }),
						),
				),
				h.g(
					h.g
						.class("sm-load-edge")
						.attr("style", styleText({ animationDelay: "0.45s" }))
						.children(
							h.path.attrs({
								d: "M322,218 C362,218 336,108 376,108",
								stroke: "url(#sm-load-grad-2-3)",
								"stroke-linecap": "round",
								"stroke-opacity": "0.0575",
								"stroke-width": "21",
							}),
							h.path.attrs({
								d: "M322,218 C362,218 336,108 376,108",
								stroke: "url(#sm-load-grad-2-3)",
								"stroke-opacity": "0.2025",
								"stroke-width": "7",
							}),
							h.path
								.attrs({
									d: "M322,218 C362,218 336,108 376,108",
									"stroke-opacity": "0.61",
									"stroke-width": "3",
								})
								.attr(
									"style",
									styleText({ stroke: "var(--service-map-edge-core, var(--background))" }),
								),
							h.path.attrs({
								d: "M322,218 C362,218 336,108 376,108",
								stroke: "url(#sm-load-grad-2-3)",
								"stroke-opacity": "0.2875",
								"stroke-width": "1.2000000000000002",
							}),
						),
					h.g
						.class("sm-load-particle")
						.attr(
							"style",
							styleText({
								offsetPath: 'path("M 322 218 C 362 218 336 108 376 108")',
								animationDelay: "1.46s",
							}),
						)
						.children(
							h.circle.attrs({ fill: "var(--service-3)", opacity: "0.22", r: "5" }),
							h.circle.attr("fill", "#ffffff").attrs({ opacity: "0.95", r: "1.6" }),
						),
				),
				h.g(
					h.g
						.class("sm-load-edge")
						.attr("style", styleText({ animationDelay: "0.55s" }))
						.children(
							h.path.attrs({
								d: "M322,218 C362,218 336,218 376,218",
								stroke: "url(#sm-load-grad-2-4)",
								"stroke-linecap": "round",
								"stroke-opacity": "0.0575",
								"stroke-width": "21",
							}),
							h.path.attrs({
								d: "M322,218 C362,218 336,218 376,218",
								stroke: "url(#sm-load-grad-2-4)",
								"stroke-opacity": "0.2025",
								"stroke-width": "7",
							}),
							h.path
								.attrs({
									d: "M322,218 C362,218 336,218 376,218",
									"stroke-opacity": "0.61",
									"stroke-width": "3",
								})
								.attr(
									"style",
									styleText({ stroke: "var(--service-map-edge-core, var(--background))" }),
								),
							h.path.attrs({
								d: "M322,218 C362,218 336,218 376,218",
								stroke: "url(#sm-load-grad-2-4)",
								"stroke-opacity": "0.2875",
								"stroke-width": "1.2000000000000002",
							}),
						),
					h.g
						.class("sm-load-particle")
						.attr(
							"style",
							styleText({
								offsetPath: 'path("M 322 218 C 362 218 336 218 376 218")',
								animationDelay: "1.68s",
							}),
						)
						.children(
							h.circle.attrs({ fill: "var(--service-3)", opacity: "0.22", r: "5" }),
							h.circle.attr("fill", "#ffffff").attrs({ opacity: "0.95", r: "1.6" }),
						),
				),
				h.g
					.class("sm-load-node")
					.attr("style", styleText({ animationDelay: "0s" }))
					.children(
						h.path.attrs({
							d: "M20,118 H137 Q144,118 144,125 V155 Q144,162 137,162 H20 Z",
							fill: "var(--card)",
							stroke: "var(--border)",
							"stroke-width": "1",
						}),
						h.rect.attrs({
							fill: "var(--service-1)",
							height: "43",
							width: "3",
							x: "20",
							y: "118.5",
						}),
						h.circle.attrs({ cx: "33", cy: "131", fill: "var(--severity-info)", r: "2.4" }),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "4.5",
							opacity: "0.32",
							rx: "2.25",
							width: "64.8",
							x: "42",
							y: "128",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "33",
							y: "146",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "63",
							y: "146",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "93",
							y: "146",
						}),
					),
				h.g
					.class("sm-load-node")
					.attr("style", styleText({ animationDelay: "0.08s" }))
					.children(
						h.path.attrs({
							d: "M198,40 H315 Q322,40 322,47 V77 Q322,84 315,84 H198 Z",
							fill: "var(--card)",
							stroke: "var(--border)",
							"stroke-width": "1",
						}),
						h.rect.attrs({
							fill: "var(--service-6)",
							height: "43",
							width: "3",
							x: "198",
							y: "40.5",
						}),
						h.circle.attrs({ cx: "211", cy: "53", fill: "var(--severity-info)", r: "2.4" }),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "4.5",
							opacity: "0.32",
							rx: "2.25",
							width: "54",
							x: "220",
							y: "50",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "211",
							y: "68",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "241",
							y: "68",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "271",
							y: "68",
						}),
					),
				h.g
					.class("sm-load-node")
					.attr("style", styleText({ animationDelay: "0.16s" }))
					.children(
						h.path.attrs({
							d: "M198,196 H315 Q322,196 322,203 V233 Q322,240 315,240 H198 Z",
							fill: "var(--card)",
							stroke: "var(--border)",
							"stroke-width": "1",
						}),
						h.rect.attrs({
							fill: "var(--service-3)",
							height: "43",
							width: "3",
							x: "198",
							y: "196.5",
						}),
						h.circle.attrs({ cx: "211", cy: "209", fill: "var(--severity-info)", r: "2.4" }),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "4.5",
							opacity: "0.32",
							rx: "2.25",
							width: "72",
							x: "220",
							y: "206",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "211",
							y: "224",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "241",
							y: "224",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "271",
							y: "224",
						}),
					),
				h.g
					.class("sm-load-node")
					.attr("style", styleText({ animationDelay: "0.24s" }))
					.children(
						h.path.attrs({
							d: "M376,86 H493 Q500,86 500,93 V123 Q500,130 493,130 H376 Z",
							fill: "var(--card)",
							stroke: "var(--border)",
							"stroke-width": "1",
						}),
						h.rect.attrs({
							fill: "var(--service-11)",
							height: "43",
							width: "3",
							x: "376",
							y: "86.5",
						}),
						h.circle.attrs({ cx: "389", cy: "99", fill: "var(--severity-info)", r: "2.4" }),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "4.5",
							opacity: "0.32",
							rx: "2.25",
							width: "48.6",
							x: "398",
							y: "96",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "389",
							y: "114",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "419",
							y: "114",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "449",
							y: "114",
						}),
					),
				h.g
					.class("sm-load-node")
					.attr("style", styleText({ animationDelay: "0.32s" }))
					.children(
						h.path.attrs({
							d: "M376,196 H493 Q500,196 500,203 V233 Q500,240 493,240 H376 Z",
							fill: "var(--card)",
							stroke: "var(--border)",
							"stroke-width": "1",
						}),
						h.rect.attrs({
							fill: "var(--service-13)",
							height: "43",
							width: "3",
							x: "376",
							y: "196.5",
						}),
						h.circle.attrs({ cx: "389", cy: "209", fill: "var(--severity-info)", r: "2.4" }),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "4.5",
							opacity: "0.32",
							rx: "2.25",
							width: "59.400000000000006",
							x: "398",
							y: "206",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "389",
							y: "224",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "419",
							y: "224",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "449",
							y: "224",
						}),
					),
			),
		Eyebrow(h, { variant: "mono", as: "div" }, ["Mapping service connections…"]),
	)
