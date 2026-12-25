package machine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httputil"
	"net/url"
	"runtime"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/sysinfo"
)

const maxCreateBody = 4 << 20

// server is what SAM reaches through the tunnel. It creates and deletes slots itself and hands
// every other workspace request to that workspace's agent, which checks the caller's token again.
type server struct {
	id    *Identity
	cp    *controlPlane
	slots *slotManager
	jwt   *auth.JWTValidator
	// base outlives requests: creating a workspace continues after its request is answered.
	base context.Context
}

func (s *server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		reply(w, http.StatusOK, map[string]string{"status": "healthy"})
	})
	mux.HandleFunc("GET /workspaces", s.node(s.listWorkspaces))
	mux.HandleFunc("POST /workspaces", s.createWorkspace)
	mux.HandleFunc("DELETE /workspaces/{workspaceId}", s.deleteWorkspace)
	mux.HandleFunc("DELETE /workspaces/{workspaceId}/physical-deletion", s.deleteWorkspace)
	mux.HandleFunc("GET /system-info", s.node(s.systemInfo))
	mux.HandleFunc("GET /containers", s.node(func(w http.ResponseWriter, _ *http.Request) {
		reply(w, http.StatusOK, map[string]any{"containers": []any{}})
	}))
	mux.HandleFunc("GET /events", s.node(func(w http.ResponseWriter, _ *http.Request) {
		reply(w, http.StatusOK, map[string]any{"events": []any{}, "nextCursor": nil})
	}))
	mux.HandleFunc("/workspaces/{workspaceId}/{path...}", func(w http.ResponseWriter, r *http.Request) {
		s.proxy(w, r, r.PathValue("workspaceId"))
	})
	// The browser's agent socket names its workspace in the header the API sets, not in the path.
	mux.HandleFunc("/agent/ws", func(w http.ResponseWriter, r *http.Request) {
		s.proxy(w, r, strings.TrimSpace(r.Header.Get("X-SAM-Workspace-Id")))
	})
	return mux
}

// node admits only SAM's node-wide management token.
func (s *server) node(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		claims, err := s.jwt.ValidateNodeManagementToken(bearer(r), "")
		if err != nil || claims.Workspace != "" {
			reply(w, http.StatusUnauthorized, map[string]string{"error": "node management token required"})
			return
		}
		next(w, r)
	}
}

// managed admits SAM's management token for exactly this workspace on this node.
func (s *server) managed(w http.ResponseWriter, r *http.Request, workspaceID string) *auth.Claims {
	claims, err := s.jwt.ValidateNodeManagementToken(bearer(r), workspaceID)
	routedNode := strings.TrimSpace(r.Header.Get("X-SAM-Node-Id"))
	if err != nil || workspaceID == "" {
		reply(w, http.StatusUnauthorized, map[string]string{"error": "invalid management token"})
		return nil
	}
	if (routedNode != "" && routedNode != s.id.NodeID) || strings.TrimSpace(r.Header.Get("X-SAM-Workspace-Id")) != workspaceID {
		reply(w, http.StatusForbidden, map[string]string{"error": "route mismatch"})
		return nil
	}
	return claims
}

func (s *server) proxy(w http.ResponseWriter, r *http.Request, workspaceID string) {
	slot := s.slots.get(workspaceID)
	if slot == nil || slot.Deleting {
		reply(w, http.StatusNotFound, map[string]string{"error": "workspace not found"})
		return
	}
	target := &url.URL{Scheme: "http", Host: fmt.Sprintf("127.0.0.1:%d", slot.tunnelPort())}
	(&httputil.ReverseProxy{
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(target)
			p.Out.Host = p.In.Host
			for name, values := range p.In.Header {
				if strings.HasPrefix(name, "X-Forwarded-") {
					p.Out.Header[name] = values
				}
			}
		},
		FlushInterval: -1,
		ModifyResponse: func(resp *http.Response) error {
			if resp.StatusCode/100 != 2 || r.Method != http.MethodPost {
				return nil
			}
			var err error
			switch r.PathValue("path") {
			case "stop":
				err = s.slots.setStopped(workspaceID, true)
			case "restart", "rebuild":
				err = s.slots.setStopped(workspaceID, false)
			}
			if err != nil {
				slog.Error("machine: workspace state not saved", "workspaceId", workspaceID, "error", err)
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			slog.Warn("machine: workspace agent did not answer", "workspaceId", workspaceID, "error", err)
			reply(w, http.StatusBadGateway, map[string]string{"error": "workspace agent unavailable"})
		},
	}).ServeHTTP(w, r)
}

func (s *server) createWorkspace(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxCreateBody))
	var req createRequest
	if err != nil || json.Unmarshal(body, &req) != nil || req.WorkspaceID == "" {
		reply(w, http.StatusBadRequest, map[string]string{"error": "workspaceId is required"})
		return
	}
	if s.managed(w, r, req.WorkspaceID) == nil {
		return
	}
	slot, created, err := s.slots.allocate(req)
	if err != nil {
		slog.Warn("machine: workspace refused", "workspaceId", req.WorkspaceID, "error", err)
		reply(w, http.StatusConflict, map[string]string{"error": err.Error()})
		return
	}
	if created {
		go s.provision(slot, req, body, r.Header.Clone())
	}
	reply(w, http.StatusAccepted, map[string]string{"workspaceId": slot.WorkspaceID, "status": "creating"})
}

// provision starts the slot and passes SAM's create call on. From then on the slot's agent reports
// to SAM itself; the supervisor reports only a failure that kept the agent from taking over.
func (s *server) provision(slot *Slot, req createRequest, body []byte, header http.Header) {
	defer s.slots.lock(slot.WorkspaceID)()
	started := time.Now()
	err := s.slots.start(s.base, slot)
	if err == nil {
		slog.Info("machine: slot started", "workspaceId", slot.WorkspaceID, "ms", time.Since(started).Milliseconds())
		err = s.handOver(slot, body, header)
	}
	if err == nil {
		slog.Info("machine: workspace handed over", "workspaceId", slot.WorkspaceID, "ms", time.Since(started).Milliseconds())
		return
	}
	slog.Error("machine: workspace could not start", "workspaceId", slot.WorkspaceID, "error", err)
	if s.base.Err() != nil {
		return // The service is restarting. The next one adopts the slot.
	}
	// Free the place now: SAM does not always delete a workspace that never started, and a slot left
	// behind would count against the owner's limit for good. The reason is in the log and in SAM.
	if err := s.slots.remove(s.base, slot); err != nil {
		slog.Error("machine: failed workspace not removed", "workspaceId", slot.WorkspaceID, "error", err)
	}
	path := "/api/workspaces/" + url.PathEscape(slot.WorkspaceID) + "/provisioning-failed"
	message := map[string]string{"errorMessage": "This machine could not start the workspace: " + err.Error()}
	if err := retry(s.base, 5, func() error { return s.cp.post(s.base, path, req.CallbackToken, message, nil) }); err != nil {
		slog.Error("machine: failure not reported", "workspaceId", slot.WorkspaceID, "error", err)
	}
}

func (s *server) handOver(slot *Slot, body []byte, header http.Header) error {
	ctx, cancel := context.WithTimeout(s.base, 10*time.Minute) // a large clone happens inside this call
	defer cancel()
	// A slot has no devcontainer to build, whatever profile the workspace was asked for.
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil {
		return err
	}
	fields["lightweight"] = json.RawMessage("true")
	body, err := json.Marshal(fields)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/workspaces", slot.tunnelPort()), bytes.NewReader(body))
	if err != nil {
		return err
	}
	for _, name := range []string{"Authorization", "Content-Type", "X-Sam-Node-Id", "X-Sam-Workspace-Id"} {
		req.Header[name] = header.Values(name)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	answer, _ := io.ReadAll(io.LimitReader(resp.Body, 2000))
	if resp.StatusCode/100 != 2 {
		return &statusError{resp.StatusCode, strings.TrimSpace(string(answer))}
	}
	return nil
}

type deletionIdentity struct {
	WorkspaceID              string `json:"workspaceId"`
	NodeID                   string `json:"nodeId"`
	NodeRuntimeIncarnationID string `json:"nodeRuntimeIncarnationId"`
	UserID                   string `json:"userId"`
	WorkspaceGeneration      string `json:"workspaceGeneration"`
}

func (s *server) deleteWorkspace(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	claims := s.managed(w, r, workspaceID)
	if claims == nil {
		return
	}
	var req struct {
		deletionIdentity
		DeletionMode          string `json:"deletionMode"`
		PreservationExpiresAt string `json:"preservationExpiresAt"`
	}
	if json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req) != nil || req.WorkspaceID != workspaceID {
		reply(w, http.StatusBadRequest, map[string]string{"error": "exact workspace deletion identity required"})
		return
	}
	if req.UserID == "" || req.UserID != claims.Subject || req.UserID != s.id.UserID ||
		req.NodeID != s.id.NodeID || req.NodeRuntimeIncarnationID != s.id.RuntimeIncarnationID {
		reply(w, http.StatusConflict, map[string]string{"error": "node deletion ownership or incarnation mismatch"})
		return
	}
	// An automatic deletion is allowed only while SAM's snapshot of the workspace still exists.
	if req.DeletionMode != "explicit" {
		expiry, err := time.Parse(time.RFC3339Nano, req.PreservationExpiresAt)
		if req.DeletionMode != "automatic" || err != nil || !expiry.After(time.Now()) {
			reply(w, http.StatusConflict, map[string]string{"error": "automatic deletion preservation expired"})
			return
		}
	}
	if slot := s.slots.get(workspaceID); slot != nil {
		unlock := s.slots.lock(workspaceID)
		err := s.slots.remove(context.WithoutCancel(r.Context()), slot)
		unlock()
		if err != nil {
			slog.Error("machine: workspace not deleted yet", "workspaceId", workspaceID, "error", err)
			reply(w, http.StatusServiceUnavailable, map[string]string{"error": "physical cleanup pending: " + err.Error()})
			return
		}
		slog.Info("machine: workspace deleted", "workspaceId", workspaceID)
	}
	reply(w, http.StatusOK, struct {
		deletionIdentity
		PhysicalDeleted bool `json:"physicalDeleted"`
		Success         bool `json:"success"`
	}{req.deletionIdentity, true, true})
}

func (s *server) listWorkspaces(w http.ResponseWriter, _ *http.Request) {
	out := []map[string]string{}
	for _, slot := range s.slots.list() {
		at := slot.CreatedAt.Format(time.RFC3339)
		out = append(out, map[string]string{"id": slot.WorkspaceID, "repository": slot.Repository,
			"branch": slot.Branch, "status": "running", "createdAt": at, "updatedAt": at})
	}
	reply(w, http.StatusOK, map[string]any{"workspaces": out})
}

// systemInfo has the shape of the cloud agent's answer, with the parts a machine can know.
func (s *server) systemInfo(w http.ResponseWriter, _ *http.Request) {
	metrics, err := quickMetrics()
	if err != nil {
		reply(w, http.StatusServiceUnavailable, map[string]string{"error": err.Error()})
		return
	}
	facts := collectFacts()
	memory, disk := uint64(facts.MemoryMB)<<20, uint64(facts.DiskGB)<<30
	memoryUsed := uint64(float64(memory) * metrics.MemoryPercent / 100)
	diskUsed := uint64(float64(disk) * metrics.DiskPercent / 100)
	// The whole struct, because the app's machine page reads every section of it.
	reply(w, http.StatusOK, sysinfo.SystemInfo{
		CPU: sysinfo.CPUInfo{LoadAvg1: metrics.CPULoadAvg1, LoadAvg5: metrics.CPULoadAvg1,
			LoadAvg15: metrics.CPULoadAvg1, NumCPU: facts.VCPU},
		Memory: sysinfo.MemoryInfo{TotalBytes: memory, UsedBytes: memoryUsed,
			AvailableBytes: memory - memoryUsed, UsedPercent: metrics.MemoryPercent},
		Disk: sysinfo.DiskInfo{TotalBytes: disk, UsedBytes: diskUsed,
			AvailableBytes: disk - diskUsed, UsedPercent: metrics.DiskPercent, MountPath: "/"},
		Docker: sysinfo.DockerInfo{ContainerList: []sysinfo.ContainerInfo{}},
		Agent:  sysinfo.AgentInfo{Version: sysinfo.Version, BuildDate: sysinfo.BuildDate, GoRuntime: runtime.Version()},
	})
}

func retry(ctx context.Context, attempts int, try func() error) error {
	delay := time.Second
	for {
		err := try()
		attempts--
		if err == nil || attempts == 0 {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
		delay *= 2
	}
}
