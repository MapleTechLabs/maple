// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import "./styles.css"

import { Component } from "@effect/ui"
import { BrowserHost } from "@effect/ui/html"
import { syncSkeletonSweeps } from "@maple/views/ui/skeleton-clock"
import { Effect, Layer } from "effect"
import {
	readIsMobile,
	readLocalEnv,
	readRememberedRange,
	readSidebarOpen,
	readTheme,
	readTimeFormat,
} from "./env"
import { RootRequests } from "./native/requests"
import { ResourcesLive } from "./platform/resources"
import { rootCommandLayers } from "./root/commands"
import { currentHash, LocalRootNoDeps } from "./root/LocalRoot"

syncSkeletonSweeps()

/** Read before the first render: where the server is, the URL, the remembered range, the sidebar. */
const props = Effect.all({
	env: readLocalEnv,
	hash: Effect.sync(() => currentHash()),
	rememberedRange: readRememberedRange,
	isSidebarOpen: readSidebarOpen,
	isMobile: readIsMobile,
	theme: readTheme,
	timeFormat: readTimeFormat,
})

const LocalRoot = LocalRootNoDeps.pipe(Component.provide(rootCommandLayers))

const container = document.getElementById("root") ?? document.body

Effect.runFork(
	Layer.launch(
		BrowserHost.mount(LocalRoot, props, container).pipe(
			Layer.provide(Layer.mergeAll(RootRequests.layer, ResourcesLive)),
		),
	),
)
