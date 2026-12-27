package persistence

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
)

var ErrCallbackEncryptionUnavailable = errors.New("workspace credential encryption unavailable; restore the paired key or recreate this workspace on a replacement node")

// MarkCallbackEncryptionUnavailable preserves existing ciphertext and refuses
// writes until the paired key is restored. Node management remains independent.
func (s *Store) MarkCallbackEncryptionUnavailable() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.callbackEncryptionUnavailable = true
	s.callbackTokenAE = nil
}

// SetCallbackTokenEncryptionSecret enables transparent encryption for persisted
// workspace callback tokens. Existing legacy plaintext values can still be read,
// but future writes store ciphertext.
func (s *Store) SetCallbackTokenEncryptionSecret(secret string) error {
	if secret == "" {
		return fmt.Errorf("callback token encryption secret is required")
	}
	key := sha256.Sum256([]byte(secret))
	return s.SetCallbackTokenEncryptionKey(key[:])
}

// SetCallbackTokenEncryptionKey uses the pinned host-local AES-256 key.
func (s *Store) SetCallbackTokenEncryptionKey(key []byte) error {
	if len(key) != sha256.Size {
		return fmt.Errorf("invalid callback encryption key length")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return fmt.Errorf("create callback token cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return fmt.Errorf("create callback token AEAD: %w", err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.callbackTokenAE = aead
	s.callbackEncryptionUnavailable = false
	return nil
}

const encryptedCallbackTokenPrefix = "enc:v1:"

func (s *Store) encryptCallbackTokenLocked(token string) (string, error) {
	if token == "" {
		return "", nil
	}
	if s.callbackEncryptionUnavailable {
		return "", ErrCallbackEncryptionUnavailable
	}
	if s.callbackTokenAE == nil {
		return "", fmt.Errorf("callback token encryption is not configured")
	}
	nonce := make([]byte, s.callbackTokenAE.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", fmt.Errorf("generate callback token nonce: %w", err)
	}
	sealed := s.callbackTokenAE.Seal(nonce, nonce, []byte(token), nil)
	return encryptedCallbackTokenPrefix + base64.RawURLEncoding.EncodeToString(sealed), nil
}

func (s *Store) decryptCallbackTokenLocked(token string) (string, error) {
	if token == "" {
		return "", nil
	}
	if len(token) < len(encryptedCallbackTokenPrefix) || token[:len(encryptedCallbackTokenPrefix)] != encryptedCallbackTokenPrefix {
		return token, nil
	}
	if s.callbackEncryptionUnavailable {
		return "", ErrCallbackEncryptionUnavailable
	}
	if s.callbackTokenAE == nil {
		return "", fmt.Errorf("callback token encryption is not configured")
	}
	raw, err := base64.RawURLEncoding.DecodeString(token[len(encryptedCallbackTokenPrefix):])
	if err != nil {
		return "", fmt.Errorf("decode callback token ciphertext: %w", err)
	}
	nonceSize := s.callbackTokenAE.NonceSize()
	if len(raw) < nonceSize {
		return "", fmt.Errorf("callback token ciphertext is too short")
	}
	plaintext, err := s.callbackTokenAE.Open(nil, raw[:nonceSize], raw[nonceSize:], nil)
	if err != nil {
		return "", fmt.Errorf("decrypt callback token: %w", err)
	}
	return string(plaintext), nil
}

func (s *Store) CallbackEncryptionUnavailable() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.callbackEncryptionUnavailable
}
