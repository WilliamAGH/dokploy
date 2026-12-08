package containers

import (
	"strings"
	"sync"

	"github.com/mauriciogm/dokploy/apps/monitoring/config"
)

var (
	monitorConfigMu sync.RWMutex
	monitorConfig   *MonitoringConfig
)

func LoadConfig() error {
	cfg := config.GetMetricsConfig()
	next := &MonitoringConfig{
		IncludeServices: make([]string, len(cfg.Containers.Services.Include)),
		ExcludeServices: make([]string, len(cfg.Containers.Services.Exclude)),
	}

	// Convert Include services
	for i, svc := range cfg.Containers.Services.Include {
		next.IncludeServices[i] = svc
	}

	// Convert Exclude services
	for i, appName := range cfg.Containers.Services.Exclude {
		next.ExcludeServices[i] = appName
	}

	monitorConfigMu.Lock()
	monitorConfig = next
	monitorConfigMu.Unlock()

	return nil
}

func currentMonitorConfig() *MonitoringConfig {
	monitorConfigMu.RLock()
	cfg := monitorConfig
	monitorConfigMu.RUnlock()
	return cfg
}

func hasMonitoredServices() bool {
	cfg := currentMonitorConfig()
	return cfg != nil && len(cfg.IncludeServices) > 0
}

func ShouldMonitorContainer(containerName string) bool {
	cfg := currentMonitorConfig()
	if cfg == nil {
		return false
	}

	for _, excluded := range cfg.ExcludeServices {
		if strings.Contains(containerName, excluded) {
			return false
		}
	}

	if len(cfg.IncludeServices) > 0 {
		for _, included := range cfg.IncludeServices {
			if strings.Contains(containerName, included) {
				return true
			}
		}
		return false
	}

	return true
}

func GetServiceName(containerName string) string {
	name := strings.TrimPrefix(containerName, "/")
	parts := strings.Split(name, "-")
	if len(parts) > 1 {
		return strings.Join(parts[:len(parts)-1], "-")
	}
	return name
}
