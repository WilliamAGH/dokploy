package main

import (
	"context"
	"fmt"
	"log"
	"net"
	"os"
	"os/signal"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/gofiber/fiber/v2/middleware/cors"
	"github.com/joho/godotenv"
	"github.com/mauriciogm/dokploy/apps/monitoring/config"
	"github.com/mauriciogm/dokploy/apps/monitoring/containers"
	"github.com/mauriciogm/dokploy/apps/monitoring/database"
	"github.com/mauriciogm/dokploy/apps/monitoring/inotify"
	"github.com/mauriciogm/dokploy/apps/monitoring/middleware"
	"github.com/mauriciogm/dokploy/apps/monitoring/monitoring"
)

func main() {
	// The Dokploy control plane runs this image as a persistent host inotify
	// reader (long-lived `inotify-wait` container polled via `docker exec ...
	// inotify-scan`), which needs no metrics configuration.
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "inotify-scan":
			root := "/host/proc"
			if len(os.Args) > 2 {
				root = os.Args[2]
			}
			if err := inotify.Scan(root, os.Stdout); err != nil {
				log.Fatal(err)
			}
			return
		case "inotify-wait":
			ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
			defer stop()
			if err := runInotifyWait(ctx); err != nil {
				log.Fatal(err)
			}
			return
		}
	}

	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func runInotifyWait(ctx context.Context) error {
	<-ctx.Done()
	return nil
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	godotenv.Load()

	// Get configuration
	cfg := config.GetMetricsConfig()
	token := cfg.Server.Token
	METRICS_URL_CALLBACK := cfg.Server.UrlCallback
	log.Printf("Environment variables:")
	log.Printf("METRICS_CONFIG: %s", os.Getenv("METRICS_CONFIG"))

	if token == "" || METRICS_URL_CALLBACK == "" {
		return fmt.Errorf("token and urlCallback are required in the configuration")
	}

	db, err := database.InitDB()
	if err != nil {
		return err
	}
	defer db.DB.Close()

	// Iniciar el sistema de limpieza de métricas
	cleanupCron, err := database.StartMetricsCleanup(db.DB, cfg.Server.RetentionDays, cfg.Server.CronJob)
	if err != nil {
		return fmt.Errorf("Error starting metrics cleanup system: %w", err)
	}
	defer func() { <-cleanupCron.Stop().Done() }()

	app := fiber.New(fiber.Config{
		ReadTimeout:  15 * time.Second,
		WriteTimeout: 30 * time.Second,
		IdleTimeout:  60 * time.Second,
	})

	app.Use(cors.New(cors.Config{
		AllowOrigins: "*",
		AllowHeaders: "Origin, Content-Type, Accept, Authorization",
	}))

	app.Get("/health", func(c *fiber.Ctx) error {
		return c.JSON(fiber.Map{
			"status": "ok",
		})
	})

	app.Use(func(c *fiber.Ctx) error {
		if c.Path() == "/health" {
			return c.Next()
		}
		return middleware.AuthMiddleware()(c)
	})

	app.Get("/metrics", func(c *fiber.Ctx) error {
		limit := c.Query("limit", "50")

		var metrics []monitoring.SystemMetrics
		if limit == "all" {
			dbMetrics, err := db.GetAllMetrics()
			if err != nil {
				return c.Status(500).JSON(fiber.Map{
					"error": "Failed to fetch metrics",
				})
			}
			for _, m := range dbMetrics {
				metrics = append(metrics, monitoring.ConvertToSystemMetrics(m))
			}
		} else {
			n, err := strconv.Atoi(limit)
			if err != nil {
				n = 50
			}
			dbMetrics, err := db.GetLastNMetrics(n)
			if err != nil {
				return c.Status(500).JSON(fiber.Map{
					"error": "Failed to fetch metrics",
				})
			}
			for _, m := range dbMetrics {
				metrics = append(metrics, monitoring.ConvertToSystemMetrics(m))
			}
		}

		return c.JSON(metrics)
	})

	containerMonitor, err := containers.NewContainerMonitor(db)
	if err != nil {
		return fmt.Errorf("Failed to create container monitor: %w", err)
	}
	if err := containerMonitor.Start(); err != nil {
		return fmt.Errorf("Failed to start container monitor: %w", err)
	}
	defer containerMonitor.Stop()

	app.Get("/metrics/containers", func(c *fiber.Ctx) error {
		limit := c.Query("limit", "50")
		appName := c.Query("appName", "")

		if appName == "" {
			return c.JSON([]database.ContainerMetric{})
		}

		var metrics []database.ContainerMetric
		var err error

		if limit == "all" {
			metrics, err = db.GetAllMetricsContainer(appName)
		} else {
			limitNum, parseErr := strconv.Atoi(limit)
			if parseErr != nil {
				limitNum = 50
			}
			metrics, err = db.GetLastNContainerMetrics(appName, limitNum)
		}

		if err != nil {
			return c.Status(500).JSON(fiber.Map{
				"error": "Error getting container metrics: " + err.Error(),
			})
		}

		return c.JSON(metrics)
	})

	duration := config.RefreshInterval(cfg.Server.RefreshRate)
	log.Printf("Refreshing server metrics every %v", duration)
	stopMetricsLoop := startPeriodicLoop(ctx, duration, func(loopCtx context.Context) {
		metrics := monitoring.GetServerMetrics()
		if err := db.SaveMetric(metrics); err != nil {
			log.Printf("Error saving metrics: %v", err)
		}

		if err := monitoring.CheckThresholds(loopCtx, metrics); err != nil {
			log.Printf("Error checking thresholds: %v", err)
		}
	})
	defer stopMetricsLoop()

	port := cfg.Server.Port
	if port == 0 {
		port = 3001
	}

	log.Printf("Server starting on port %d", port)
	ln, err := net.Listen("tcp4", ":"+strconv.Itoa(port))
	if err != nil {
		return err
	}
	return serveWithGracefulShutdown(ctx, app, ln, 5*time.Second)
}

func startPeriodicLoop(
	ctx context.Context,
	interval time.Duration,
	tick func(context.Context),
) func() {
	loopCtx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	wg.Add(1)

	go func() {
		defer wg.Done()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()

		for {
			if loopCtx.Err() != nil {
				return
			}
			select {
			case <-loopCtx.Done():
				return
			case <-ticker.C:
				if loopCtx.Err() != nil {
					return
				}
				tick(loopCtx)
			}
		}
	}()

	return func() {
		cancel()
		wg.Wait()
	}
}

func serveWithGracefulShutdown(
	ctx context.Context,
	app *fiber.App,
	ln net.Listener,
	shutdownTimeout time.Duration,
) error {
	if ctx.Err() != nil {
		_ = ln.Close()
		return nil
	}

	listenErr := make(chan error, 1)
	go func() {
		listenErr <- app.Listener(ln)
	}()

	select {
	case err := <-listenErr:
		return err
	case <-ctx.Done():
		log.Printf("Received shutdown signal, shutting down monitoring server")
		if shutdownErr := app.ShutdownWithTimeout(shutdownTimeout); shutdownErr != nil {
			log.Printf("Graceful shutdown timed out; forcing listener close: %v", shutdownErr)
			_ = ln.Close()
		}
		select {
		case err := <-listenErr:
			if err != nil {
				log.Printf("Monitoring server listener stopped with error: %v", err)
			}
		case <-time.After(time.Second):
			// Handle the startup race where ShutdownWithTimeout ran before fasthttp registered ln.
			_ = ln.Close()
			if err := <-listenErr; err != nil {
				log.Printf("Monitoring server listener stopped after force close: %v", err)
			}
		}
		return nil
	}
}
