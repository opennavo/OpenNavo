package store

import (
	"context"
	"fmt"
	"sort"
	"sync"
	"time"

	"gorm.io/gorm"
)

type visBatch struct {
	done    chan struct{}
	cancel  context.CancelFunc
	aborted bool
	waiters int
	val     int64
	err     error
}

// visibilityBatcher coalesces concurrent VisibilityGeneration reads per DB handle
// while preserving strict linearizability: a caller arriving while an earlier query
// is already in flight never receives that pre-arrival snapshot, and instead joins
// a single follow-up (`next`) batch executed immediately after `active` completes.
type visibilityBatcher struct {
	mu     sync.Mutex
	active *visBatch
	next   *visBatch
}

var visibilityBatchers sync.Map // map[string]*visibilityBatcher

func batcherForKey(key string) *visibilityBatcher {
	if existing, ok := visibilityBatchers.Load(key); ok {
		return existing.(*visibilityBatcher)
	}
	created := &visibilityBatcher{}
	actual, _ := visibilityBatchers.LoadOrStore(key, created)
	return actual.(*visibilityBatcher)
}

func (b *visibilityBatcher) do(ctx context.Context, queryFn func(context.Context) (int64, error)) (int64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	b.mu.Lock()
	var batch *visBatch
	if b.active == nil {
		baseCtx := context.WithoutCancel(ctx)
		qCtx, cancel := context.WithTimeout(baseCtx, 5*time.Second)
		batch = &visBatch{
			done:    make(chan struct{}),
			cancel:  cancel,
			waiters: 1,
		}
		b.active = batch
		b.mu.Unlock()
		go b.run(baseCtx, qCtx, batch, queryFn)
	} else {
		if b.next == nil {
			b.next = &visBatch{
				done: make(chan struct{}),
			}
		}
		batch = b.next
		batch.waiters++
		b.mu.Unlock()
	}

	select {
	case <-batch.done:
		return batch.val, batch.err
	case <-ctx.Done():
		b.mu.Lock()
		select {
		case <-batch.done:
			b.mu.Unlock()
			return 0, ctx.Err()
		default:
		}
		batch.waiters--
		if batch.waiters == 0 {
			batch.aborted = true
			if b.next == batch {
				b.next = nil
			} else if batch.cancel != nil {
				batch.cancel()
			}
		}
		b.mu.Unlock()
		return 0, ctx.Err()
	}
}

func (b *visibilityBatcher) run(
	baseCtx context.Context,
	qCtx context.Context,
	batch *visBatch,
	queryFn func(context.Context) (int64, error),
) {
	for {
		val, err := queryFn(qCtx)
		if batch.cancel != nil {
			batch.cancel()
		}

		b.mu.Lock()
		batch.val, batch.err = val, err
		close(batch.done)

		if b.next == nil || b.next.waiters == 0 || b.next.aborted {
			b.next = nil
			b.active = nil
			b.mu.Unlock()
			return
		}
		batch = b.next
		b.next = nil
		b.active = batch
		var cancel context.CancelFunc
		qCtx, cancel = context.WithTimeout(baseCtx, 5*time.Second)
		batch.cancel = cancel
		b.mu.Unlock()
	}
}

func (s *Store) queryVisibilityGeneration(ctx context.Context) (int64, error) {
	var generation int64
	err := s.DB.WithContext(ctx).Raw("SELECT generation FROM catalog_visibility WHERE id=true").Scan(&generation).Error
	return generation, err
}

func (s *Store) VisibilityGeneration(ctx context.Context) (int64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if s.DB == nil {
		return 0, gorm.ErrInvalidDB
	}
	pool := resolveConnPool(s.DB)
	if _, inTx := pool.(gorm.TxCommitter); inTx || pool == nil {
		return s.queryVisibilityGeneration(ctx)
	}
	key := fmt.Sprintf("%p", pool)
	if sqlDB, err := s.DB.DB(); err == nil && sqlDB != nil {
		key = fmt.Sprintf("%p", sqlDB)
	}
	return batcherForKey(key).do(ctx, s.queryVisibilityGeneration)
}

type SnapshotVisibility struct {
	RevocationGeneration int64
	SnapshotRevocation   int64
}

func (s *Store) SnapshotVisibility(ctx context.Context) (SnapshotVisibility, error) {
	var state SnapshotVisibility
	err := s.DB.WithContext(ctx).Raw("SELECT revocation_generation,snapshot_revocation FROM catalog_visibility WHERE id=true").Scan(&state).Error
	return state, err
}

func (s *Store) CompleteSnapshotRevocation(ctx context.Context, generation int64, current SnapshotRecord) error {
	return s.WithTx(ctx, func(tx *gorm.DB) error {
		if err := tx.Exec("DELETE FROM catalog_snapshots WHERE storage_key<>?", current.StorageKey).Error; err != nil {
			return err
		}
		if err := tx.Exec(`DELETE FROM app_config WHERE (key LIKE 'catalog.snapshotManifest:%' OR key LIKE 'catalog.snapshotModernBase:%') AND key NOT IN (?,?)`, "catalog.snapshotManifest:"+current.SHA256, "catalog.snapshotModernBase:"+current.SHA256).Error; err != nil {
			return err
		}
		return tx.Exec("UPDATE catalog_visibility SET snapshot_revocation=GREATEST(snapshot_revocation,?) WHERE id=true", generation).Error
	})
}

// PrivatePackageTokens lists the tokens of packages that are private and still in the catalog.
// Revocation uses it for its self-check. Removed packages are excluded: they never enter a bundle,
// so keeping them would only make the check refuse a token that cannot appear. The order is fixed
// so the set is reproducible for logs and tests.
func (s *Store) PrivatePackageTokens(ctx context.Context) ([]string, error) {
	tokens := []string{}
	err := s.DB.WithContext(ctx).Raw(`SELECT p.token FROM packages p JOIN package_meta m ON m.package_id=p.id WHERE m.private AND p.removed_at IS NULL ORDER BY p.token`).Scan(&tokens).Error
	sort.Strings(tokens)
	return tokens, err
}
