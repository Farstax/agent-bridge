----------------------------- MODULE ProcessProof -----------------------------
EXTENDS TLC
\* A single process and an unrelated process-table entry. An unobserved process
\* whose environment cannot be read and whose limit no longer matches cannot be
\* attributed. Once observed, uncertainty retains the fence until exit.
VARIABLES alive, environment, readable, limit, known, proof, fenced, churn
vars == <<alive, environment, readable, limit, known, proof, fenced, churn>>
Init == /\ alive = TRUE /\ environment = TRUE /\ readable = TRUE
        /\ limit = TRUE /\ known = FALSE /\ proof = FALSE
        /\ fenced = TRUE /\ churn = FALSE
CleanEnvironment == /\ alive /\ environment /\ environment' = FALSE
                    /\ UNCHANGED <<alive, readable, limit, known, proof, fenced, churn>>
HideEnvironment == /\ alive /\ readable /\ readable' = FALSE
                   /\ UNCHANGED <<alive, environment, limit, known, proof, fenced, churn>>
ResetLimit == /\ alive /\ limit /\ limit' = FALSE
              /\ UNCHANGED <<alive, environment, readable, known, proof, fenced, churn>>
Exit == /\ alive /\ alive' = FALSE
        /\ UNCHANGED <<environment, readable, limit, known, proof, fenced, churn>>
Observe == /\ fenced /\ ~proof
           /\ IF alive /\ ((environment /\ readable) \/ limit)
                 THEN /\ known' = TRUE /\ proof' = FALSE
                 ELSE /\ known' = known /\ proof' = (~alive \/ ~known)
           /\ UNCHANGED <<alive, environment, readable, limit, fenced, churn>>
\* Both observable markers can be absent after independent handoff. Their
\* absence alone does not prove intent or an independent lifecycle.
MarkersRemoved == /\ alive /\ known /\ readable /\ ~environment /\ ~limit
                  /\ known' = FALSE
                  /\ UNCHANGED <<alive, environment, readable, limit, proof, fenced, churn>>
UnrelatedChurn == /\ churn' = ~churn
                  /\ UNCHANGED <<alive, environment, readable, limit, known, proof, fenced>>
Release == /\ fenced /\ proof /\ fenced' = FALSE
           /\ UNCHANGED <<alive, environment, readable, limit, known, proof, churn>>
Next == CleanEnvironment \/ HideEnvironment \/ ResetLimit \/ Exit \/ Observe \/ MarkersRemoved \/ UnrelatedChurn \/ Release
Spec == Init /\ [][Next]_vars /\ WF_vars(Exit) /\ WF_vars(Observe) /\ WF_vars(Release)
KnownOwnerFenced == (known /\ alive) => fenced
EventuallyReleased == <> (~fenced)
UnknownDoesNotBlock == []((fenced /\ ~known /\ ~readable /\ ~limit) => <> (~fenced))
=============================================================================
