# VM agent tests: same "text file busy" exposure outside internal/acp

## Problem

`internal/acp` tests could fail with ETXTBSY when a parallel sibling test forked while an executable
fixture was still open for writing (fixed in `tasks/active/2026-12-31-acp-exec-fixture-text-file-busy.md`
with `writeExecFixture`, which holds `syscall.ForkLock` for reading during the write).

Test packages `internal/server` and `internal/bootstrap` also write executable fixtures
(`os.WriteFile(..., 0o700|0o755)`) and contain `t.Parallel()` tests. No failure has been observed
there yet.

Test packages `internal/deploy`, `machine`, `publish`, `rootlessdocker`, `cache`, `dockersetup`,
`resourcemon`, `samtools` and `sysinfo` also write executable fixtures but have no `t.Parallel()`
tests today; they are exposed only if another test in the same binary forks from a goroutine.

## Acceptance criteria

- [ ] For each package, check whether a test that writes and then runs an executable fixture can
      run alongside a test that forks (a parallel test, or a goroutine started by another test)
- [ ] Where it can, reproduce with a stress run (`-count` high, `-parallel` high), then route the
      writes through a ForkLock-holding helper and show the stress run clean
