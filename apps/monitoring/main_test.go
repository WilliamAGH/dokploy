package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
)

func TestServeWithGracefulShutdownReturnsNilOnCancel(t *testing.T) {
	app := fiber.New(fiber.Config{
		DisableStartupMessage: true,
		ReadTimeout:           5 * time.Second,
		WriteTimeout:          5 * time.Second,
		IdleTimeout:           10 * time.Second,
	})
	app.Get("/health", func(c *fiber.Ctx) error {
		return c.SendStatus(fiber.StatusOK)
	})

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- serveWithGracefulShutdown(ctx, app, ln, 2*time.Second)
	}()

	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get("http://" + ln.Addr().String() + "/health")
	if err != nil {
		t.Fatalf("GET /health: %v", err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /health, got %d", resp.StatusCode)
	}

	cancel()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("expected nil error on graceful shutdown, got %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for graceful shutdown")
	}
}

func TestServeWithGracefulShutdownPreCancelledContextReturnsNil(t *testing.T) {
	app := fiber.New(fiber.Config{DisableStartupMessage: true})
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	if err := serveWithGracefulShutdown(ctx, app, ln, time.Second); err != nil {
		t.Fatalf("expected nil on pre-cancelled context, got %v", err)
	}
}

type stubAddr struct{}

func (stubAddr) Network() string { return "tcp" }
func (stubAddr) String() string  { return "127.0.0.1:0" }

type failingListener struct {
	err error
}

func (l *failingListener) Accept() (net.Conn, error) { return nil, l.err }
func (l *failingListener) Close() error              { return nil }
func (l *failingListener) Addr() net.Addr            { return stubAddr{} }

func TestServeWithGracefulShutdownPropagatesListenError(t *testing.T) {
	app := fiber.New(fiber.Config{DisableStartupMessage: true})
	wantErr := errors.New("accept boom")
	ln := &failingListener{err: wantErr}

	done := make(chan error, 1)
	go func() {
		done <- serveWithGracefulShutdown(context.Background(), app, ln, time.Second)
	}()

	select {
	case got := <-done:
		if !errors.Is(got, wantErr) {
			t.Fatalf("expected %v, got %v", wantErr, got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for failing-listener exit")
	}
}

func TestStartPeriodicLoopCancelsAndWaitsBeforeParentCancel(t *testing.T) {
	started := make(chan struct{})
	var notifyOnce bool

	stop := startPeriodicLoop(context.Background(), 5*time.Millisecond, func(loopCtx context.Context) {
		if !notifyOnce {
			notifyOnce = true
			close(started)
		}
		<-loopCtx.Done()
	})

	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for periodic tick")
	}

	done := make(chan struct{})
	go func() {
		stop()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("stop deadlocked waiting for periodic loop without parent cancellation")
	}
}

func TestStartPeriodicLoopSkipsTicksWhenPreCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	ticks := make(chan struct{}, 1)
	stop := startPeriodicLoop(ctx, time.Millisecond, func(context.Context) {
		select {
		case ticks <- struct{}{}:
		default:
		}
	})
	time.Sleep(15 * time.Millisecond)
	stop()

	select {
	case <-ticks:
		t.Fatal("expected pre-cancelled periodic loop not to invoke tick")
	default:
	}
}

func TestRunInotifyWaitReturnsNilOnCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- runInotifyWait(ctx)
	}()

	select {
	case err := <-done:
		t.Fatalf("runInotifyWait exited before cancellation: %v", err)
	case <-time.After(20 * time.Millisecond):
	}

	cancel()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("expected nil error on cancellation, got %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for runInotifyWait to return")
	}
}
