---------------------- MODULE NativeRepairRollback ----------------------
CONSTANT ProtectRepair
VARIABLES binary, captured, repair, owner, undone
vars == <<binary, captured, repair, owner, undone>>
Init == /\ binary = "new" /\ captured = "none" /\ repair = "ready"
        /\ owner = "none" /\ undone = FALSE
ReadRepair == /\ repair = "ready" /\ owner = "none"
              /\ captured' = binary /\ repair' = "read"
              /\ owner' = IF ProtectRepair THEN "repair" ELSE "none"
              /\ UNCHANGED <<binary, undone>>
PublishRepair == /\ repair = "read" /\ binary' = captured
                 /\ repair' = "done" /\ owner' = "none"
                 /\ UNCHANGED <<captured, undone>>
Rollback == /\ ~undone /\ owner = "none"
            /\ binary' = "old" /\ undone' = TRUE
            /\ UNCHANGED <<captured, repair, owner>>
Done == repair = "done" /\ undone
Next == ReadRepair \/ PublishRepair \/ Rollback \/ (Done /\ UNCHANGED vars)
RollbackWins == undone => binary = "old"
Complete == <>Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
=============================================================================
