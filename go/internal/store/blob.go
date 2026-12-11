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

// ObjectStore abstracts portable blob storage (in-memory, filesystem w/ flock CAS, or S3/R2/MinIO).
type ObjectStore interface {
	Put(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error)
	PutIfNotExists(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error)
	PutIfMatch(ctx context.Context, key string, etag string, data []byte, contentType string) (ObjectMeta, error)
	Get(ctx context.Context, key string) ([]byte, ObjectMeta, error)
	GetRange(ctx context.Context, key string, offset, limit int64) (io.ReadCloser, ObjectMeta, error)
	Head(ctx context.Context, key string) (ObjectMeta, error)
	Delete(ctx context.Context, key string) error
	List(ctx context.Context, prefix, startAfter string, limit int) ([]ObjectMeta, error)
}
