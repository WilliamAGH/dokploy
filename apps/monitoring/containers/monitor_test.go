package containers

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestContainerMonitorStopCancelsBlockedCollection(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	started := make(chan struct{})
	var closeOnce sync.Once

	cm := &ContainerMonitor{
		ctx:    ctx,
		cancel: cancel,
		collectStats: func(callCtx context.Context) ([]byte, error) {
			closeOnce.Do(func() { close(started) })
			<-callCtx.Done()
			return nil, callCtx.Err()
		},
	}

	cm.startCollection(5*time.Millisecond, func() bool { return true })

	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for collectStats to start")
	}

	done := make(chan struct{})
	go func() {
		cm.Stop()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Stop did not cancel blocked collection promptly")
	}

	// Verify Stop is idempotent when called again.
	cm.Stop()
}

func TestContainerMonitorStopsWhenServicesCleared(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var called atomic.Bool
	cm := &ContainerMonitor{
		ctx:    ctx,
		cancel: cancel,
		collectStats: func(context.Context) ([]byte, error) {
			called.Store(true)
			return nil, nil
		},
	}

	cm.startCollection(5*time.Millisecond, func() bool { return false })

	done := make(chan struct{})
	go func() {
		cm.wg.Wait()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("expected collection loop to exit once hasServices returned false")
	}

	if called.Load() {
		t.Fatal("collectStats should not run when hasServices returns false")
	}
}

func TestContainerMonitorPreCancelledContextSkipsCollection(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	var called atomic.Bool
	cm := &ContainerMonitor{
		ctx:    ctx,
		cancel: cancel,
		collectStats: func(context.Context) ([]byte, error) {
			called.Store(true)
			return nil, nil
		},
	}

	cm.startCollection(time.Millisecond, func() bool { return true })
	time.Sleep(15 * time.Millisecond)
	cm.Stop()

	if called.Load() {
		t.Fatal("expected pre-cancelled collection loop not to invoke collectStats")
	}
}

func TestContainerMonitorStopHandlesNilAndUnstarted(t *testing.T) {
	var nilMonitor *ContainerMonitor
	nilMonitor.Stop()

	unstarted := &ContainerMonitor{}
	unstarted.Stop()
}
