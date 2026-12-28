package machine

// A port of a block that root does not hold is held by someone else's listener. Nothing reaches a
// listener there that is not root's (the packet filter refuses the connection), and the service
// tries the port again at every check and takes it once it is free. Until then the chat whose
// address is that port has no SAM tools. Both sides are recorded, naming the account that holds the
// port, so the Mac's owner can stop the program. Keeping the ports held while the service itself
// restarts is idea 01MAYK04VCJV6MBHG9RT19ZDG7.

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// samToolsHolderTimeout bounds looking up who holds a port.
const samToolsHolderTimeout = 2 * time.Second

// portHolders is a launcher that can say which user listens on a port of this machine.
type portHolders interface {
	SamToolsPortHolder(ctx context.Context, port int) (uid int, err error)
}

// SamToolsPortHolder returns the user whose program listens on port, from lsof's account column. It
// reads only; nothing is done to the program.
func (accountLauncher) SamToolsPortHolder(ctx context.Context, port int) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, samToolsHolderTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/sbin/lsof", "-nP", "-a", "-iTCP:"+strconv.Itoa(port), "-sTCP:LISTEN", "-Fu").Output()
	if err != nil {
		return 0, err
	}
	return listeningUser(out)
}

// listeningUser reads the first account line ("u<uid>") of lsof's field output.
func listeningUser(out []byte) (int, error) {
	lines := bufio.NewScanner(bytes.NewReader(out))
	for lines.Scan() {
		if field, ok := strings.CutPrefix(lines.Text(), "u"); ok {
			return strconv.Atoi(field)
		}
	}
	return 0, errors.New("no listening program found")
}

// samToolsReported says whether a reason is reported now, without marking it.
func (m *slotManager) samToolsReported(workspaceID, reason string) bool {
	l := m.samTools
	l.reportMu.Lock()
	defer l.reportMu.Unlock()
	return l.reported[workspaceID+"/"+reason]
}

// reportTakenSamToolsPorts records that taken ports of a workspace's block (or, for "", the guard's own
// port) are someone else's, naming who, and tells the workspace that holds one, if it is one of this
// machine's.
func (m *slotManager) reportTakenSamToolsPorts(ctx context.Context, workspaceID string, taken []int) {
	const reason = "sam_tools_port_taken"
	if m.samToolsReported(workspaceID, reason) {
		return // looked up once until it is resolved
	}
	whose := "the SAM tools of workspace " + workspaceID
	if workspaceID == "" {
		whose = "SAM's check of this Mac's SAM tools"
	}
	finder, _ := m.launcher.(portHolders)
	described := make([]string, 0, len(taken))
	for _, port := range taken {
		who := "a program SAM could not identify"
		if finder != nil {
			if uid, err := finder.SamToolsPortHolder(ctx, port); err == nil {
				holder := m.workspaceOfUser(uid)
				switch {
				case holder != "" && holder == workspaceID:
					who = "a program of this workspace itself"
				case holder != "":
					who = fmt.Sprintf("a program of workspace %s (account %s)", holder, accountName(uid-firstUserID))
					m.reportSamTools(holder, "sam_tools_port_held:"+workspaceID, fmt.Sprintf(
						"a program in this workspace listens on port %d, which belongs to %s: nothing reaches it there, and it keeps those SAM tools off until it stops", port, whose))
				default:
					who = fmt.Sprintf("a program of user %d of this Mac, which is not a SAM workspace", uid)
				}
			}
		}
		described = append(described, fmt.Sprintf("port %d by %s", port, who))
	}
	message := "SAM tools ports of this workspace are held by others (" + strings.Join(described, "; ") +
		"); a chat whose address is one of them has no SAM tools until it is free, and SAM takes it back then"
	if workspaceID == "" {
		message = "ports of SAM's check of this Mac's SAM tools are held by others (" + strings.Join(described, "; ") +
			"); SAM takes each back once it is free, and SAM tools are off on this Mac only while it holds none of them"
	}
	m.reportSamTools(workspaceID, reason, message)
}

// resolveTakenSamToolsPorts records that a workspace's block (or, for "", the guard's ports) is whole
// again, on its side and on the side of each workspace that held part of it.
func (m *slotManager) resolveTakenSamToolsPorts(workspaceID string) {
	message := "the SAM tools ports of this workspace are free again; its chats' listeners open at the next check"
	if workspaceID == "" {
		message = "the ports of SAM's check of this Mac's SAM tools are free again"
	}
	m.resolveSamTools(workspaceID, "sam_tools_port_taken", message)
	held := "sam_tools_port_held:" + workspaceID
	l := m.samTools
	l.reportMu.Lock()
	var holders []string
	for key := range l.reported {
		if holder, ok := strings.CutSuffix(key, "/"+held); ok {
			holders = append(holders, holder)
		}
	}
	l.reportMu.Unlock()
	for _, holder := range holders {
		m.resolveSamTools(holder, held, "the program in this workspace no longer listens on a port of another workspace's SAM tools")
	}
}

// workspaceOfUser is the workspace whose account has uid, or "".
func (m *slotManager) workspaceOfUser(uid int) string {
	number := uid - firstUserID
	if number < 0 || number >= accountLimit {
		return ""
	}
	want := samToolsPortsOf(number)[0]
	for _, slot := range m.list() {
		if ports, err := m.launcher.SamToolsPorts(slot.WorkspaceID); err == nil && len(ports) > 0 && ports[0] == want {
			return slot.WorkspaceID
		}
	}
	return ""
}

// holdSamToolsBlocks takes the guard's port and the blocks of every workspace this machine has,
// running or asleep. The service does it first when it starts, before anything slow, so the ports are
// unheld as briefly as possible; the timer does it again (watchSamTools).
func (m *slotManager) holdSamToolsBlocks() {
	m.holdSamToolsProbe()
	for _, slot := range append(m.list(), m.allSleeping()...) {
		busy := m.busyLock(slot.WorkspaceID)
		if !busy.TryLock() {
			continue // being created or deleted right now; the next pass sees it
		}
		// Still there, and with its files: a workspace that woke took a sleeping one's files and block.
		if now := m.recorded(slot.WorkspaceID); now != nil && !now.Deleting && exists(m.layout.SlotDir(slot.WorkspaceID)) {
			if err := m.holdSamToolsPorts(slot.WorkspaceID); err != nil {
				slog.Warn("machine: SAM tools ports of a workspace not held", "workspaceId", slot.WorkspaceID, "error", err)
			}
		}
		busy.Unlock()
	}
}

// recorded is whether the machine has a record of the workspace, asleep or not.
func (m *slotManager) recorded(workspaceID string) *Slot {
	m.mu.Lock()
	defer m.mu.Unlock()
	if slot := m.slots[workspaceID]; slot != nil {
		found := *slot
		return &found
	}
	return nil
}

// samToolsRulesReloader is a launcher whose packet filter rules follow the workspaces it has.
type samToolsRulesReloader interface {
	ReloadSamToolsRules(ctx context.Context)
}

// forgetRemoved forgets a deleted workspace. Its number is free then, so the packet filter leaves its
// ports to the Mac's owner again.
func (m *slotManager) forgetRemoved(ctx context.Context, workspaceID string) error {
	if err := m.forget(workspaceID); err != nil {
		return err
	}
	if reloader, ok := m.launcher.(samToolsRulesReloader); ok {
		reloader.ReloadSamToolsRules(ctx)
	}
	return nil
}

// begin takes over the slots an earlier service left, then, before anything slow (the network
// included), holds their SAM tools ports and starts the checks: while no service holds them, any
// chat could bind those ports.
func (m *slotManager) begin(ctx context.Context) error {
	if err := m.adopt(); err != nil {
		return err
	}
	m.holdSamToolsBlocks()
	m.startSamToolsWatch(ctx)
	return nil
}
