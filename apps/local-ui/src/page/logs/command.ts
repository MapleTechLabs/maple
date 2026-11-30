import { readClock } from "@maple/views/data/timing"
import { Message } from "./message"

export const ReadClock = readClock("ReadLogsClock", Message.CompletedReadClock)

export const ReadRefreshClock = readClock("ReadLogsRefreshClock", Message.CompletedReadRefreshClock)
