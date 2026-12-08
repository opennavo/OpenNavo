package observability

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/opennavo/opennavo/server/internal/store"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/stretchr/testify/require"
)

func TestBusinessMetricsCoalescesConcurrentScrapesAndCaches30Seconds(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	var loads atomic.Int32
	entered := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once

	m := NewBusinessMetrics(nil)
	m.Now = func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	m.load = func(_ context.Context, _ time.Time) (store.MetricState, error) {
		loads.Add(1)
		once.Do(func() {
			close(entered)
			<-release
		})
		return store.MetricState{
			Packages:        []store.PackageMetric{{Kind: "cask", Count: 42}},
			GitHubRemaining: 4900,
			ChangelogDue:    3,
		}, nil
	}
	registry := prometheus.NewRegistry()
	registry.MustRegister(m)

	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			families, err := registry.Gather()
			require.NoError(t, err)
			require.NotEmpty(t, families)
		})
	}
	<-entered
	// Give sibling goroutines time to hit m.flight.Do simultaneously.
	time.Sleep(25 * time.Millisecond)
	close(release)
	wg.Wait()
	require.Equal(t, int32(1), loads.Load(), "concurrent scrapes share one MetricState refresh")

	// Within the 30-second window (including >15s), cached state is served without re-querying.
	mu.Lock()
	now = now.Add(20 * time.Second)
	mu.Unlock()
	_, err := registry.Gather()
	require.NoError(t, err)
	require.Equal(t, int32(1), loads.Load())

	// Past 30 seconds, the next scrape refreshes MetricState.
	mu.Lock()
	now = now.Add(11 * time.Second)
	mu.Unlock()
	_, err = registry.Gather()
	require.NoError(t, err)
	require.Equal(t, int32(2), loads.Load())
}
