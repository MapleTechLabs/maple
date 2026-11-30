--------------------------- MODULE AlertDeliveryLease ---------------------------
(* One alert_delivery_events row, drained by several workers.
   Mirrors packages/backend/src/services/alerts/AlertsService.ts:
     claimDeliveryEvent       CAS: queued, or processing with claimExpiresAt <= now
     keepDeliveryLease        forked after the claim: every TTL/3, CAS claimExpiresAt =
                              now + TTL WHERE processing AND claimedBy = worker; a failed
                              write is swallowed (orElseSucceed) and the send goes on
     dispatchDelivery         external send; deadline counted from dispatch, not claim
     finalizeClaimedDelivery  CAS: processing AND claimedBy = worker (no claimedAt fence)
     Effect.catch -> recordFailedAttempt: a finalize error requeues a retry row
   Time is abstract ticks. LeaseTicks = DELIVERY_LEASE_TTL_MS, MaxSendTicks = the
   longest claim-to-finalize time: pre-send checks, transport deadline(s), and the
   resolveLatePage write (retried twice) that runs before the finalize. With Renew,
   one tick is the renewal interval, so LeaseTicks = 3 matches TTL/3. *)
EXTENDS Naturals

CONSTANTS Workers,                \* worker instances (workerId is per instance)
          LeaseTicks,             \* lease length
          MaxSendTicks,           \* longest claim-to-finalize time
          MaxTime,                \* bound on the clock for the checker
          RequeueOnFinalizeError, \* TRUE = the old catch-all requeues after a landed send
          Renew,                  \* TRUE = keepDeliveryLease runs while the claim is held
          MaxRenewFailures        \* renewal writes in a row that may fail (DB blip)

VARIABLES now, status, claimedBy, expires, pc, started, sends, retries,
          renewTried, renewFails

vars == <<now, status, claimedBy, expires, pc, started, sends, retries,
          renewTried, renewFails>>

None == "none"

Working(w) == pc[w] \in {"sending", "finalize"}

Init ==
  /\ now = 0
  /\ status = "queued"
  /\ claimedBy = None
  /\ expires = 0
  /\ pc = [w \in Workers |-> "idle"]
  /\ started = [w \in Workers |-> 0]
  /\ sends = 0
  /\ retries = 0
  /\ renewTried = [w \in Workers |-> FALSE]
  /\ renewFails = 0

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
  /\ renewTried' = [renewTried EXCEPT ![w] = TRUE]   \* the claim itself sets the lease
  /\ UNCHANGED <<now, sends, retries, renewFails>>

\* keepDeliveryLease: the renewal write lands. A lost claim matches no row and ends the loop.
RenewOk(w) ==
  /\ Renew
  /\ Working(w)
  /\ ~renewTried[w]
  /\ IF status = "processing" /\ claimedBy = w
       THEN expires' = now + LeaseTicks
       ELSE UNCHANGED expires
  /\ renewTried' = [renewTried EXCEPT ![w] = TRUE]
  /\ renewFails' = 0
  /\ UNCHANGED <<now, status, claimedBy, pc, started, sends, retries>>

\* The renewal write fails; orElseSucceed(true) keeps the loop and the send going.
RenewFail(w) ==
  /\ Renew
  /\ Working(w)
  /\ ~renewTried[w]
  /\ renewFails < MaxRenewFailures
  /\ renewTried' = [renewTried EXCEPT ![w] = TRUE]
  /\ renewFails' = renewFails + 1
  /\ UNCHANGED <<now, status, claimedBy, expires, pc, started, sends, retries>>

\* The send lands at the provider. Once out, it cannot be recalled.
SendLands(w) ==
  /\ pc[w] = "sending"
  /\ sends' = sends + 1
  /\ pc' = [pc EXCEPT ![w] = "finalize"]
  /\ UNCHANGED <<now, status, claimedBy, expires, started, retries, renewTried, renewFails>>

FinalizeOk(w) ==
  /\ pc[w] = "finalize"
  /\ IF status = "processing" /\ claimedBy = w
       THEN /\ status' = "success"
            /\ claimedBy' = None
       ELSE UNCHANGED <<status, claimedBy>>   \* claim lost: held = false, return
  /\ pc' = [pc EXCEPT ![w] = "done"]
  /\ UNCHANGED <<now, expires, started, sends, retries, renewTried, renewFails>>

\* The success write throws (DB blip). The old outer catch recorded a failed
\* attempt and inserted attemptNumber+1, which is queued and sends again.
FinalizeError(w) ==
  /\ pc[w] = "finalize"
  /\ RequeueOnFinalizeError
  /\ retries = 0
  /\ status = "processing" /\ claimedBy = w
  /\ status' = "queued"          \* the retry row, folded onto the same key
  /\ claimedBy' = None
  /\ retries' = retries + 1
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ UNCHANGED <<now, expires, started, sends, renewTried, renewFails>>

\* The clock cannot pass a worker's deadline: by then it has sent and finalized
\* (or timed out, which is a failed attempt and not modelled here). With Renew,
\* it cannot pass a renewal interval in which a working worker made no attempt.
Tick ==
  /\ now < MaxTime
  /\ \A w \in Workers :
       Working(w) => now + 1 - started[w] <= MaxSendTicks
  /\ Renew => \A w \in Workers : Working(w) => renewTried[w]
  /\ now' = now + 1
  /\ renewTried' = [w \in Workers |-> FALSE]
  /\ UNCHANGED <<status, claimedBy, expires, pc, started, sends, retries, renewFails>>

Next ==
  \/ Tick
  \/ \E w \in Workers :
       \/ Claim(w) \/ RenewOk(w) \/ RenewFail(w)
       \/ SendLands(w) \/ FinalizeOk(w) \/ FinalizeError(w)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ status \in {"queued", "processing", "success"}
  /\ pc \in [Workers -> {"idle", "sending", "finalize", "done"}]
  /\ sends \in Nat
  /\ renewFails \in 0..MaxRenewFailures

\* A notification reaches the provider at most once.
NoDoubleSend == sends <= 1

\* Vacuity guard: a send must be reachable, or NoDoubleSend proves nothing.
SomeSendReachable == sends = 0
=============================================================================
