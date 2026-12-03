---------------------------- MODULE CapacityWait ----------------------------
EXTENDS TLC
\* Abstract capacity wait with a retained queue receipt. No time or owner lease.
VARIABLES state, receipt, successor, possiblyExecuted, stopped
vars == <<state, receipt, successor, possiblyExecuted, stopped>>
Init == /\ state = "pending" /\ receipt = "queued" /\ successor = "none"
        /\ possiblyExecuted = FALSE /\ stopped = FALSE
Claim == /\ state = "pending" /\ ~stopped /\ state' = "claimed"
         /\ UNCHANGED <<receipt, successor, possiblyExecuted, stopped>>
DeferBeforeAdmission == /\ state = "claimed" /\ successor = "none" /\ receipt = "queued" /\ ~stopped
                        /\ state' = "pending"
                        /\ UNCHANGED <<receipt, successor, possiblyExecuted, stopped>>
Admit == /\ state = "claimed" /\ successor = "none" /\ receipt = "queued" /\ ~stopped
         /\ successor' = "running" /\ receipt' = "claimed"
         /\ UNCHANGED <<state, possiblyExecuted, stopped>>
ObserveSubmission == /\ state = "claimed" /\ successor = "running" /\ ~possiblyExecuted
                     /\ possiblyExecuted' = TRUE
                     /\ UNCHANGED <<state, receipt, successor, stopped>>
Finish(s) == /\ state = "claimed" /\ successor = "running" /\ s \in {"done", "failed", "cancelled"}
             /\ successor' = s /\ receipt' \in {receipt, "missing"}
             /\ UNCHANGED <<state, possiblyExecuted, stopped>>
ReceiptLost == /\ state = "claimed" /\ receipt # "missing" /\ receipt' = "missing"
               /\ UNCHANGED <<state, successor, possiblyExecuted, stopped>>
Complete == /\ state = "claimed" /\ successor = "done" /\ receipt = "missing"
            /\ state' = "completed" /\ UNCHANGED <<receipt, successor, possiblyExecuted, stopped>>
ReconcileReceipt == /\ state = "claimed" /\ successor \in {"done", "failed", "cancelled"}
                    /\ receipt # "missing" /\ receipt' = "missing"
                    /\ UNCHANGED <<state, successor, possiblyExecuted, stopped>>
Fail == /\ state = "claimed" /\ successor = "failed" /\ receipt = "missing"
        /\ state' = "failed" /\ UNCHANGED <<receipt, successor, possiblyExecuted, stopped>>
Cancel == /\ state = "claimed" /\ successor = "cancelled" /\ receipt = "missing"
          /\ state' = "cancelled" /\ UNCHANGED <<receipt, successor, possiblyExecuted, stopped>>
\* Atomic failed-successor settlement and retained receipt transfer. A
\* rejection is retryable only with positive proof of no submission.
RetryProvenCapacity(proof) == /\ state = "claimed" /\ successor = "running"
                              /\ receipt = "claimed" /\ proof /\ ~possiblyExecuted /\ ~stopped
                              /\ state' = "pending" /\ receipt' = "queued" /\ successor' = "none"
                              /\ possiblyExecuted' = FALSE /\ UNCHANGED stopped
Stop == /\ state \in {"pending", "claimed"} /\ ~stopped /\ state' = "cancelled" /\ stopped' = TRUE
        /\ UNCHANGED <<receipt, successor, possiblyExecuted>>
Expire == /\ state = "pending" /\ state' = "expired" /\ UNCHANGED <<receipt, successor, possiblyExecuted, stopped>>
Next == Claim \/ DeferBeforeAdmission \/ Admit \/ ObserveSubmission \/ (\E s \in {"done", "failed", "cancelled"}: Finish(s)) \/ ReceiptLost \/ ReconcileReceipt \/ Complete \/ Fail \/ Cancel \/ (\E proof \in BOOLEAN: RetryProvenCapacity(proof)) \/ Stop \/ Expire
Spec == Init /\ [][Next]_vars
TypeOK == /\ state \in {"pending", "claimed", "completed", "failed", "cancelled", "expired"}
          /\ receipt \in {"queued", "claimed", "missing"}
          /\ successor \in {"none", "running", "done", "failed", "cancelled"}
          /\ possiblyExecuted \in BOOLEAN /\ stopped \in BOOLEAN
NoFalseCompletion == state = "completed" => successor = "done" /\ receipt = "missing"
NoLinkedReadmission == state = "pending" => successor = "none"
StopTerminal == stopped => state = "cancelled"
=============================================================================
