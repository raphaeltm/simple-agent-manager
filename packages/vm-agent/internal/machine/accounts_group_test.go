package machine

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// assertOwnGroupOnly fails unless cmd runs as the account's user with the account's group as its
// only group. Go then sets the real, effective and saved group to that group and clears the extra
// groups (setgroups with none) before it runs the program, so nothing the account runs keeps the
// group SAM's own listeners carry.
func assertOwnGroupOnly(t *testing.T, what string, cmd *exec.Cmd, number int) {
	t.Helper()
	want := uint32(firstUserID + number)
	if cmd.SysProcAttr == nil || cmd.SysProcAttr.Credential == nil {
		t.Fatalf("%s: runs with the service's own user and groups", what)
	}
	cred := cmd.SysProcAttr.Credential
	if cred.Uid != want || cred.Gid != want {
		t.Fatalf("%s: runs as uid %d gid %d, want %d and %d", what, cred.Uid, cred.Gid, want, want)
	}
	if cred.NoSetGroups {
		t.Fatalf("%s: keeps the service's extra groups", what)
	}
	if len(cred.Groups) != 0 {
		t.Fatalf("%s: has extra groups %v", what, cred.Groups)
	}
	if cred.Gid == samToolsGroup {
		t.Fatalf("%s: runs with SAM's listener group", what)
	}
}

func TestEveryProcessAnAccountRunsDropsSamsListenerGroup(t *testing.T) {
	number := 7
	agent, secret, err := accountLauncher{}.agentCommand(number, t.TempDir(), "/bin/true", []byte("CALLBACK_TOKEN=x\n"))
	if err != nil {
		t.Fatal(err)
	}
	defer secret.Close()
	assertOwnGroupOnly(t, "a chat's agent", agent, number)
	assertOwnGroupOnly(t, "tool sharing", accountLauncher{}.as(number, "/bin/sh", "-c", "true"), number)
	assertOwnGroupOnly(t, "the installer account", accountLauncher{}.as(installerNumber, "/bin/true"), installerNumber)
}

// TestOnlyKnownPlacesChooseAProcessesUser keeps every account process going through as(): a new
// place that sets a process's user must be checked for the listener group too, and added here.
func TestOnlyKnownPlacesChooseAProcessesUser(t *testing.T) {
	allowed := map[string]bool{
		"as":         true, // every process an account runs
		"nobody":     true, // the tunnel connector, as nobody with nobody's group only
		"connection": true, // the check connections, as uid 6202 and 6203 with their own groups
		"admit":      true, // with Docker on, a chat's agent also gets Docker's group (TestDockerAdmitsOnlyDockersGroup)
	}
	// Fields that choose a process's user or groups, set on a credential after it is made.
	chooses := map[string]bool{"Uid": true, "Gid": true, "Groups": true, "NoSetGroups": true}
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	seen := 0
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		src, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		file, err := parser.ParseFile(token.NewFileSet(), name, src, 0)
		if err != nil {
			t.Fatal(err)
		}
		seen++
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok {
				continue
			}
			ast.Inspect(fn, func(n ast.Node) bool {
				if allowed[fn.Name.Name] {
					return false
				}
				switch n := n.(type) {
				case *ast.CompositeLit:
					if sel, ok := n.Type.(*ast.SelectorExpr); ok && sel.Sel.Name == "Credential" {
						t.Errorf("%s: %s sets a process's user outside as()", name, fn.Name.Name)
					}
				case *ast.AssignStmt:
					for _, target := range n.Lhs {
						if sel, ok := target.(*ast.SelectorExpr); ok && chooses[sel.Sel.Name] {
							t.Errorf("%s: %s sets a process's %s outside as()", name, fn.Name.Name, sel.Sel.Name)
						}
					}
				}
				return true
			})
		}
	}
	if seen < 20 {
		t.Fatalf("looked at only %d files", seen)
	}
}

func TestTheServiceRefusesToStartWithoutSamsListenerGroup(t *testing.T) {
	defer func(was func() error) { useSamToolsGroup = was }(useSamToolsGroup)
	asked := false
	useSamToolsGroup = func() error { asked = true; return os.ErrPermission }
	err := loadFilter(t.Context(), Layout{})
	if !asked || err == nil || !strings.Contains(err.Error(), "take group 6204 for SAM tools listeners") {
		t.Fatalf("loadFilter = %v (group asked for: %v)", err, asked)
	}
}

// TestSamsReservedIDsBelongToNoAccountSamMakes: the check's two users and the listeners' group are
// none of the ids SAM gives its own accounts, the chats', the installer's and Docker's (a SAM account
// has the same number as its user id and its group id). Otherwise an account SAM makes would keep the
// rules off (reloadSamToolsRulesLocked), be the user the check expects to pass, or carry the group.
func TestSamsReservedIDsBelongToNoAccountSamMakes(t *testing.T) {
	ours := map[int]string{}
	for number := range accountLimit {
		ours[firstUserID+number] = accountName(number)
	}
	for _, number := range []int{installerNumber, dockerNumber} {
		ours[firstUserID+number] = accountName(number)
	}
	for _, reserved := range []int{probeOwner, probeOutsider, samToolsGroup} {
		if name, ok := ours[reserved]; ok {
			t.Errorf("id %d is kept for SAM's filter, but SAM's own account %s has it", reserved, name)
		}
	}
}

// TestDockerAdmitsOnlyDockersGroup: with Docker on, a chat's agent starts in its own group and
// Docker's, and in no other, so it never carries the group SAM's listeners carry.
func TestDockerAdmitsOnlyDockersGroup(t *testing.T) {
	number := 3
	agent, secret, err := accountLauncher{}.agentCommand(number, t.TempDir(), "/bin/true", []byte("CALLBACK_TOKEN=x\n"))
	if err != nil {
		t.Fatal(err)
	}
	defer secret.Close()
	macDocker{}.admit(agent)
	cred := agent.SysProcAttr.Credential
	own, docker := uint32(firstUserID+number), uint32(firstUserID+dockerNumber)
	if cred.Uid != own || cred.Gid != own || cred.NoSetGroups || len(cred.Groups) != 2 || cred.Groups[0] != own || cred.Groups[1] != docker {
		t.Fatalf("a chat's agent with Docker on: uid %d gid %d groups %v (kept: %v), want %d, %d and [%d %d]",
			cred.Uid, cred.Gid, cred.Groups, cred.NoSetGroups, own, own, own, docker)
	}
	for _, group := range append([]uint32{cred.Gid}, cred.Groups...) {
		if group == samToolsGroup {
			t.Fatalf("a chat's agent with Docker on has SAM's listener group")
		}
	}
}
