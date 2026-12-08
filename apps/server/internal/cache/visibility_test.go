package cache

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestVisibilityGenerationDiscardsConcurrentRefill(t *testing.T) {
	for _, compressed := range []bool{false, true} {
		t.Run(map[bool]string{false: "json", true: "compressed"}[compressed], func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			memory := &limitedBackend{entries: map[string][]byte{}}
			var generation atomic.Int64
			backend := Visibility{Backend: memory, Generation: func(context.Context) (int64, error) { return generation.Load(), nil }}
			read := ReadThrough[[]string]
			if compressed {
				read = ReadThroughCompressed[[]string]
			}
			started, finish, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
			go func() {
				_, err := read(ctx, backend, "c:test:public", time.Minute, func(context.Context) ([]string, error) {
					close(started)
					select {
					case <-finish:
						return []string{"now-private"}, nil
					case <-ctx.Done():
						return nil, ctx.Err()
					}
				})
				done <- err
			}()
			<-started
			generation.Add(1)
			clear(memory.entries) // The old implementation's after-commit clear.
			close(finish)
			require.NoError(t, <-done)
			require.Empty(t, memory.entries, "the pre-change read must not repopulate the cache")
			fresh, err := read(ctx, backend, "c:test:public", time.Minute, func(context.Context) ([]string, error) { return []string{}, nil })
			require.NoError(t, err)
			require.Empty(t, fresh)
		})
	}
}

func TestVisibilityGenerationSeparatesWriteAfterFinalCheck(t *testing.T) {
	ctx := context.Background()
	memory := &limitedBackend{entries: map[string][]byte{}}
	var generation int64
	backend := Visibility{Backend: memory, Generation: func(context.Context) (int64, error) { return generation, nil }}
	old := Scope(ctx, backend)
	generation++
	// Simulate the final SET racing a commit after its generation check.
	oldScope := old.(visibilityScope)
	require.NoError(t, memory.Save(ctx, oldScope.key("c:pkg:detail"), []byte(`"private"`), time.Minute))
	_, err := Scope(ctx, backend).Load(ctx, "c:pkg:detail")
	require.Error(t, err)
}

func TestVisibilityScopeIdempotentAndSaveManyFencesOnce(t *testing.T) {
	ctx := context.Background()
	memory := &limitedBackend{entries: map[string][]byte{}}
	var generation atomic.Int64
	var calls atomic.Int64
	backend := Visibility{Backend: memory, Generation: func(context.Context) (int64, error) {
		calls.Add(1)
		return generation.Load(), nil
	}}
	scoped := Scope(ctx, backend)
	require.EqualValues(t, 1, calls.Load())
	// Re-scoping an already scoped backend must not re-query Generation.
	rescoped := Scope(ctx, scoped)
	require.Equal(t, Namespace(scoped), Namespace(rescoped))
	require.EqualValues(t, 1, calls.Load())

	entries := []Entry{
		{Key: "c:browse:v2:apps:en-US::1", Value: []byte(`{"buckets":[]}`), TTL: time.Hour},
		{Key: "c:browse:v2:apps:en-US:a:1", Value: []byte(`{"items":[]}`), TTL: time.Hour},
		{Key: "c:browse:v2:apps:fresh", Value: []byte("mark"), TTL: 30 * time.Minute},
	}
	require.NoError(t, SaveMany(ctx, scoped, entries))
	require.EqualValues(t, 2, calls.Load(), "SaveMany checks generation once for the entire batch")
	for _, entry := range entries {
		got, err := scoped.Load(ctx, entry.Key)
		require.NoError(t, err)
		require.Equal(t, entry.Value, got)
	}
	require.Contains(t, memory.entries, "c:browse:v2:apps:visibility:0:fresh")

	// Advancing generation rejects a stale batch without writing any entry.
	generation.Add(1)
	clear(memory.entries)
	require.Error(t, SaveMany(ctx, scoped, entries))
	require.Empty(t, memory.entries)
	require.Error(t, SaveMany(ctx, backend, entries), "unscoped Visibility rejects SaveMany")
}
