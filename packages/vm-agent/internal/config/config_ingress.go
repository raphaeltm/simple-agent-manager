package config

import (
	"fmt"
	"os"
)

// loadIngressSettings derives TLS from the cert and key paths and validates the app
// ingress settings. It is part of Load, split out to keep that file readable.
func (cfg *Config) loadIngressSettings() error {
	// Derive TLS enabled state from cert/key paths
	certSet := cfg.TLSCertPath != ""
	keySet := cfg.TLSKeyPath != ""
	if certSet != keySet {
		return fmt.Errorf(
			"TLS misconfiguration: TLS_CERT_PATH and TLS_KEY_PATH must both be set or both be empty "+
				"(cert=%q, key=%q)", cfg.TLSCertPath, cfg.TLSKeyPath)
	}
	cfg.TLSEnabled = certSet && keySet

	if cfg.TLSEnabled {
		if _, err := os.Stat(cfg.TLSCertPath); err != nil {
			return fmt.Errorf("TLS_CERT_PATH %q: %w", cfg.TLSCertPath, err)
		}
		if _, err := os.Stat(cfg.TLSKeyPath); err != nil {
			return fmt.Errorf("TLS_KEY_PATH %q: %w", cfg.TLSKeyPath, err)
		}
	}

	// Strict: a typo must not silently move Caddy to the default port.
	appIngressPort, err := getEnvInt64Strict("DEPLOY_APP_INGRESS_PORT", DefaultDeployAppIngressPort)
	if err != nil {
		return err
	}
	cfg.DeployAppIngressPort = int(appIngressPort)
	// A typo must not fall back to public automatic HTTPS on a node that has no public ingress.
	if cfg.DeployAppIngress != "" && cfg.DeployAppIngress != DeployAppIngressTunnel {
		return fmt.Errorf("DEPLOY_APP_INGRESS must be empty or %q (got %q)", DeployAppIngressTunnel, cfg.DeployAppIngress)
	}
	if cfg.DeployAppIngress == DeployAppIngressTunnel {
		if cfg.DeployAppIngressPort < 1 || cfg.DeployAppIngressPort > 65535 {
			return fmt.Errorf("DEPLOY_APP_INGRESS_PORT must be 1-65535 (got %d)", cfg.DeployAppIngressPort)
		}
		if cfg.DeployAppIngressPort == cfg.Port {
			return fmt.Errorf("DEPLOY_APP_INGRESS_PORT must differ from VM_AGENT_PORT (%d)", cfg.Port)
		}
	}
	return nil
}
