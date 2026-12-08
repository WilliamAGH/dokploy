package monitoring

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/shirou/gopsutil/v3/cpu"
	"github.com/shirou/gopsutil/v3/disk"
	"github.com/shirou/gopsutil/v3/host"
	"github.com/shirou/gopsutil/v3/mem"
	"github.com/shirou/gopsutil/v3/net"

	"github.com/mauriciogm/dokploy/apps/monitoring/config"
	"github.com/mauriciogm/dokploy/apps/monitoring/database"
)

func TestCollectServerMetricsGuardsErrorsNilAndEmptySlices(t *testing.T) {
	origOut := log.Writer()
	log.SetOutput(io.Discard)
	t.Cleanup(func() { log.SetOutput(origOut) })

	probeErr := errors.New("probe failed")

	tests := []struct {
		name   string
		probes systemProbes
	}{
		{
			name: "all probes return errors",
			probes: systemProbes{
				virtualMemory: func() (*mem.VirtualMemoryStat, error) { return nil, probeErr },
				cpuPercent:    func(time.Duration, bool) ([]float64, error) { return nil, probeErr },
				cpuInfo:       func() ([]cpu.InfoStat, error) { return nil, probeErr },
				diskUsage:     func(string) (*disk.UsageStat, error) { return nil, probeErr },
				netIOCounters: func(bool) ([]net.IOCountersStat, error) { return nil, probeErr },
				hostInfo:      func() (*host.InfoStat, error) { return nil, probeErr },
				osName:        func() string { return "Ubuntu 24.04" },
			},
		},
		{
			name: "all probes return nil pointers and empty slices without error",
			probes: systemProbes{
				virtualMemory: func() (*mem.VirtualMemoryStat, error) { return nil, nil },
				cpuPercent:    func(time.Duration, bool) ([]float64, error) { return []float64{}, nil },
				cpuInfo:       func() ([]cpu.InfoStat, error) { return []cpu.InfoStat{}, nil },
				diskUsage:     func(string) (*disk.UsageStat, error) { return nil, nil },
				netIOCounters: func(bool) ([]net.IOCountersStat, error) { return []net.IOCountersStat{}, nil },
				hostInfo:      func() (*host.InfoStat, error) { return nil, nil },
				osName:        func() string { return "Ubuntu 24.04" },
			},
		},
		{
			name: "zero total memory avoids NaN division",
			probes: systemProbes{
				virtualMemory: func() (*mem.VirtualMemoryStat, error) { return &mem.VirtualMemoryStat{Total: 0, Available: 0}, nil },
				cpuPercent:    func(time.Duration, bool) ([]float64, error) { return []float64{}, nil },
				cpuInfo:       func() ([]cpu.InfoStat, error) { return []cpu.InfoStat{}, nil },
				diskUsage:     func(string) (*disk.UsageStat, error) { return &disk.UsageStat{}, nil },
				netIOCounters: func(bool) ([]net.IOCountersStat, error) { return nil, nil },
				hostInfo:      func() (*host.InfoStat, error) { return &host.InfoStat{}, nil },
				osName:        func() string { return "Ubuntu 24.04" },
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			metric := collectServerMetrics(tc.probes)

			if _, err := time.Parse(time.RFC3339Nano, metric.Timestamp); err != nil {
				t.Fatalf("invalid timestamp %q: %v", metric.Timestamp, err)
			}
			if metric.OS != "Ubuntu 24.04" || metric.Distro != "Ubuntu 24.04" {
				t.Fatalf("got OS=%q Distro=%q, want Ubuntu 24.04", metric.OS, metric.Distro)
			}
			if metric.CPUCores <= 0 {
				t.Fatalf("got CPUCores=%d, want > 0", metric.CPUCores)
			}
			for field, val := range map[string]float64{
				"CPU":        metric.CPU,
				"CPUSpeed":   metric.CPUSpeed,
				"MemUsed":    metric.MemUsed,
				"MemUsedGB":  metric.MemUsedGB,
				"MemTotal":   metric.MemTotal,
				"DiskUsed":   metric.DiskUsed,
				"TotalDisk":  metric.TotalDisk,
				"NetworkIn":  metric.NetworkIn,
				"NetworkOut": metric.NetworkOut,
			} {
				if math.IsNaN(val) || math.IsInf(val, 0) {
					t.Fatalf("%s is not finite: %v", field, val)
				}
			}
			if metric.MemUsed != 0 || metric.CPU != 0 || metric.CPUSpeed != 0 || metric.CPUPhysicalCores != 0 {
				t.Fatalf("expected zero defaults on missing probes, got %+v", metric)
			}
		})
	}
}

func TestCollectServerMetricsHandlesEmptyCPUInfoWithOtherProbesPresent(t *testing.T) {
	const gib = 1024 * 1024 * 1024
	const mib = 1024 * 1024

	metric := collectServerMetrics(systemProbes{
		virtualMemory: func() (*mem.VirtualMemoryStat, error) {
			return &mem.VirtualMemoryStat{Total: 16 * gib, Available: 12 * gib}, nil
		},
		cpuPercent: func(time.Duration, bool) ([]float64, error) {
			return []float64{12.5}, nil
		},
		cpuInfo: func() ([]cpu.InfoStat, error) {
			return []cpu.InfoStat{}, nil
		},
		diskUsage: func(string) (*disk.UsageStat, error) {
			return &disk.UsageStat{Total: 100 * gib, UsedPercent: 42.5}, nil
		},
		netIOCounters: func(bool) ([]net.IOCountersStat, error) {
			return []net.IOCountersStat{{BytesRecv: 20 * mib, BytesSent: 10 * mib}}, nil
		},
		hostInfo: func() (*host.InfoStat, error) {
			return &host.InfoStat{KernelVersion: "6.8.0", KernelArch: "aarch64", Uptime: 3600}, nil
		},
		osName: func() string { return "Ubuntu 24.04" },
	})

	if metric.CPU != 12.5 {
		t.Fatalf("CPU = %v, want 12.5", metric.CPU)
	}
	if metric.CPUModel != "" || metric.CPUSpeed != 0 || metric.CPUPhysicalCores != 0 {
		t.Fatalf("expected empty CPU info fields, got model=%q speed=%v cores=%d", metric.CPUModel, metric.CPUSpeed, metric.CPUPhysicalCores)
	}
	if metric.MemTotal != 16 || metric.MemUsedGB != 4 || metric.MemUsed != 25 {
		t.Fatalf("unexpected memory metrics: total=%v usedGB=%v usedPct=%v", metric.MemTotal, metric.MemUsedGB, metric.MemUsed)
	}
	if metric.DiskUsed != 42.5 || metric.TotalDisk != 100 {
		t.Fatalf("unexpected disk metrics: used=%v total=%v", metric.DiskUsed, metric.TotalDisk)
	}
	if metric.NetworkIn != 20 || metric.NetworkOut != 10 {
		t.Fatalf("unexpected network metrics: in=%v out=%v", metric.NetworkIn, metric.NetworkOut)
	}
	if metric.Kernel != "6.8.0" || metric.Arch != "aarch64" || metric.Uptime != 3600 {
		t.Fatalf("unexpected host metrics: kernel=%q arch=%q uptime=%d", metric.Kernel, metric.Arch, metric.Uptime)
	}
}

func TestCollectServerMetricsPopulatesCPUInfoWhenPresent(t *testing.T) {
	metric := collectServerMetrics(systemProbes{
		virtualMemory: func() (*mem.VirtualMemoryStat, error) { return nil, nil },
		cpuPercent:    func(time.Duration, bool) ([]float64, error) { return []float64{5.0}, nil },
		cpuInfo: func() ([]cpu.InfoStat, error) {
			return []cpu.InfoStat{
				{VendorID: "ARM", ModelName: "Neoverse-N1", Mhz: 3000},
				{VendorID: "ARM", ModelName: "Neoverse-N1", Mhz: 3000},
			}, nil
		},
		diskUsage:     func(string) (*disk.UsageStat, error) { return nil, nil },
		netIOCounters: func(bool) ([]net.IOCountersStat, error) { return nil, nil },
		hostInfo:      func() (*host.InfoStat, error) { return nil, nil },
		osName:        func() string { return "Ubuntu 24.04" },
	})

	if metric.CPUModel != "ARM Neoverse-N1" {
		t.Fatalf("CPUModel = %q, want %q", metric.CPUModel, "ARM Neoverse-N1")
	}
	if metric.CPUPhysicalCores != 2 {
		t.Fatalf("CPUPhysicalCores = %d, want 2", metric.CPUPhysicalCores)
	}
	if metric.CPUSpeed != 3000 {
		t.Fatalf("CPUSpeed = %v, want 3000", metric.CPUSpeed)
	}
}

func TestSendAlertCancelsOnContextCancellation(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer srv.Close()
	defer close(release)

	ctx, cancel := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		errCh <- sendAlert(ctx, srv.URL, AlertPayload{Type: "CPU", Value: 95})
	}()

	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for alert HTTP request to reach server")
	}

	cancel()

	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled error, got %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("sendAlert did not abort promptly on context cancellation")
	}
}

func TestCheckThresholdsPostsWrappedPayload(t *testing.T) {
	var received map[string]AlertPayload
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer r.Body.Close()
		if err := json.NewDecoder(r.Body).Decode(&received); err != nil {
			t.Errorf("decode request payload: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	cfg := &config.Config{}
	cfg.Server.ServerType = "dokploy"
	cfg.Server.Token = "secret-token"
	cfg.Server.UrlCallback = srv.URL
	cfg.Server.Thresholds.CPU = 80
	cfg.Server.Thresholds.Memory = 90

	err := checkThresholds(context.Background(), cfg, database.ServerMetric{
		Timestamp: "2026-12-08T11:30:00Z",
		CPU:       85.5,
		MemUsed:   40.0,
	})
	if err != nil {
		t.Fatalf("checkThresholds returned unexpected error: %v", err)
	}

	got, ok := received["json"]
	if !ok {
		t.Fatalf("expected payload wrapped under json key, got %v", received)
	}
	if got.Type != "CPU" || got.Token != "secret-token" || got.Value != 85.5 || got.Threshold != 80 {
		t.Fatalf("unexpected alert payload: %+v", got)
	}
}

func TestSendAlertBoundsLargeErrorResponseBody(t *testing.T) {
	oversized := strings.Repeat("x", maxAlertErrorBodySize+1024)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = io.WriteString(w, oversized)
	}))
	defer srv.Close()

	err := sendAlert(context.Background(), srv.URL, AlertPayload{Type: "Memory"})
	if err == nil {
		t.Fatal("expected non-OK response error")
	}
	if strings.Count(err.Error(), "x") != maxAlertErrorBodySize {
		t.Fatalf("expected truncated error body of %d bytes, got %d", maxAlertErrorBodySize, strings.Count(err.Error(), "x"))
	}
}

func TestCheckThresholdsPreservesContextErrorAndHandlesNilConfig(t *testing.T) {
	if err := checkThresholds(context.Background(), nil, database.ServerMetric{CPU: 99}); err != nil {
		t.Fatalf("expected nil config to return nil, got %v", err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	cfg := &config.Config{}
	cfg.Server.UrlCallback = srv.URL
	cfg.Server.Thresholds.CPU = 50
	cfg.Server.Thresholds.Memory = 50

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	if err := checkThresholds(ctx, cfg, database.ServerMetric{CPU: 90}); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected wrapped context.Canceled for CPU alert, got %v", err)
	}
	if err := checkThresholds(ctx, cfg, database.ServerMetric{CPU: 10, MemUsed: 90}); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected wrapped context.Canceled for memory alert, got %v", err)
	}
}
