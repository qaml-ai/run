package store

import (
	"context"
	"errors"
	"io"
)

var (
	// ErrObjectNotFound indicates the object key does not exist in ObjectStore.
	ErrObjectNotFound = errors.New("object not found")
	// ErrPreconditionFailed indicates PutIfNotExists or PutIfMatch ETag check failed.
	ErrPreconditionFailed = errors.New("precondition failed")
)

// ObjectMeta describes metadata returned by Head, Put, or List.
type ObjectMeta struct {
	Key         string
	Size        int64
	ETag        string
	ContentType string
}

// ObjectStore abstracts portable blob storage (in-memory, filesystem w/ flock CAS, S3/R2/MinIO, S3 Express, or Azure Blob).
type ObjectStore interface {
	Put(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error)
	PutIfNotExists(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error)
	PutIfMatch(ctx context.Context, key string, etag string, data []byte, contentType string) (ObjectMeta, error)
	Get(ctx context.Context, key string) ([]byte, ObjectMeta, error)
	GetRange(ctx context.Context, key string, offset, limit int64) (io.ReadCloser, ObjectMeta, error)
	Head(ctx context.Context, key string) (ObjectMeta, error)
	Delete(ctx context.Context, key string) error
	// List returns objects whose Key starts with prefix and satisfies Key > startAfter (UTF-8 byte order),
	// sorted strictly ascending lexicographically by Key, and truncated to at most limit items when limit > 0
	// (or all matching items when limit <= 0). Every backend MUST uphold this contract.
	List(ctx context.Context, prefix, startAfter string, limit int) ([]ObjectMeta, error)
}
