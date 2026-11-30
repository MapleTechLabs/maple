import { Stream } from "effect"
import * as LogsStream from "../../ui/logs/logs-stream"
import { Message } from "./message"
import type { Model } from "./model"

/** List navigation and the →/← expand hotkeys; hosts subscribe while `hasRows` holds. */
export const navigationKeys: Stream.Stream<Message> = Stream.map(LogsStream.navigationKeys, (message) =>
	Message.GotStreamMessage({ message }),
)

export const hasRows = (model: Model): boolean => model.stream.rows.length > 0
