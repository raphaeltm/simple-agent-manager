---- MODULE DisposableReboot ----
EXTENDS Naturals, FiniteSets
VARIABLES claim, pc, admitted, identity, sent, outcome, boot, heartbeat, recovered, expired
vars == <<claim, pc, admitted, identity, sent, outcome, boot, heartbeat, recovered, expired>>
Callers == {1, 2}
Init == /\ claim = 0 /\ pc = [i \in Callers |-> "new"]
        /\ admitted = FALSE /\ identity = "test" /\ sent = 0
        /\ outcome = "none" /\ boot = "none" /\ heartbeat = FALSE
        /\ recovered = FALSE /\ expired = FALSE
Claim(i) == /\ pc[i] = "new"
            /\ pc' = [pc EXCEPT ![i] = IF claim = 0 /\ ~admitted /\ identity = "test"
                                     THEN "claimed" ELSE "done"]
            /\ claim' = IF claim = 0 /\ ~admitted /\ identity = "test" THEN i ELSE claim
            /\ UNCHANGED <<admitted, identity, sent, outcome, boot, heartbeat, recovered, expired>>
Admit == /\ ~admitted /\ claim = 0 /\ admitted' = TRUE
         /\ UNCHANGED <<claim, pc, identity, sent, outcome, boot, heartbeat, recovered, expired>>
Replace == /\ identity = "test" /\ identity' = "foreign"
           /\ UNCHANGED <<claim, pc, admitted, sent, outcome, boot, heartbeat, recovered, expired>>
Send(i) == /\ pc[i] = "claimed" /\ identity = "test" /\ ~expired
           /\ pc' = [pc EXCEPT ![i] = "sent"] /\ sent' = sent + 1 /\ outcome' = "dispatched"
           /\ UNCHANGED <<claim, admitted, identity, boot, heartbeat, recovered, expired>>
Interrupt(i) == /\ pc[i] \in {"claimed", "sent"}
                /\ pc' = [pc EXCEPT ![i] = "done"]
                /\ UNCHANGED <<claim, admitted, identity, sent, outcome, boot, heartbeat, recovered, expired>>
BeginOperation == /\ outcome = "dispatched" /\ outcome' = "pending"
                  /\ UNCHANGED <<claim, pc, admitted, identity, sent, boot, heartbeat, recovered, expired>>
UnrelatedBoot == /\ outcome \in {"none", "dispatched"} /\ boot = "none" /\ boot' = "beforeOperation"
                 /\ UNCHANGED <<claim, pc, admitted, identity, sent, outcome, heartbeat, recovered, expired>>
Provider == /\ outcome = "pending" /\ outcome' \in {"complete", "failed"}
            /\ UNCHANGED <<claim, pc, admitted, identity, sent, boot, heartbeat, recovered, expired>>
Boot == /\ outcome = "complete" /\ boot # "afterOperation" /\ boot' = "afterOperation"
        /\ UNCHANGED <<claim, pc, admitted, identity, sent, outcome, heartbeat, recovered, expired>>
Heartbeat == /\ boot = "afterOperation" /\ ~heartbeat /\ heartbeat' = TRUE
             /\ UNCHANGED <<claim, pc, admitted, identity, sent, outcome, boot, recovered, expired>>
Recover == /\ outcome = "complete" /\ boot = "afterOperation" /\ heartbeat /\ identity = "test"
           /\ ~expired /\ ~recovered /\ recovered' = TRUE
           /\ UNCHANGED <<claim, pc, admitted, identity, sent, outcome, boot, heartbeat, expired>>
Timeout == /\ ~expired /\ expired' = TRUE
           /\ pc' = [i \in Callers |-> "done"]
           /\ UNCHANGED <<claim, admitted, identity, sent, outcome, boot, heartbeat, recovered>>
Done == /\ expired /\ UNCHANGED vars
Next == (\E i \in Callers : Claim(i) \/ Send(i) \/ Interrupt(i))
        \/ Admit \/ Replace \/ BeginOperation \/ UnrelatedBoot \/ Provider \/ Boot \/ Heartbeat \/ Recover \/ Timeout \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Timeout)
AtMostOnce == sent <= 1
NoSharing == sent > 0 => ~admitted
RecoveryEvidence == recovered => sent = 1 /\ outcome = "complete" /\ boot = "afterOperation" /\ heartbeat
BoundedExit == <>expired
====
