# Restore Git over HTTPS through the workspace relay

On staging2, Git reported `Proxy CONNECT aborted` in a rented VM chat.
The existing tunnel test redials manually after 407, so it cannot detect Git's retry failure.
`network_audit.go` supplies the embedded `network_relay.cjs` to native and container launches.
Its unauthorized CONNECT path ends the socket without telling the client it will close.

## Implementation and acceptance

- [x] Reproduce with real Git's default negotiation, a trusted local TLS test remote and the embedded relay. Require a known ref and a relay report to rule out direct success.
- [x] Frame the empty 407 and signal closure. Keep authentication mandatory and count only successful tunnels. No change to TLS, bypasses, report data or existing proxies.
- [x] Run the relay tests under the race detector. ACP and resource history passed, including all 11 network audit checks.

The merge gate on [#3352](https://github.com/raphaeltm/simple-agent-manager/pull/3352) requires a Git push and fetch on a fresh rented staging VM with the default relay and an annotated recording. The PR tracks that result against the final commit.

No new state or concurrency. A rejected CONNECT ends before any upstream connection.
The client may open a fresh authenticated tunnel. Behavioral checks cover both outcomes.
See SAM idea 01MAZDF3FKE9C1QJ8S69E3FDZR, the session resources guide and rule 62.

## Post-mortem

- **What broke** — Git over HTTPS failed during proxy negotiation in a rented VM chat. Push and remote reads stopped before reaching the remote.
- **Root cause** — [#3330](https://github.com/raphaeltm/simple-agent-manager/pull/3330) closed the socket after the 407 without identifying the empty body and closure to Git's HTTP client.
- **Class of bug** — client-specific protocol negotiation.
- **Why it escaped** — curl could authenticate immediately. The raw socket test opened its own second connection, hiding Git's retry behavior.
- **Fix** — send `Content-Length: 0` and `Connection: close` on 407. The original socket test passed before the fix while Git 2.56.1 exited 128. The new Git test passed ten consecutive runs after the change.
- **Process fix** — rule 62 now requires real client negotiation and a check for use of the proxy. The regression test exercises both against a local TLS remote.
