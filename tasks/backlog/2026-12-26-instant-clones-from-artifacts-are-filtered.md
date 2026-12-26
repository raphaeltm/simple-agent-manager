# Instant workspaces still filter clones from Cloudflare Artifacts

Measured on a staging VM for PR #3272: cloning one repository of 1.6 GB history from Cloudflare Artifacts
took 57-60 s with `--filter=blob:none` and 29-50 s without. VMs therefore filter only the hosts in
`gitrepo.CloneFilterSpeedsUp`. Instant workspaces filter every host (`cloneStandaloneRepository`), and were
**not** measured: their network and disk differ, and the clone runs inside a request deadline.

## Acceptance criteria

- [ ] Clone times on an Instant workspace from Artifacts, filtered and full, for a small and a large repository
- [ ] The faster way is used, or the reason for keeping the filter is recorded in the code
