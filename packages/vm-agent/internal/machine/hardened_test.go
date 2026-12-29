package machine

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// fakeProgram writes a minimal 64-bit Mach-O file whose only load command points at an embedded
// signature with the given code directory flags and slots. withSignature false leaves it unsigned.
func fakeProgram(t *testing.T, withSignature bool, flags uint32, slots ...uint32) string {
	t.Helper()
	le, be := binary.LittleEndian, binary.BigEndian
	// The signature: a super blob indexing a code directory (and any other slots, as empty blobs).
	kinds := append([]uint32{slotCodeDirectory}, slots...)
	index := 12 + 8*len(kinds)
	sig := make([]byte, index)
	be.PutUint32(sig, blobSuper)
	be.PutUint32(sig[8:], uint32(len(kinds)))
	for i, kind := range kinds {
		be.PutUint32(sig[12+8*i:], kind)
		be.PutUint32(sig[16+8*i:], uint32(len(sig)))
		blob := make([]byte, 16)
		be.PutUint32(blob, blobCodeDirectory)
		be.PutUint32(blob[4:], 16)
		be.PutUint32(blob[12:], flags)
		if kind != slotCodeDirectory {
			be.PutUint32(blob, 0xfade7171)
		}
		sig = append(sig, blob...)
	}
	be.PutUint32(sig[4:], uint32(len(sig)))

	header := make([]byte, 32)
	le.PutUint32(header, 0xfeedfacf)     // MH_MAGIC_64
	le.PutUint32(header[4:], 0x0100000c) // CPU_TYPE_ARM64
	le.PutUint32(header[12:], 2)         // MH_EXECUTE
	file := header
	if withSignature {
		le.PutUint32(header[16:], 1)  // one load command
		le.PutUint32(header[20:], 16) // of 16 bytes
		load := make([]byte, 16)
		le.PutUint32(load, loadCodeSignature)
		le.PutUint32(load[4:], 16)
		le.PutUint32(load[8:], uint32(len(header)+len(load)))
		le.PutUint32(load[12:], uint32(len(sig)))
		file = append(append(append([]byte{}, header...), load...), sig...)
	}
	path := filepath.Join(t.TempDir(), "vm-agent")
	if err := os.WriteFile(path, file, 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestAProgramSignedWithTheHardenedRuntimeIsAccepted(t *testing.T) {
	// codesign --force --sign - --options runtime: ad hoc (0x2) and runtime (0x10000).
	if err := checkHardenedFile(fakeProgram(t, true, 0x10002)); err != nil {
		t.Fatalf("refused: %v", err)
	}
}

func TestAProgramWithoutTheHardenedRuntimeIsRefused(t *testing.T) {
	cases := map[string]string{
		// As Go's linker signs it, which is how SAM's release ships: ad hoc, linker-signed, no runtime.
		"as built":     fakeProgram(t, true, 0x20002),
		"ad hoc only":  fakeProgram(t, true, 0x2),
		"unsigned":     fakeProgram(t, false, 0),
		"entitlements": fakeProgram(t, true, 0x10002, slotEntitlements),
		"der entitled": fakeProgram(t, true, 0x10002, slotDEREntitlements),
	}
	notMachO := filepath.Join(t.TempDir(), "script")
	if err := os.WriteFile(notMachO, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	cases["not a program"] = notMachO
	cases["missing"] = filepath.Join(t.TempDir(), "absent")
	for name, path := range cases {
		err := checkHardenedFile(path)
		if err == nil || !strings.Contains(err.Error(), errNotHardened.Error()) {
			t.Errorf("%s: want a refusal naming the hardened runtime, got %v", name, err)
		}
	}
}

func TestAMalformedSignatureIsRefused(t *testing.T) {
	good := fakeProgram(t, true, 0x10002)
	raw, err := os.ReadFile(good)
	if err != nil {
		t.Fatal(err)
	}
	for name, mutate := range map[string]func([]byte) []byte{
		"truncated":   func(b []byte) []byte { return b[:len(b)-20] },
		"wrong magic": func(b []byte) []byte { c := append([]byte{}, b...); c[48] ^= 0xff; return c },
		"count too large": func(b []byte) []byte {
			c := append([]byte{}, b...)
			binary.BigEndian.PutUint32(c[56:], 1<<20)
			return c
		},
		"directory offset": func(b []byte) []byte {
			c := append([]byte{}, b...)
			binary.BigEndian.PutUint32(c[64:], 1<<20)
			return c
		},
	} {
		path := filepath.Join(t.TempDir(), "vm-agent")
		if err := os.WriteFile(path, mutate(raw), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := checkHardenedFile(path); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestHardeningDoesNothingOffAMac(t *testing.T) {
	if runtime.GOOS == "darwin" {
		t.Skip("signs on a Mac")
	}
	path := fakeProgram(t, true, 0x20002)
	before, _ := os.ReadFile(path)
	if err := hardenBinary(t.Context(), path); err != nil {
		t.Fatal(err)
	}
	if err := hardenInstalled(t.Context(), Layout{Root: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("the program changed")
	}
}
