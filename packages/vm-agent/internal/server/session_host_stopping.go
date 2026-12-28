package server

import "github.com/workspace/vm-agent/internal/acp"

// takeSessionHostsLocked removes the hosts for which match is true from the map, to be stopped or
// suspended outside sessionHostMu (a stop waits for an agent start, which can take minutes). Until
// stoppedSessionHost, they stay listed as stopping, so that isSamToolsProxyPort still refuses
// their SAM tools listener, which is open until the host has stopped. The caller holds sessionHostMu.
func (s *Server) takeSessionHostsLocked(match func(key string) bool) []*acp.SessionHost {
	var taken []*acp.SessionHost
	for key, host := range s.sessionHosts {
		if !match(key) {
			continue
		}
		delete(s.sessionHosts, key)
		if host == nil {
			continue
		}
		if s.stoppingSessionHosts == nil {
			s.stoppingSessionHosts = make(map[*acp.SessionHost]string)
		}
		s.stoppingSessionHosts[host] = key
		taken = append(taken, host)
	}
	return taken
}

// stoppedSessionHost ends the stopping listing of a host taken by takeSessionHostsLocked.
func (s *Server) stoppedSessionHost(host *acp.SessionHost) {
	s.sessionHostMu.Lock()
	delete(s.stoppingSessionHosts, host)
	s.sessionHostMu.Unlock()
}
