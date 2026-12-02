// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Google Cloud card's rules as plain functions, as `update-gcp` and `update-gcp-configure`: which
 * connection the wizard opens on and at what step, what a disconnect leaves to clean, how often the
 * status is read, and when the Set up step still waits on Google Cloud.
 */
import type { V2GcpConnector } from "@maple/domain/http/v2"
import type { GcpLogRuntime } from "@maple/primitives"
import { Array as Arr, Option } from "effect"
import {
	gcpCollectLock,
	gcpConnectionState,
	gcpNothingSeen,
	gcpScopeLabel,
	gcpScriptNeeded,
} from "../../../../page/infra-integrations/gcp/connector-state"
import {
	CAPABILITIES,
	CAPABILITY_IDS,
} from "../../../../page/infra-integrations/gcp/integration/gcp-configure-copy"
import { runConfirmed } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-derive"
import type { Capability } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-schema"
import type { RemovedConnector } from "../../../../page/infra-integrations/gcp/integration/gcp-schema"
import { runtimeToggled } from "../../../../page/infra-integrations/gcp/integration/update-gcp-configure"
import { type GcpCardModel, type GcpConfigure, initGcpConfigure, shownConnector } from "./gcp-model"

export const findConnector = (
	connectors: ReadonlyArray<V2GcpConnector>,
	id: string,
): V2GcpConnector | undefined => Option.getOrUndefined(Arr.findFirst(connectors, (entry) => entry.id === id))

/**
 * The wizard on a connection: its data step, or its Method step when opened to apply (a run is
 * asked for unless the connection waits on its first one).
 */
export const openedConfigure = (
	model: GcpCardModel,
	connector: V2GcpConnector,
	stage: "choose" | "apply",
	nowMs: number,
): GcpConfigure => {
	const configure = initGcpConfigure(connector, model.configureOpens + 1, model.isWriting)
	return stage === "choose"
		? configure
		: {
				...configure,
				connectionStage: "method",
				rerun: gcpScriptNeeded(connector, nowMs) !== "setup-pending",
			}
}

/** A switch flipped on the data step, unless a rule locks it. */
export const toggledCollect = (
	configure: GcpConfigure,
	capability: Capability,
	metricsAvailable: boolean,
) => {
	const flags = configure.chooseFlags
	if (gcpCollectLock(flags, capability, metricsAvailable) !== null) return configure
	const flag = CAPABILITIES[capability].flag
	return { ...configure, chooseFlags: { ...flags, [flag]: !flags[flag] } }
}

export const toggledRuntime = (configure: GcpConfigure, runtime: GcpLogRuntime): GcpConfigure => ({
	...configure,
	filter: { ...configure.filter, ...runtimeToggled(configure.filter, runtime) },
})

/** The Set up step, timed from now, with the report on record so a newer run tells itself apart. */
export const enteredApply = (
	configure: GcpConfigure,
	saved: V2GcpConnector,
	shown: V2GcpConnector,
	nowMs: number,
	rerun: boolean,
): GcpConfigure => ({
	...configure,
	opened: { at: nowMs, rerun, seen: saved.setup_reported_at },
	isScriptExpanded: false,
	sinkExisted: shown.applied_logs_enabled === true,
	manualOpen: null,
	isManualTouched: false,
	isPromptShown: false,
	promptCopied: null,
	isConfirmingRemoval: false,
})

/** What a disconnect leaves to clean up: nothing once the last run removed both capabilities. */
export const cleanupEntry = (connector: V2GcpConnector): RemovedConnector | null =>
	connector.applied_logs_enabled === false && connector.applied_metrics_enabled === false
		? null
		: {
				id: connector.id,
				label: gcpScopeLabel(connector),
				hostProjectId: connector.project_id,
				cleanupScript: "",
				reported: !gcpNothingSeen(connector),
			}

/** The Set up step is open and Maple has not confirmed the run, or the first data. */
export const isAwaitingRun = (
	configure: GcpConfigure | null,
	connectors: ReadonlyArray<V2GcpConnector>,
	nowMs: number,
): boolean => {
	if (configure === null || configure.opened === null) return false
	const connector = shownConnector(connectors, configure)
	if (connector === undefined) return false
	if (configure.method === "script") return !runConfirmed(connector, configure.opened, nowMs)
	// Until each capability's first data, or its removal, is confirmed. No run reports on security.
	return Arr.some(
		Arr.filter(CAPABILITY_IDS, (capability) => capability !== "security"),
		(capability) => {
			const applied =
				capability === "logs" ? connector.applied_logs_enabled : connector.applied_metrics_enabled
			return connector[CAPABILITIES[capability].flag] ? applied !== true : applied === true
		},
	)
}

/**
 * How often the status is read: every 10 s while a connection settles, the cleanup dialog waits or
 * the Set up step waits on Google Cloud; every minute otherwise; never without a connection.
 */
export const refreshEveryMs = (
	model: GcpCardModel,
	connectors: ReadonlyArray<V2GcpConnector>,
	nowMs: number,
): number | null => {
	const settling = Arr.some(connectors, (connector) => gcpConnectionState(connector, nowMs) !== "healthy")
	const cleanupOpen =
		model.disconnect !== null &&
		Option.match(Option.fromNullishOr(findConnector(connectors, model.disconnect.id)), {
			onNone: () => false,
			onSome: (connector) => !gcpNothingSeen(connector),
		})
	if (cleanupOpen || isAwaitingRun(model.configure, connectors, nowMs)) return 10_000
	if (connectors.length === 0) return null
	return settling ? 10_000 : 60_000
}
