// Wait: note that database/sql's *sql.DB.BeginTx issues DEFERRED BEGIN on modernc.org/sqlite,
// whereas SQLite cross-process concurrency with WAL wants either single-conn per process or
// an explicit queryer interface (ExecContext / QueryContext / QueryRowContext).
// Let's provide a tiny dbtx interface implemented by both *sql.Conn (with BEGIN IMMEDIATE)
// and *sql.Tx, so all SQLite code uses clean BEGIN IMMEDIATE + COMMIT/ROLLBACK across processes!
package sqlite

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"

	_ "modernc.org/sqlite"

	"github.com/qaml-ai/run/go/migrations"
)

type queryer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// Store implements store.Store backed by modernc.org/sqlite.
type Store struct {
	db       *sql.DB
	isMemory bool
}

// Open opens a SQLite database (file path or :memory:) and configures WAL and busy timeout.
func Open(dsn string) (*Store, error) {
	isMem := dsn == ":memory:" || strings.Contains(dsn, "mode=memory")
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	pragmas := []string{
		"PRAGMA busy_timeout = 10000",
		"PRAGMA foreign_keys = ON",
	}
	if !isMem {
		pragmas = append([]string{"PRAGMA journal_mode = WAL", "PRAGMA synchronous = NORMAL"}, pragmas...)
	}
	for _, p := range pragmas {
		if _, err := db.Exec(p); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("sqlite pragma %q: %w", p, err)
		}
	}
	return &Store{db: db, isMemory: isMem}, nil
}

// Close closes the underlying database pool.
func (s *Store) Close() error {
	return s.db.Close()
}

// Ping verifies database connectivity.
func (s *Store) Ping(ctx context.Context) error {
	return s.db.PingContext(ctx)
}

// Migrate applies embedded SQLite schema migrations idempotently.
func (s *Store) Migrate(ctx context.Context) error {
	if _, err := s.db.ExecContext(ctx, `
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version TEXT PRIMARY KEY,
			applied_at INTEGER NOT NULL
		)`); err != nil {
		return fmt.Errorf("create schema_migrations: %w", err)
	}

	entries, err := migrations.SQLiteFS.ReadDir("sqlite")
	if err != nil {
		return fmt.Errorf("read sqlite migrations: %w", err)
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".sql") {
			continue
		}
		var count int
		if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM schema_migrations WHERE version = ?`, e.Name()).Scan(&count); err != nil {
			return err
		}
		if count > 0 {
			continue
		}
		raw, err := migrations.SQLiteFS.ReadFile("sqlite/" + e.Name())
		if err != nil {
			return err
		}
		if err := s.withWriteTx(ctx, func(q queryer) error {
			if _, err := q.ExecContext(ctx, string(raw)); err != nil {
				return fmt.Errorf("apply migration %s: %w", e.Name(), err)
			}
			_, err := q.ExecContext(ctx, `INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)`, e.Name(), time.Now().UnixMilli())
			return err
		}); err != nil {
			return err
		}
	}
	return nil
}

func isBusyErr(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "database is locked") || strings.Contains(msg, "sqlite_busy")
}

// withWriteTx executes fn inside an explicit BEGIN IMMEDIATE transaction with
// bounded retry on SQLITE_BUSY across OS processes.
func (s *Store) withWriteTx(ctx context.Context, fn func(q queryer) error) error {
	var lastErr error
	for attempt := 0; attempt < 40; attempt++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		conn, err := s.db.Conn(ctx)
		if err != nil {
			if isBusyErr(err) {
				lastErr = err
				time.Sleep(time.Duration(5+attempt*5) * time.Millisecond)
				continue
			}
			return err
		}
		if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
			_ = conn.Close()
			if isBusyErr(err) {
				lastErr = err
				time.Sleep(time.Duration(5+attempt*5) * time.Millisecond)
				continue
			}
			return err
		}

		fnErr := fn(conn)
		if fnErr != nil {
			_, _ = conn.ExecContext(context.Background(), "ROLLBACK")
			_ = conn.Close()
			if isBusyErr(fnErr) {
				lastErr = fnErr
				time.Sleep(time.Duration(5+attempt*5) * time.Millisecond)
				continue
			}
			return fnErr
		}
		if _, err := conn.ExecContext(ctx, "COMMIT"); err != nil {
			_, _ = conn.ExecContext(context.Background(), "ROLLBACK")
			_ = conn.Close()
			if isBusyErr(err) {
				lastErr = err
				time.Sleep(time.Duration(5+attempt*5) * time.Millisecond)
				continue
			}
			return err
		}
		_ = conn.Close()
		return nil
	}
	return fmt.Errorf("sqlite write tx busy after retries: %w", lastErr)
}

func isUniqueConstraint(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "unique constraint failed") || strings.Contains(msg, "constraint failed")
}
