package server

import "context"

// DockerModeReporter says which Docker daemon this node runs workspaces on, any problem
// keeping it safe, and the daemon's installed version. An empty mode means "not known
// yet" and is left out of the callback, which the control plane reads as not reported.
// An empty version (root nodes, or before the daemon answered) is left out too.
type DockerModeReporter interface {
	Report(ctx context.Context) (mode, problem, version string)
}

type dockerModeReporterBox struct{ reporter DockerModeReporter }

// SetDockerModeReporter wires the node's Docker mode into the ready and heartbeat
// callbacks. Deployment and standalone agents leave it unset and report nothing.
func (s *Server) SetDockerModeReporter(reporter DockerModeReporter) {
	s.dockerModeReporter.Store(&dockerModeReporterBox{reporter: reporter})
}

// addDockerMode adds the node's Docker mode to a ready or heartbeat payload.
func (s *Server) addDockerMode(ctx context.Context, payload map[string]interface{}) {
	box := s.dockerModeReporter.Load()
	if box == nil || box.reporter == nil {
		return
	}
	mode, problem, version := box.reporter.Report(ctx)
	if mode == "" {
		return
	}
	payload["dockerMode"] = mode
	// Always sent with the mode, so a cleared problem reaches the control plane.
	payload["dockerModeProblem"] = problem
	// The installed Docker version, when the daemon has reported one. Left out when empty
	// (root nodes, or before the daemon answered) so it never clears a stored value.
	if version != "" {
		payload["dockerVersion"] = version
	}
}
