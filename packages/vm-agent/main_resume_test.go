package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

// The chats of an earlier run of the agent come back only if main asks for them, and SAM gives up a
// chat that the agent does not list. In workspace mode they are therefore listed after the host
// setup barrier exists and before HTTP is served. The behaviour itself is tested in
// internal/server (session_restart_*_test.go); this pins that production wires it in that order.
func TestMainBringsBackChatsBeforeServing(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), "main.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	order := func(name string) map[string]int {
		found := map[string]int{}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Name.Name != name {
				continue
			}
			for i, stmt := range fn.Body.List {
				ast.Inspect(stmt, func(n ast.Node) bool {
					call, ok := n.(*ast.CallExpr)
					if !ok {
						return true
					}
					if sel, ok := call.Fun.(*ast.SelectorExpr); ok {
						if _, seen := found[sel.Sel.Name]; !seen {
							found[sel.Sel.Name] = i
						}
					}
					return true
				})
			}
		}
		return found
	}

	workspace := order("runWorkspaceMode")
	barrier, okBarrier := workspace["BeginSystemProvisioning"]
	resume, okResume := workspace["ResumeRememberedSessions"]
	serve, okServe := workspace["Start"]
	if !okBarrier || !okResume || !okServe {
		t.Fatalf("runWorkspaceMode calls: barrier %v, resume %v, serve %v", okBarrier, okResume, okServe)
	}
	if !(barrier < resume && resume < serve) {
		t.Errorf("runWorkspaceMode order: barrier at %d, resume at %d, serving at %d", barrier, resume, serve)
	}
	if _, ok := order("runStandaloneMode")["ResumeRememberedSessions"]; !ok {
		t.Error("an own machine's chats are not brought back")
	}
}
