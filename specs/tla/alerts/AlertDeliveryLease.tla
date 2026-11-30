--------------------------- MODULE AlertDeliveryLease ---------------------------
(* One alert_delivery_events row, drained by several workers.
   Mirrors packages/backend/src/services/alerts/AlertsService.ts:
     claimDeliveryEvent       CAS: queued, or processing with claimExpiresAt <= now
     dispatchDelivery         external send; deadline counted from dispatch, not claim
     finalizeClaimedDelivery  CAS: processing AND claimedBy = worker (no claimedAt fence)
     Effect.catch -> recordFailedAttempt: a finalize error requeues a retry row
   Time is abstract ticks. LeaseTicks = DELIVERY_LEASE_TTL_MS, MaxSendTicks = the
   longest claim-to-finalize time: pre-send checks, transport deadline(s), and the
   resolveLatePage write (retried twice) that runs before the finalize. *)
EXTENDS Naturals

CONSTANTS Workers,               \* worker instances (workerId is per instance)
          LeaseTicks,            \* lease length
          MaxSendTicks,          \* longest claim-to-finalize time
          MaxTime,               \* bound on the clock for TLC
          RequeueOnFinalizeError \* TRUE = today's catch-all requeues after a landed send

VARIABLES now, status, claimedBy, expires, pc, started, sends, retries

vars == <<now, status, claimedBy, expires, pc, started, sends, retries>>

None == "none"

Init ==
  /\ now = 0
  /\ status = "queued"
  /\ claimedBy = None
  /\ expires = 0
  /\ pc = [w \in Workers |-> "idle"]
  /\ started = [w \in Workers |-> 0]
  /\ sends = 0
  /\ retries = 0

Claimable ==
  \/ status = "queued"
  \/ status = "processing" /\ expires <= now

Claim(w) ==
  /\ pc[w] = "idle"
  /\ Claimable
  /\ status' = "processing"
  /\ claimedBy' = w
  /\ expires' = now + LeaseTicks
  /\ started' = [started EXCEPT ![w] = now]
  /\ pc' = [pc EXCEPT ![w] = "sending"]
  /\ UNCHANGED <<now, sends, retries>>

\* The send lands at the provider. Once out, it cannot be recalled.
SendLands(w) ==
  /\ pc[w] = "sending"
  /\ sends' = sends + 1
  /\ pc' = [pc EXCEPT ![w] = "finalize"]
  /\ UNCHANGED <<now, status, claimedBy, expires, started, retries>>

FinalizeOk(w) ==
  /\ pc[w] = "finalize"
  /\ IF status = "processing" /\ claimedBy = w
       THEN /\ status' = "success"
            /\ claimedBy' = None
       ELSE UNCHANGED <<status, claimedBy>>   \* claim lost: held = false, return
  /\ pc' = [pc EXCEPT ![w] = "done"]
  /\ UNCHANGED <<now, expires, started, sends, retries>>

\* The success write throws (DB blip). Today the outer catch records a failed
\* attempt and inserts attemptNumber+1, which is queued and sends again.
FinalizeError(w) ==
  /\ pc[w] = "finalize"
  /\ RequeueOnFinalizeError
  /\ retries = 0
  /\ status = "processing" /\ claimedBy = w
  /\ status' = "queued"          \* the retry row, folded onto the same key
  /\ claimedBy' = None
  /\ retries' = retries + 1
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ UNCHANGED <<now, expires, started, sends>>

\* The clock cannot pass a worker's deadline: by then it has sent and finalized
\* (or timed out, which is a failed attempt and not modelled here).
Tick ==
  /\ now < MaxTime
  /\ \A w \in Workers :
       pc[w] \in {"sending", "finalize"} => now + 1 - started[w] <= MaxSendTicks
  /\ now' = now + 1
  /\ UNCHANGED <<status, claimedBy, expires, pc, started, sends, retries>>

Next ==
  \/ Tick
  \/ \E w \in Workers : Claim(w) \/ SendLands(w) \/ FinalizeOk(w) \/ FinalizeError(w)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ status \in {"queued", "processing", "success"}
  /\ pc \in [Workers -> {"idle", "sending", "finalize", "done"}]
  /\ sends \in Nat

\* A notification reaches the provider at most once.
NoDoubleSend == sends <= 1

\* Vacuity guard: a send must be reachable, or NoDoubleSend proves nothing.
SomeSendReachable == sends = 0
=============================================================================
