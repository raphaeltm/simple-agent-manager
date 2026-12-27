// Package machine runs SAM workspaces on a computer SAM does not own.
//
// One small supervisor (`vm-agent machine run`) is the machine's node: it holds the node's
// credentials, keeps the outbound tunnel open and reports health. Every workspace gets a slot:
// its own standalone vm-agent process, with its own directory, network and Docker. How a slot is
// confined is one interface (launcher.go); containers are its implementation (container.go).
//
// The node token never enters a slot. A slot's node-level calls go to the supervisor's broker
// (broker.go), which accepts only a slot secret and only that slot's own calls.
package machine
