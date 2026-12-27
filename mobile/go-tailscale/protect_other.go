//go:build !android

package syremotets

func setPlatformProtect(_ func(fd int) bool) {
	// No-op on non-Android host builds (used for unit tests on Linux/macOS).
}
