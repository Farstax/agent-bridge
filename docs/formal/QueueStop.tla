---------------------------- MODULE QueueStop ----------------------------
EXTENDS Naturals, TLC
\* One accepted item, one admission epoch, distinct lane acquisitions.
\* Explicit capacity/augmentation successor transfer is outside this epoch.
\* Atomic actions abstract SQLite transactions; external effects and process
\* containment are not proved here. InterruptContained assumes containment.
CONSTANT Owners, None
VARIABLES queue, lane, claim, stop, run, link, starts, startsAfterStop, cancelRequested, staleAdmission
vars == <<queue, lane, claim, stop, run, link, starts, startsAfterStop, cancelRequested, staleAdmission>>
Init == /\ queue = "queued" /\ lane = None /\ claim = None /\ stop = FALSE
        /\ run = "none" /\ link = FALSE /\ starts = 0 /\ startsAfterStop = FALSE
        /\ cancelRequested = FALSE /\ staleAdmission = FALSE
Acquire(o) == /\ lane = None /\ o \in Owners /\ lane' = o
              /\ UNCHANGED <<queue, claim, stop, run, link, starts, startsAfterStop, cancelRequested, staleAdmission>>
Claim(o) == /\ lane = o /\ queue = "queued" /\ ~stop
            /\ queue' = "claimed" /\ claim' = o
            /\ UNCHANGED <<lane, stop, run, link, starts, startsAfterStop, cancelRequested, staleAdmission>>
LoseLane == /\ lane # None /\ lane' = None
            /\ UNCHANGED <<queue, claim, stop, run, link, starts, startsAfterStop, cancelRequested, staleAdmission>>
Recover(o) == /\ lane = o /\ queue = "claimed" /\ claim # o /\ ~stop
              /\ queue' = "queued" /\ claim' = None
              /\ UNCHANGED <<lane, stop, run, link, starts, startsAfterStop, cancelRequested, staleAdmission>>
AdmissionRollback(o) == /\ lane = o /\ queue = "claimed" /\ claim = o /\ ~stop /\ ~link
                        /\ queue' = "queued" /\ claim' = None
                        /\ UNCHANGED <<lane, stop, run, link, starts, startsAfterStop, cancelRequested, staleAdmission>>
\* Link is committed in the same transaction as the Run, before dispatch.
Admit(o) == /\ lane = o /\ queue = "claimed" /\ claim = o /\ ~stop /\ ~link
            /\ run' = "running" /\ link' = TRUE
            /\ starts' = starts + 1 /\ startsAfterStop' = (startsAfterStop \/ stop)
            /\ staleAdmission' = (lane # claim)
            /\ UNCHANGED <<queue, lane, claim, stop, cancelRequested>>
Stop == /\ ~stop /\ stop' = TRUE /\ queue' = "discarded" /\ claim' = None
        /\ cancelRequested' = (run = "running")
        /\ UNCHANGED <<lane, run, link, starts, startsAfterStop, staleAdmission>>
\* A contained interruption can settle a Run while its receipt survives.
InterruptContained == /\ lane = None /\ run = "running"
                      /\ run' = "failed"
                      /\ UNCHANGED <<queue, lane, claim, stop, link, starts, startsAfterStop, cancelRequested, staleAdmission>>
Finish(o, s) == /\ lane = o /\ queue = "claimed" /\ claim = o /\ link /\ run = "running" /\ ~stop
                /\ s \in {"done", "failed", "cancelled"}
                /\ run' = s /\ queue' = "retired" /\ claim' = None
                /\ UNCHANGED <<lane, stop, link, starts, startsAfterStop, cancelRequested, staleAdmission>>
FinishStopped == /\ stop /\ run = "running" /\ run' = "cancelled"
                 /\ UNCHANGED <<queue, lane, claim, stop, link, starts, startsAfterStop, cancelRequested, staleAdmission>>
\* The replacement claimant consumes terminal evidence, not the original prompt.
Retire(o) == /\ lane = o /\ queue = "claimed" /\ claim = o /\ link /\ ~stop
             /\ run \in {"done", "failed", "cancelled"}
             /\ queue' = "retired" /\ claim' = None
             /\ UNCHANGED <<lane, stop, run, link, starts, startsAfterStop, cancelRequested, staleAdmission>>
Next == (\E o \in Owners: Acquire(o) \/ Claim(o) \/ Recover(o) \/ AdmissionRollback(o)
                          \/ Admit(o) \/ Retire(o) \/ (\E s \in {"done", "failed", "cancelled"}: Finish(o,s)))
        \/ LoseLane \/ Stop \/ InterruptContained \/ FinishStopped
Spec == Init /\ [][Next]_vars
TypeOK == /\ queue \in {"queued", "claimed", "discarded", "retired"}
          /\ lane \in Owners \cup {None} /\ claim \in Owners \cup {None}
          /\ stop \in BOOLEAN /\ run \in {"none", "running", "done", "failed", "cancelled"}
          /\ link \in BOOLEAN /\ starts \in Nat /\ startsAfterStop \in BOOLEAN
          /\ cancelRequested \in BOOLEAN /\ staleAdmission \in BOOLEAN
NoStaleAdmission == ~staleAdmission
AtMostOneRun == starts <= 1
NoAdmissionAfterStop == ~startsAfterStop
StopSignalsActive == stop /\ run = "running" => cancelRequested
AdmissionLinked == link <=> (run # "none")
NoUnadmittedRetirement == queue = "retired" => link /\ run \in {"done", "failed", "cancelled"}
=============================================================================
