package persistence

import (
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// PinCallbackTokenEncryptionSecret preserves the existing boot-derived key
// before callback credentials can rotate on disk. Existing encrypted workspace
// credentials need no rewrite. Later starts use this private key independently
// of callback-token lifetime. The file contains key bytes, never a bearer token.
func (s *Store) PinCallbackTokenEncryptionSecret(secret, keyPath string) error {
	if secret == "" {
		return fmt.Errorf("callback encryption secret is required")
	}
	var expected string
	err := s.db.QueryRow("SELECT fingerprint FROM callback_key_identity WHERE id=1").Scan(&expected)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("read callback key identity: %w", err)
	}
	pinned := err == nil
	key, err := readCallbackEncryptionKey(keyPath)
	if err != nil {
		if !os.IsNotExist(err) || pinned {
			return fmt.Errorf("callback encryption key unavailable; restore its paired backup: %w", err)
		}
		derived := sha256.Sum256([]byte(secret))
		if err := createCallbackEncryptionKey(keyPath, derived[:]); err != nil && !os.IsExist(err) {
			return err
		}
		key, err = readCallbackEncryptionKey(keyPath)
		if err != nil {
			return err
		}
	}
	digest := sha256.Sum256(key)
	fingerprint := fmt.Sprintf("%x", digest)
	if pinned {
		if subtle.ConstantTimeCompare([]byte(expected), []byte(fingerprint)) != 1 {
			return fmt.Errorf("callback encryption key does not match this database")
		}
	} else {
		derived := sha256.Sum256([]byte(secret))
		if subtle.ConstantTimeCompare(derived[:], key) != 1 {
			return fmt.Errorf("initial callback encryption key does not match the legacy runtime")
		}
		if _, err := s.db.Exec("INSERT OR IGNORE INTO callback_key_identity (id,fingerprint) VALUES (1,?)", fingerprint); err != nil {
			return err
		}
		if err := s.db.QueryRow("SELECT fingerprint FROM callback_key_identity WHERE id=1").Scan(&expected); err != nil {
			return err
		}
		if subtle.ConstantTimeCompare([]byte(expected), []byte(fingerprint)) != 1 {
			return fmt.Errorf("concurrent callback key identity mismatch")
		}
	}
	return s.SetCallbackTokenEncryptionKey(key)
}

func migrateCallbackKeyIdentity(db *sql.DB) error {
	_, err := db.Exec(`CREATE TABLE IF NOT EXISTS callback_key_identity (id INTEGER PRIMARY KEY CHECK (id=1), fingerprint TEXT NOT NULL)`)
	return err
}

func readCallbackEncryptionKey(path string) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
		return nil, fmt.Errorf("callback encryption key file must be private and regular")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	key, err := io.ReadAll(io.LimitReader(file, sha256.Size+1))
	if err != nil {
		return nil, err
	}
	if len(key) != sha256.Size {
		return nil, fmt.Errorf("invalid callback encryption key file")
	}
	return key, nil
}

func createCallbackEncryptionKey(path string, key []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".callback-key-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if _, err := file.Write(key); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	// Link is an atomic create-if-absent, so concurrent starts never overwrite
	// an established key. The complete private inode is published in one step.
	if err := os.Link(file.Name(), path); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
