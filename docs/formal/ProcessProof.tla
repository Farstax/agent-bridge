----------------------------- MODULE ProcessProof -----------------------------
EXTENDS TLC
\* One Run-owned process after the provider turn has ended. A process may clear
\* its environment, but keeps the inherited limit until it exits. Observation
\* loss is not evidence of absence. Deliberately dropping both markers is out
\* of scope, as are PID reuse between the last check and signal and other users.
VARIABLES alive, environment, limit, proof, fenced
vars == <<alive, environment, limit, proof, fenced>>
Init == /\ alive = TRUE /\ environment = TRUE /\ limit = TRUE
        /\ proof = FALSE /\ fenced = TRUE
CleanEnvironment == /\ alive /\ environment /\ environment' = FALSE
                    /\ UNCHANGED <<alive, limit, proof, fenced>>
Exit == /\ alive /\ alive' = FALSE /\ proof' = FALSE
        /\ UNCHANGED <<environment, limit, fenced>>
Observe == /\ fenced /\ ~proof
           /\ proof' = ~(alive /\ (environment \/ limit))
           /\ UNCHANGED <<alive, environment, limit, fenced>>
LoseObservation == /\ fenced /\ ~proof
                   /\ UNCHANGED vars
Release == /\ fenced /\ proof /\ fenced' = FALSE
           /\ UNCHANGED <<alive, environment, limit, proof>>
Next == CleanEnvironment \/ Exit \/ Observe \/ LoseObservation \/ Release
Spec == Init /\ [][Next]_vars /\ WF_vars(Exit) /\ WF_vars(Observe) /\ WF_vars(Release)
NoFalseRelease == alive => fenced
EventuallyReleased == <> (~fenced)
=============================================================================
