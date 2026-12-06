package snapshot

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/opennavo/opennavo/server/gen/publicapi"
	"github.com/opennavo/opennavo/server/internal/cache"
	"github.com/opennavo/opennavo/server/internal/domain"
	"github.com/stretchr/testify/require"
)

type memoryCache struct {
	mu      sync.Mutex
	entries map[string][]byte
	saves   int
}

func (m *memoryCache) Load(_ context.Context, key string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	raw, ok := m.entries[key]
	if !ok {
		return nil, errors.New("miss")
	}
	return append([]byte(nil), raw...), nil
}

func (m *memoryCache) Save(_ context.Context, key string, value []byte, _ time.Duration) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.saves++
	m.entries[key] = append([]byte(nil), value...)
	return nil
}

func (m *memoryCache) clear() {
	m.mu.Lock()
	defer m.mu.Unlock()
	clear(m.entries)
}

func TestLinksIfModifiedSharesSingleAtomicEntryWithoutStaleETagDrift(t *testing.T) {
	mem := &memoryCache{entries: map[string][]byte{}}
	linkGen := int64(10)
	svc := &Service{
		Cache: cache.Visibility{
			Backend: mem,
			Generation: func(context.Context) (int64, error) {
				return 4, nil
			},
		},
		linkGeneration: func(context.Context) (int64, error) {
			return linkGen, nil
		},
	}

	v1 := CatalogLinks{
		ETag: `"etag-v1"`,
		Items: []LinkCatalogItem{
			{
				CatalogItem: publicapi.CatalogItem{Token: "raycast", Name: "Raycast 1"},
				BundleIDs:   []string{"com.raycast.macos"},
			},
		},
	}
	v2 := CatalogLinks{
		ETag: `"etag-v2"`,
		Items: []LinkCatalogItem{
			{
				CatalogItem: publicapi.CatalogItem{Token: "raycast", Name: "Raycast 2"},
				BundleIDs:   []string{"com.raycast.macos"},
			},
		},
	}
	allLocales := CatalogLinks{
		ETag: `"etag-all"`,
		Items: []LinkCatalogItem{
			{
				CatalogItem: publicapi.CatalogItem{Token: "raycast", Name: "Raycast All"},
				BundleIDs:   []string{"com.raycast.macos"},
			},
		},
	}

	encodedV1, err := encodeLinksCache(v1)
	require.NoError(t, err)
	encodedV2, err := encodeLinksCache(v2)
	require.NoError(t, err)
	encodedAll, err := encodeLinksCache(allLocales)
	require.NoError(t, err)

	mem.entries["c:links:v1:legacy:10"] = encodedV1
	mem.entries["c:links:v1:all:10"] = encodedAll

	header := `W/"other", W/"etag-v1"`
	got, etag, notModified, err := svc.LinksIfModified(context.Background(), &header)
	require.NoError(t, err)
	require.True(t, notModified)
	require.Equal(t, `"etag-v1"`, etag)
	require.Empty(t, got.Items)
	require.Equal(t, 0, mem.saves)

	full, err := svc.Links(context.Background())
	require.NoError(t, err)
	require.Equal(t, v1, full)
	require.Equal(t, 0, mem.saves)

	linkGen = 11
	mem.entries["c:links:v1:legacy:11"] = encodedV2
	oldHeader := `"etag-v1"`
	got, etag, notModified, err = svc.LinksIfModified(context.Background(), &oldHeader)
	require.NoError(t, err)
	require.False(t, notModified)
	require.Equal(t, `"etag-v2"`, etag)
	require.Equal(t, v2, got)
	require.Equal(t, 0, mem.saves)

	linkGen = 10
	allCtx := domain.WithAllCatalogLocales(context.Background(), true)
	allHeader := `"etag-all"`
	_, etag, notModified, err = svc.LinksIfModified(allCtx, &allHeader)
	require.NoError(t, err)
	require.True(t, notModified)
	require.Equal(t, `"etag-all"`, etag)
}

func TestStaleInFlightRefillAfterLinkWithdrawalCannotOverwriteNewCatalog(t *testing.T) {
	mem := &memoryCache{entries: map[string][]byte{}}
	var mu sync.Mutex
	committedGen := int64(1)

	beforeWithdrawal := CatalogLinks{
		ETag: `"etag-before-withdrawal"`,
		Items: []LinkCatalogItem{
			{
				CatalogItem: publicapi.CatalogItem{Token: "withdrawn-app", Name: "Withdrawn App"},
				BundleIDs:   []string{"example.withdrawn"},
			},
		},
	}
	afterWithdrawal := CatalogLinks{
		ETag:  `"etag-after-withdrawal"`,
		Items: []LinkCatalogItem{},
	}

	slowSnapshotTaken := make(chan struct{})
	releaseSlowRefill := make(chan struct{})
	var once sync.Once

	svc := &Service{
		Cache: cache.Visibility{
			Backend: mem,
			Generation: func(context.Context) (int64, error) {
				return 0, nil
			},
		},
		linkGeneration: func(context.Context) (int64, error) {
			mu.Lock()
			defer mu.Unlock()
			return committedGen, nil
		},
		loadLinksFn: func(context.Context) (CatalogLinks, int64, error) {
			mu.Lock()
			gen := committedGen
			mu.Unlock()
			if gen == 1 {
				once.Do(func() { close(slowSnapshotTaken) })
				<-releaseSlowRefill
				return beforeWithdrawal, gen, nil
			}
			return afterWithdrawal, gen, nil
		},
	}

	slowDone := make(chan error, 1)
	go func() {
		_, err := svc.Links(context.Background())
		slowDone <- err
	}()

	<-slowSnapshotTaken

	mu.Lock()
	committedGen = 2
	mu.Unlock()
	mem.clear()

	fresh, err := svc.Links(context.Background())
	require.NoError(t, err)
	require.Equal(t, afterWithdrawal, fresh)
	require.Equal(t, 1, mem.saves)

	close(releaseSlowRefill)
	require.NoError(t, <-slowDone)
	require.Equal(t, 1, mem.saves, "stale pre-withdrawal refill must not write to cache")

	oldETag := beforeWithdrawal.ETag
	got, etag, notModified, err := svc.LinksIfModified(context.Background(), &oldETag)
	require.NoError(t, err)
	require.False(t, notModified)
	require.Equal(t, afterWithdrawal.ETag, etag)
	require.Empty(t, got.Items)
}
