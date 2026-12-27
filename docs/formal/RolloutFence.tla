---------------------------- MODULE RolloutFence ----------------------------
EXTENDS FiniteSets, TLC
CONSTANT Roles
VARIABLES fences, writers, phase, offlineTouched, accepted, gateOpen, earlyAdmission, legacy
vars == <<fences, writers, phase, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>>
Init == /\ fences = {} /\ writers = Roles /\ phase = "admitting"
        /\ offlineTouched = FALSE /\ accepted = FALSE /\ gateOpen = TRUE /\ earlyAdmission = FALSE /\ legacy \in BOOLEAN
CloseGate == /\ phase = "admitting" /\ gateOpen /\ gateOpen' = FALSE
             /\ UNCHANGED <<fences, writers, phase, offlineTouched, accepted, earlyAdmission, legacy>>
Fence(r) == /\ phase = "admitting" /\ ~gateOpen /\ r \in Roles \ fences /\ fences' = fences \cup {r}
            /\ UNCHANGED <<writers, phase, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>>
AdmissionFails == /\ phase = "admitting" /\ fences # Roles /\ phase' = "aborted" /\ fences' = {} /\ gateOpen' = TRUE
                  /\ UNCHANGED <<writers, offlineTouched, accepted, earlyAdmission, legacy>>
Stop == /\ phase = "admitting" /\ ~gateOpen /\ fences = Roles /\ phase' = "containing"
        /\ UNCHANGED <<fences, writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>>
WriterStarts(r) == /\ gateOpen /\ r \in Roles /\ (~legacy \/ r \notin fences) /\ r \notin writers /\ writers' = writers \cup {r}
                   /\ earlyAdmission' = (earlyAdmission \/ ~gateOpen)
                   /\ UNCHANGED <<fences, phase, offlineTouched, accepted, gateOpen, legacy>>
Contain(r) == /\ phase = "containing" /\ r \in writers /\ writers' = writers \ {r}
              /\ UNCHANGED <<fences, phase, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>>
ContainmentFails == /\ phase = "containing" /\ writers # {} /\ phase' = "unsafe"
                    /\ UNCHANGED <<fences, writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>>
Offline == /\ phase = "containing" /\ fences = Roles /\ writers = {} /\ phase' = "offline" /\ offlineTouched' = TRUE
           /\ UNCHANGED <<fences, writers, accepted, gateOpen, earlyAdmission, legacy>>
Verify == /\ phase = "offline" /\ phase' = "verifying"
          /\ UNCHANGED <<fences, writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>>
Accept == /\ phase = "verifying" /\ phase' = "healthy" /\ accepted' = TRUE /\ gateOpen' = TRUE
          /\ UNCHANGED <<fences, writers, offlineTouched, earlyAdmission, legacy>>
Rollback == /\ phase \in {"offline", "verifying"} /\ phase' = "rollbackHealthy" /\ gateOpen' = TRUE
            /\ UNCHANGED <<fences, writers, offlineTouched, accepted, earlyAdmission, legacy>>
RollbackFails == /\ phase \in {"offline","verifying"} /\ phase' = "unsafe"
                 /\ UNCHANGED <<fences, writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>>
Release == /\ phase \in {"healthy", "rollbackHealthy"} /\ fences = Roles /\ fences' = {} /\ phase' = "released"
           /\ UNCHANGED <<writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>>
Next == CloseGate \/ (\E r \in Roles: Fence(r) \/ WriterStarts(r) \/ Contain(r)) \/ AdmissionFails \/ Stop \/ ContainmentFails \/ Offline \/ Verify \/ Accept \/ Rollback \/ RollbackFails \/ Release \/ (phase \in {"aborted", "unsafe", "released"} /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars
TypeOK == /\ fences \subseteq Roles /\ writers \subseteq Roles
          /\ phase \in {"admitting", "aborted", "containing", "offline", "verifying", "healthy", "rollbackHealthy", "unsafe", "released"}
          /\ offlineTouched \in BOOLEAN /\ accepted \in BOOLEAN /\ gateOpen \in BOOLEAN /\ earlyAdmission \in BOOLEAN /\ legacy \in BOOLEAN
OfflineExclusive == phase = "offline" => fences = Roles /\ writers = {}
UnsafeRetainsFence == phase = "unsafe" => fences = Roles
AcceptedOnlyAfterOffline == accepted => offlineTouched
NoAdmissionUnderGate == ~earlyAdmission
GateClosedThroughVerification == phase \in {"containing","offline","verifying","unsafe"} => ~gateOpen
=============================================================================
