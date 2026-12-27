---------------------------- MODULE RolloutFence ----------------------------
EXTENDS FiniteSets, TLC
CONSTANT Roles
VARIABLES fences, writers, phase, offlineTouched, accepted, gateOpen, earlyAdmission, legacy,
          nativeReceipt, nativeSeen, earlyNativeRelease, earlyNativeClaim
rolloutVars == <<fences, writers, phase, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>>
nativeVars == <<nativeReceipt, nativeSeen, earlyNativeRelease, earlyNativeClaim>>
vars == <<rolloutVars, nativeVars>>
Init == /\ fences = {} /\ writers = Roles /\ phase = "admitting"
        /\ offlineTouched = FALSE /\ accepted = FALSE /\ gateOpen = TRUE /\ earlyAdmission = FALSE /\ legacy \in BOOLEAN
        /\ nativeReceipt = "received" /\ nativeSeen = FALSE /\ earlyNativeRelease = FALSE /\ earlyNativeClaim = FALSE
CloseGate == /\ phase = "admitting" /\ gateOpen /\ gateOpen' = FALSE
             /\ UNCHANGED <<fences, writers, phase, offlineTouched, accepted, earlyAdmission, legacy>> /\ UNCHANGED nativeVars
Fence(r) == /\ phase = "admitting" /\ ~gateOpen /\ r \in Roles \ fences /\ fences' = fences \cup {r}
            /\ UNCHANGED <<writers, phase, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED nativeVars
AdmissionFails == /\ phase = "admitting" /\ fences # Roles /\ phase' = "aborted" /\ fences' = {} /\ gateOpen' = TRUE
                  /\ UNCHANGED <<writers, offlineTouched, accepted, earlyAdmission, legacy>> /\ UNCHANGED nativeVars
Stop == /\ phase = "admitting" /\ ~gateOpen /\ fences = Roles /\ phase' = "containing"
        /\ UNCHANGED <<fences, writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED nativeVars
WriterStarts(r) == /\ gateOpen /\ r \in Roles /\ (~legacy \/ r \notin fences) /\ r \notin writers /\ writers' = writers \cup {r}
                   /\ earlyAdmission' = (earlyAdmission \/ ~gateOpen)
                   /\ UNCHANGED <<fences, phase, offlineTouched, accepted, gateOpen, legacy>> /\ UNCHANGED nativeVars
Contain(r) == /\ phase = "containing" /\ r \in writers /\ writers' = writers \ {r}
              /\ UNCHANGED <<fences, phase, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED nativeVars
ContainmentFails == /\ phase = "containing" /\ writers # {} /\ phase' = "unsafe"
                    /\ UNCHANGED <<fences, writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED nativeVars
Offline == /\ phase = "containing" /\ fences = Roles /\ writers = {} /\ phase' = "offline" /\ offlineTouched' = TRUE
           /\ UNCHANGED <<fences, writers, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED nativeVars
Verify == /\ phase = "offline" /\ phase' = "verifying"
          /\ UNCHANGED <<fences, writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED nativeVars
Accept == /\ phase = "verifying" /\ phase' = "healthy" /\ accepted' = TRUE /\ gateOpen' = TRUE
          /\ UNCHANGED <<fences, writers, offlineTouched, earlyAdmission, legacy>> /\ UNCHANGED nativeVars
Rollback == /\ phase \in {"offline", "verifying"} /\ phase' = "rollbackHealthy" /\ gateOpen' = TRUE
            /\ UNCHANGED <<fences, writers, offlineTouched, accepted, earlyAdmission, legacy>> /\ UNCHANGED nativeVars
RollbackFails == /\ phase \in {"offline","verifying"} /\ phase' = "unsafe"
                 /\ UNCHANGED <<fences, writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED nativeVars
Release == /\ phase \in {"healthy", "rollbackHealthy"} /\ fences = Roles /\ fences' = {} /\ phase' = "released"
           /\ UNCHANGED <<writers, offlineTouched, accepted, gateOpen, earlyAdmission, legacy>> /\ UNCHANGED nativeVars
\* One exact native receipt, initially accepted but not dispatched.
\* Refusal is proven before Run/queue ownership; joining the original local
\* admission clears its seen marker before received becomes visible again.
NativeClaim == /\ gateOpen /\ nativeReceipt = "received"
               /\ nativeReceipt' = "dispatching" /\ nativeSeen' = TRUE
               /\ earlyNativeClaim' = (earlyNativeClaim \/ ~gateOpen)
               /\ UNCHANGED <<rolloutVars, earlyNativeRelease>>
NativeRefuse == /\ ~gateOpen /\ nativeReceipt = "dispatching" /\ nativeReceipt' = "refused"
                /\ UNCHANGED <<rolloutVars,nativeSeen,earlyNativeRelease,earlyNativeClaim>>
NativeJoin == /\ nativeReceipt = "refused" /\ nativeReceipt' = "joined" /\ nativeSeen' = FALSE
              /\ UNCHANGED <<rolloutVars,earlyNativeRelease,earlyNativeClaim>>
NativeRequeue == /\ nativeReceipt = "joined" /\ ~nativeSeen /\ nativeReceipt' = "received"
                 /\ earlyNativeRelease' = (earlyNativeRelease \/ nativeReceipt # "joined" \/ nativeSeen)
                 /\ UNCHANGED <<rolloutVars,nativeSeen,earlyNativeClaim>>
NativeOwn == /\ gateOpen /\ nativeReceipt = "dispatching" /\ nativeReceipt' = "owned"
             /\ UNCHANGED <<rolloutVars,nativeSeen,earlyNativeRelease,earlyNativeClaim>>
Next == CloseGate \/ (\E r \in Roles: Fence(r) \/ WriterStarts(r) \/ Contain(r)) \/ AdmissionFails \/ Stop \/ ContainmentFails \/ Offline \/ Verify \/ Accept \/ Rollback \/ RollbackFails \/ Release \/ NativeClaim \/ NativeRefuse \/ NativeJoin \/ NativeRequeue \/ NativeOwn \/ (phase \in {"aborted", "unsafe", "released"} /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars
TypeOK == /\ fences \subseteq Roles /\ writers \subseteq Roles
          /\ phase \in {"admitting", "aborted", "containing", "offline", "verifying", "healthy", "rollbackHealthy", "unsafe", "released"}
          /\ offlineTouched \in BOOLEAN /\ accepted \in BOOLEAN /\ gateOpen \in BOOLEAN /\ earlyAdmission \in BOOLEAN /\ legacy \in BOOLEAN
          /\ nativeReceipt \in {"received","dispatching","refused","joined","owned"}
          /\ nativeSeen \in BOOLEAN /\ earlyNativeRelease \in BOOLEAN /\ earlyNativeClaim \in BOOLEAN
OfflineExclusive == phase = "offline" => fences = Roles /\ writers = {}
UnsafeRetainsFence == phase = "unsafe" => fences = Roles
AcceptedOnlyAfterOffline == accepted => offlineTouched
NoAdmissionUnderGate == ~earlyAdmission
GateClosedThroughVerification == phase \in {"containing","offline","verifying","unsafe"} => ~gateOpen
NoNativeReleaseBeforeJoin == ~earlyNativeRelease
NoNativeClaimUnderGate == ~earlyNativeClaim
ReleasedNativeMarkerClear == nativeReceipt = "received" => ~nativeSeen
=============================================================================
