package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

type fakeBasePool struct {
	gorm.ConnPool
}

type fakeTxPool struct {
	gorm.ConnPool
	queryCount *atomic.Int32
}

func (fakeTxPool) Commit() error   { return nil }
func (fakeTxPool) Rollback() error { return nil }
func (p fakeTxPool) QueryContext(context.Context, string, ...any) (*sql.Rows, error) {
	if p.queryCount != nil {
		p.queryCount.Add(1)
	}
	return nil, errors.New("tx query intercepted")
}

func TestOutboxWakeChannelAndNilSafety(t *testing.T) {
	require.Equal(t, "jobs:outbox:wake", OutboxWakeChannel(nil))
	for db, want := range map[int]string{0: "jobs:outbox:wake", 7: "jobs:outbox:wake:db:7"} {
		client := redis.NewClient(&redis.Options{DB: db})
		require.Equal(t, want, OutboxWakeChannel(client))
		require.NoError(t, client.Close())
	}
	PublishOutboxWake(context.Background(), nil)
	var st *Store
	st.NotifyOutbox(context.Background())
	wake, stop := SubscribeOutboxWake(context.Background(), nil, nil)
	require.Nil(t, wake)
	stop()
}

func TestWithOutboxPendingNestedAndDryRunSemantics(t *testing.T) {
	basePool := &fakeBasePool{}
	var txQueries atomic.Int32
	outerDB, err := gorm.Open(postgres.New(postgres.Config{Conn: basePool}), &gorm.Config{DisableAutomaticPing: true})
	require.NoError(t, err)
	// Mirror real GORM db.Begin(): Config.ConnPool remains the non-nil base pool while Statement.ConnPool holds the TxCommitter.
	txStmt := &gorm.Statement{ConnPool: fakeTxPool{queryCount: &txQueries}}
	txDB := &gorm.DB{
		Config:    outerDB.Config,
		Statement: txStmt,
	}
	txStmt.DB = txDB
	require.False(t, inTransaction(outerDB))
	require.True(t, inTransaction(txDB))

	// Transactional Store.VisibilityGeneration must also detect Statement.ConnPool and bypass the shared batcher.
	baseKey := fmt.Sprintf("%p", basePool)
	visibilityBatchers.Delete(baseKey)
	_, err = (&Store{DB: txDB}).VisibilityGeneration(context.Background())
	require.ErrorContains(t, err, "tx query intercepted")
	require.Equal(t, int32(1), txQueries.Load())
	_, loaded := visibilityBatchers.Load(baseKey)
	require.False(t, loaded, "transactional VisibilityGeneration must not register or enter shared visibilityBatcher")

	// 1. Inner savepoint commits queued work -> outer commit wakes exactly once after outer finishes.
	wakes := 0
	outerCtx, finishOuter := WithOutboxPending(context.Background(), outerDB)
	txDB.Statement.Context = outerCtx

	innerCtx, finishInner := WithOutboxPending(context.Background(), txDB)
	MarkOutboxQueued(innerCtx, txDB)
	finishInner(true, func() { wakes++ })
	require.Equal(t, 0, wakes, "inner savepoint must never fire wake before outer commit")

	finishOuter(true, func() { wakes++ })
	require.Equal(t, 1, wakes, "outer commit must fire wake once")

	// 2. Inner savepoint commits queued work, but outer transaction rolls back (e.g. DryRun preview) -> zero wakes.
	wakes = 0
	outerCtx, finishOuter = WithOutboxPending(context.Background(), outerDB)
	txDB.Statement.Context = outerCtx
	innerCtx, finishInner = WithOutboxPending(outerCtx, txDB)
	MarkOutboxQueued(innerCtx, txDB)
	finishInner(true, func() { wakes++ })
	finishOuter(false, func() { wakes++ })
	require.Equal(t, 0, wakes, "rolled-back outer transaction must never fire wake")

	// 3. Inner savepoint rolls back after queuing work, outer commits without queuing -> zero wakes.
	wakes = 0
	outerCtx, finishOuter = WithOutboxPending(context.Background(), outerDB)
	txDB.Statement.Context = outerCtx
	innerCtx, finishInner = WithOutboxPending(outerCtx, txDB)
	MarkOutboxQueued(innerCtx, txDB)
	finishInner(false, func() { wakes++ })
	finishOuter(true, func() { wakes++ })
	require.Equal(t, 0, wakes, "rolled-back inner savepoint must not leak queued flag to outer")
}

func TestVisibilityBatcherLinearizabilityAndCancellationIsolation(t *testing.T) {
	b := &visibilityBatcher{}
	var dbGen atomic.Int64
	dbGen.Store(10)

	var activeQueries atomic.Int32
	var maxConcurrent atomic.Int32
	var totalQueries atomic.Int32

	firstStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	var once sync.Once

	queryFn := func(ctx context.Context) (int64, error) {
		cur := activeQueries.Add(1)
		for {
			prev := maxConcurrent.Load()
			if cur <= prev || maxConcurrent.CompareAndSwap(prev, cur) {
				break
			}
		}
		defer activeQueries.Add(-1)

		callNum := totalQueries.Add(1)
		if callNum == 1 {
			once.Do(func() { close(firstStarted) })
			select {
			case <-releaseFirst:
			case <-ctx.Done():
				return 0, ctx.Err()
			}
			// Simulate stale pre-commit snapshot returning 10 even after dbGen bumped to 11.
			return 10, nil
		}
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		return dbGen.Load(), nil
	}

	// Start pre-commit caller 1 (will observe generation 10).
	var g1 int64
	var err1 error
	var wg1 sync.WaitGroup
	wg1.Add(1)
	go func() {
		defer wg1.Done()
		g1, err1 = b.do(context.Background(), queryFn)
	}()

	<-firstStarted
	// Admin commits visibility update: generation becomes 11 while query 1 is still in flight.
	dbGen.Store(11)

	// 8 post-commit callers arrive; 1 of them cancels its context before query 1 finishes.
	cancelCtx, cancel := context.WithCancel(context.Background())
	cancelledDone := make(chan error, 1)
	go func() {
		_, err := b.do(cancelCtx, queryFn)
		cancelledDone <- err
	}()

	const postCallers = 7
	results := make([]int64, postCallers)
	errs := make([]error, postCallers)
	var wgPost sync.WaitGroup
	wgPost.Add(postCallers)
	for i := range postCallers {
		go func(idx int) {
			defer wgPost.Done()
			results[idx], errs[idx] = b.do(context.Background(), queryFn)
		}(i)
	}

	// Give post-commit callers a moment to join `next`, then cancel one waiter.
	time.Sleep(15 * time.Millisecond)
	cancel()
	require.ErrorIs(t, <-cancelledDone, context.Canceled)

	// Release query 1; `next` must execute ONE fresh query observing generation 11.
	close(releaseFirst)
	wg1.Wait()
	wgPost.Wait()

	require.NoError(t, err1)
	require.Equal(t, int64(10), g1)
	for i := range postCallers {
		require.NoError(t, errs[i])
		require.Equal(t, int64(11), results[i], "post-commit caller must never observe pre-commit snapshot")
	}
	require.Equal(t, int32(1), maxConcurrent.Load(), "never more than 1 concurrent DB query")
	require.Equal(t, int32(2), totalQueries.Load(), "all 7 post-commit callers coalesce into 1 follow-up query")
}
