// Package migrations embeds versioned SQL migration files for SQLite and PostgreSQL.
package migrations

import "embed"

// SQLiteFS embeds SQLite migration scripts.
//go:embed sqlite/*.sql
var SQLiteFS embed.FS

// PostgresFS embeds PostgreSQL migration scripts.
//go:embed postgres/*.sql
var PostgresFS embed.FS
