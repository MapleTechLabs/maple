import type { V2AwsConnection, V2AwsIntegration } from "@maple/domain/http/v2"
import { Option, Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { type ProviderEnv } from "../../../../integrations/model/provider"

// The AWS card's state changes, as the AWS module's update.

type Status = V2AwsIntegration

type Env = ProviderEnv<Status>

type Slot = Env["status"]

const statusIn = (slot: Slot): Status | null => Option.getOrNull(AsyncData.getData(slot.data))

const connectionsIn = (slot: Slot): ReadonlyArray<V2AwsConnection> => statusIn(slot)?.connections ?? []

/** A verified connection streams metrics: its deliveries and what they stored keep moving. */
export const isAwsStreaming = (slot: Slot): boolean =>
	Arr.some(
		connectionsIn(slot),
		(connection) => connection.verified_at !== null && connection.metric_stream !== null,
	)
