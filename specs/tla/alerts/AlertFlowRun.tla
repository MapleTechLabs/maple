------------------------------ MODULE AlertFlowRun ------------------------------
(* One alert_flow_runs row whose token waits on a notify node, advanced by several ticks.
   Mirrors packages/backend/src/services/alerts/AlertFlowRunner.ts and AlertsService.flowAct:
     claimDue     CAS: attempt = seen, due, and unclaimed or claimed longer than the lease ago;
                  sets claimedAt = now, attempt = seen + 1
     flowAct      one transaction: (Fence) lock the run row WHERE attempt = the claim's attempt,
                  stop if it moved; read the deliveries this incident already queued and insert
                  only the missing one. Without the fence the read and the insert are two steps
                  another transaction can run between (READ COMMITTED, no lock)
     finish       CAS: attempt = the claim's attempt; moves the token past notify, clears the claim
   A tick may stall between its claim and its act for longer than the lease (a slow warehouse
   read, a paused isolate), which is when a second tick claims the same run. *)
EXTENDS Naturals

CONSTANTS Ticks,      \* tick invocations that may run the same lane
          LeaseTicks, \* FLOW_RUN_LEASE_MS
          MaxTime,    \* bound on the clock for the checker
          Fence       \* TRUE = flowAct locks the run fenced on the claim's attempt

VARIABLES now, attempt, claimedAt, tokenAtNotify, deliveries, pc, held, seen

vars == <<now, attempt, claimedAt, tokenAtNotify, deliveries, pc, held, seen>>

None == 0 - 0  \* claimedAt = None means unclaimed; times start at 1

Init ==
  /\ now = 1
  /\ attempt = 0
  /\ claimedAt = None
  /\ tokenAtNotify = TRUE
  /\ deliveries = 0
  /\ pc = [t \in Ticks |-> "idle"]
  /\ held = [t \in Ticks |-> 0]
  /\ seen = [t \in Ticks |-> 0]

Claimable == tokenAtNotify /\ (claimedAt = None \/ claimedAt + LeaseTicks <= now)

Claim(t) ==
  /\ pc[t] = "idle"
  /\ Claimable
  /\ attempt' = attempt + 1
  /\ claimedAt' = now
  /\ held' = [held EXCEPT ![t] = attempt + 1]
  /\ pc' = [pc EXCEPT ![t] = IF Fence THEN "act" ELSE "read"]
  /\ UNCHANGED <<now, tokenAtNotify, deliveries, seen>>

\* Fenced: lock, check the attempt, read and insert in one step.
ActFenced(t) ==
  /\ Fence
  /\ pc[t] = "act"
  /\ IF attempt = held[t]
       THEN deliveries' = IF deliveries = 0 THEN 1 ELSE deliveries
       ELSE UNCHANGED deliveries
  /\ pc' = [pc EXCEPT ![t] = "finish"]
  /\ UNCHANGED <<now, attempt, claimedAt, tokenAtNotify, held, seen>>

\* Unfenced: the read and the insert are separate steps.
ActRead(t) ==
  /\ ~Fence
  /\ pc[t] = "read"
  /\ seen' = [seen EXCEPT ![t] = deliveries]
  /\ pc' = [pc EXCEPT ![t] = "write"]
  /\ UNCHANGED <<now, attempt, claimedAt, tokenAtNotify, deliveries, held>>

ActWrite(t) ==
  /\ ~Fence
  /\ pc[t] = "write"
  /\ deliveries' = IF seen[t] = 0 THEN deliveries + 1 ELSE deliveries
  /\ pc' = [pc EXCEPT ![t] = "finish"]
  /\ UNCHANGED <<now, attempt, claimedAt, tokenAtNotify, held, seen>>

Finish(t) ==
  /\ pc[t] = "finish"
  /\ IF attempt = held[t]
       THEN /\ tokenAtNotify' = FALSE
            /\ claimedAt' = None
       ELSE UNCHANGED <<tokenAtNotify, claimedAt>>
  /\ pc' = [pc EXCEPT ![t] = "done"]
  /\ UNCHANGED <<now, attempt, deliveries, held, seen>>

Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<attempt, claimedAt, tokenAtNotify, deliveries, pc, held, seen>>

Next ==
  \/ Tick
  \/ \E t \in Ticks : Claim(t) \/ ActFenced(t) \/ ActRead(t) \/ ActWrite(t) \/ Finish(t)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ now \in 1..MaxTime
  /\ deliveries \in Nat
  /\ pc \in [Ticks -> {"idle", "act", "read", "write", "finish", "done"}]

\* The notify node pages its destination at most once per run.
NoDoubleSend == deliveries <= 1

\* Vacuity: the destination is paged at all.
NeverSent == deliveries = 0
=============================================================================
