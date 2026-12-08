package store

import (
	"context"
	"fmt"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"
	"gorm.io/gorm"
)

type outboxPendingKey struct{}

// OutboxWakeChannel scopes outbox wake notifications by Redis database number,
// matching cache invalidation pub/sub isolation across test and staging DBs.
func OutboxWakeChannel(client *redis.Client) string {
	if client == nil || client.Options().DB == 0 {
		return "jobs:outbox:wake"
	}
	return fmt.Sprintf("jobs:outbox:wake:db:%d", client.Options().DB)
}

// PublishOutboxWake sends a best-effort wake signal to worker outbox dispatchers.
// Callers never fail when Redis pub/sub is unavailable or restricted: durable outbox
// rows remain in PostgreSQL and the worker's fallback ticker still drains them.
func PublishOutboxWake(ctx context.Context, client *redis.Client) {
	if client == nil {
		return
	}
	pubCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer cancel()
	_ = client.Publish(pubCtx, OutboxWakeChannel(client), "1").Err()
}

// NotifyOutbox wakes any listening worker outbox loop when Redis is configured.
func (s *Store) NotifyOutbox(ctx context.Context) {
	if s == nil || s.Redis == nil {
		return
	}
	PublishOutboxWake(ctx, s.Redis)
}

func resolveConnPool(db *gorm.DB) gorm.ConnPool {
	if db == nil {
		return nil
	}
	if db.Statement != nil && db.Statement.ConnPool != nil {
		return db.Statement.ConnPool
	}
	return db.ConnPool
}

func inTransaction(db *gorm.DB) bool {
	_, ok := resolveConnPool(db).(gorm.TxCommitter)
	return ok
}

func markOutboxQueued(ctx context.Context, db *gorm.DB) {
	if flag, ok := ctx.Value(outboxPendingKey{}).(*atomic.Bool); ok {
		flag.Store(true)
		return
	}
	if db != nil && db.Statement != nil && db.Statement.Context != nil {
		if flag, ok := db.Statement.Context.Value(outboxPendingKey{}).(*atomic.Bool); ok {
			flag.Store(true)
		}
	}
}

// MarkOutboxQueued records on the active transaction tracker that durable outbox work
// was inserted so the outermost transaction wakes worker dispatchers upon commit.
func MarkOutboxQueued(ctx context.Context, db *gorm.DB) {
	markOutboxQueued(ctx, db)
}

// WithOutboxPending attaches a transaction-scoped outbox queue flag to ctx.
// When db is already inside an outer transaction (nested savepoint), finish(true, ...)
// propagates the queued flag to the outer transaction instead of firing notify early;
// on rollback/preview (committed == false), no wake is propagated or sent.
func WithOutboxPending(ctx context.Context, db *gorm.DB) (context.Context, func(committed bool, notify func())) {
	nested := inTransaction(db)
	var queued atomic.Bool
	txCtx := context.WithValue(ctx, outboxPendingKey{}, &queued)
	return txCtx, func(committed bool, notify func()) {
		if !committed || !queued.Load() {
			return
		}
		if nested {
			markOutboxQueued(ctx, db)
			return
		}
		if notify != nil {
			notify()
		}
	}
}

// SubscribeOutboxWake listens for outbox wake signals and coalesces bursts into a
// buffered 1-element channel. If client is nil, a nil channel and no-op stop func are returned.
func SubscribeOutboxWake(ctx context.Context, client *redis.Client, logger *slog.Logger) (<-chan struct{}, func()) {
	if client == nil {
		return nil, func() {}
	}
	child, cancel := context.WithCancel(ctx)
	sub := client.Subscribe(child, OutboxWakeChannel(client))
	wake := make(chan struct{}, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			_, err := sub.ReceiveMessage(child)
			if err != nil {
				if child.Err() != nil {
					return
				}
				if logger != nil {
					logger.WarnContext(child, "outbox wake subscription unavailable")
				}
				timer := time.NewTimer(time.Second)
				select {
				case <-child.Done():
					timer.Stop()
					return
				case <-timer.C:
				}
				continue
			}
			select {
			case wake <- struct{}{}:
			default:
			}
		}
	}()
	return wake, func() {
		cancel()
		_ = sub.Close()
		<-done
	}
}
