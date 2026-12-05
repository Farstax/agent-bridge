--------------------------- MODULE ResidentDiscovery ---------------------------
EXTENDS Naturals, FiniteSets, TLC
\* A is held in containment indefinitely. B is accepted at startup; C arrives
\* later. One other provider slot remains available to the resident worker.
CONSTANTS A, B, C
Lanes == {A, B, C}
VARIABLES queued, discovered, active, done, arrived
vars == <<queued, discovered, active, done, arrived>>
Init == /\ queued = {B}
        /\ discovered = {}
        /\ active = {A}
        /\ done = {}
        /\ arrived = FALSE
Arrive == /\ ~arrived
          /\ arrived' = TRUE
          /\ queued' = queued \cup {C}
          /\ UNCHANGED <<discovered, active, done>>
Discover == /\ queued \ discovered # {}
            /\ discovered' = discovered \cup queued
            /\ UNCHANGED <<queued, active, done, arrived>>
Start(lane) == /\ lane \in queued \cap discovered
               /\ Cardinality(active) < 2
               /\ queued' = queued \ {lane}
               /\ discovered' = discovered \ {lane}
               /\ active' = active \cup {lane}
               /\ UNCHANGED <<done, arrived>>
Finish(lane) == /\ lane \in active \ {A}
                /\ active' = active \ {lane}
                /\ done' = done \cup {lane}
                /\ UNCHANGED <<queued, discovered, arrived>>
Next == Arrive \/ Discover \/ (\E lane \in {B, C}: Start(lane) \/ Finish(lane))
Spec == Init /\ [][Next]_vars /\ WF_vars(Arrive) /\ WF_vars(Discover)
        /\ \A lane \in {B, C}: WF_vars(Start(lane)) /\ WF_vars(Finish(lane))
TypeOK == /\ queued \subseteq Lanes /\ discovered \subseteq Lanes
          /\ active \subseteq Lanes /\ done \subseteq Lanes /\ arrived \in BOOLEAN
Safety == /\ Cardinality(active) <= 2 /\ A \in active
          /\ queued \cap active = {} /\ done \cap (queued \cup active) = {}
Progress == <> (B \in done /\ C \in done)
=============================================================================
