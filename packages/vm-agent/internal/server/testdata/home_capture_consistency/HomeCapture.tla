---------------------------- MODULE HomeCapture ----------------------------
EXTENDS Naturals
CONSTANT Unsafe
VARIABLES phase, revision, complete, startRevision, readComplete, dirty, saved,
          retrying, ticks
vars == <<phase, revision, complete, startRevision, readComplete, dirty, saved,
          retrying, ticks>>
Init == /\ phase = "start" /\ revision = 0 /\ complete = TRUE
        /\ startRevision = 0 /\ readComplete = FALSE /\ dirty = FALSE
        /\ saved = FALSE /\ retrying = FALSE /\ ticks = 0
Begin == /\ phase = "start" /\ phase' = "read"
         /\ startRevision' = revision /\ readComplete' = complete /\ dirty' = FALSE
         /\ UNCHANGED <<revision, complete, saved, retrying, ticks>>
Write == /\ phase \in {"start", "read", "checked"} /\ revision < 3
         /\ revision' = revision + 1 /\ complete' = ~complete
         /\ dirty' = IF phase = "read" THEN TRUE ELSE dirty
         /\ UNCHANGED <<phase, startRevision, readComplete, saved, retrying, ticks>>
Check == /\ phase = "read"
         /\ phase' = IF Unsafe \/ (~dirty /\ readComplete) THEN "checked" ELSE "retry"
         /\ UNCHANGED <<revision, complete, startRevision, readComplete, dirty, saved, retrying, ticks>>
Retry == /\ phase = "retry" /\ ticks < 3 /\ phase' = "start" /\ retrying' = TRUE
         /\ UNCHANGED <<revision, complete, startRevision, readComplete, dirty, saved, ticks>>
Tick == /\ retrying /\ ticks < 3 /\ ticks' = ticks + 1
        /\ UNCHANGED <<phase, revision, complete, startRevision, readComplete, dirty, saved, retrying>>
Expire == /\ retrying /\ ticks = 3 /\ phase \notin {"done", "failed"}
          /\ phase' = "failed"
          /\ UNCHANGED <<revision, complete, startRevision, readComplete, dirty, saved, retrying, ticks>>
Publish == /\ phase = "checked" /\ (~retrying \/ ticks < 3)
           /\ phase' = "done" /\ saved' = TRUE
           /\ UNCHANGED <<revision, complete, startRevision, readComplete, dirty, retrying, ticks>>
Terminal == /\ phase \in {"done", "failed"} /\ UNCHANGED vars
Next == Begin \/ Write \/ Check \/ Retry \/ Tick \/ Expire \/ Publish \/ Terminal
Spec == Init /\ [][Next]_vars /\ WF_vars(Begin) /\ WF_vars(Check)
        /\ WF_vars(Retry) /\ WF_vars(Tick) /\ WF_vars(Expire) /\ WF_vars(Publish)
Consistent == saved => (~dirty /\ readComplete)
Terminates == <> (phase \in {"done", "failed"})
=============================================================================
