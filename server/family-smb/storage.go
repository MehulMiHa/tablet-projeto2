package main

import (
	"hash/fnv"
	"io"
	"os"
	"path"
	"strings"
	"syscall"
	"time"

	filesystem "github.com/go-filesystems/interface"
	"github.com/pkg/sftp"
)

const maxFileSize = 8 * 1024 * 1024 * 1024

func sharePath(value string) (string, error) {
	parts := strings.FieldsFunc(value, func(c rune) bool { return c == '/' || c == '\\' })
	for _, part := range parts {
		if part == "." || part == ".." || strings.ContainsAny(part, "\x00:*?\"<>|") {
			return "", os.ErrInvalid
		}
	}
	return "/" + strings.Join(parts, "/"), nil
}

func (r *remote) file(name string) (*sftp.Client, string, error) {
	canonical, err := sharePath(name)
	if err != nil {
		return nil, "", err
	}
	s, err := r.client()
	return s, canonical, err
}

func (r *remote) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.active == nil {
		return nil
	}
	return r.active.Close()
}

func inode(name string) uint64 {
	hash := fnv.New64a()
	_, _ = hash.Write([]byte(name))
	return hash.Sum64()
}

func (r *remote) Stat(name string) (filesystem.Stat, error) {
	s, name, err := r.file(name)
	if err != nil {
		return nil, err
	}
	info, err := s.Stat(name)
	if err != nil {
		return nil, err
	}
	mode := uint16(0o100600)
	if info.IsDir() {
		mode = 0o40700
	}
	return filesystem.NewStat(mode, uint64(info.Size()), inode(name)), nil
}

func (r *remote) ListDir(name string) ([]filesystem.DirEntry, error) {
	s, name, err := r.file(name)
	if err != nil {
		return nil, err
	}
	items, err := s.ReadDir(name)
	if err != nil {
		return nil, err
	}
	entries := make([]filesystem.DirEntry, 0, len(items))
	for _, item := range items {
		kind := uint8(8) // regular file
		if item.IsDir() {
			kind = 4
		}
		entries = append(entries, filesystem.NewDirEntry(inode(path.Join(name, item.Name())), item.Name(), kind))
	}
	return entries, nil
}

func (r *remote) Times(name string) (filesystem.FileTimes, error) {
	s, name, err := r.file(name)
	if err != nil {
		return filesystem.FileTimes{}, err
	}
	info, err := s.Stat(name)
	if err != nil {
		return filesystem.FileTimes{}, err
	}
	stamp := filesystem.NewTimestamp(info.ModTime(), time.Second)
	return filesystem.FileTimes{Atime: stamp, Mtime: stamp}, nil
}

func (r *remote) ReadFile(string) ([]byte, error)             { return nil, os.ErrPermission }
func (r *remote) WriteFile(string, []byte, os.FileMode) error { return os.ErrPermission }
func (r *remote) ReadLink(string) (string, error)             { return "", os.ErrInvalid }

func (r *remote) MkDir(name string, _ os.FileMode) error {
	s, name, err := r.file(name)
	if err != nil {
		return err
	}
	return s.Mkdir(name)
}
func (r *remote) DeleteFile(name string) error {
	s, name, err := r.file(name)
	if err != nil {
		return err
	}
	return s.Remove(name)
}
func (r *remote) DeleteDir(name string) error {
	s, name, err := r.file(name)
	if err != nil {
		return err
	}
	return s.RemoveDirectory(name)
}
func (r *remote) Rename(old, new string) error {
	s, old, err := r.file(old)
	if err != nil {
		return err
	}
	new, err = sharePath(new)
	if err != nil {
		return err
	}
	return s.Rename(old, new)
}

type reader struct {
	*sftp.File
	size int64
}

func (f reader) Size() int64 { return f.size }

func (r *remote) OpenFile(name string) (filesystem.File, error) {
	s, name, err := r.file(name)
	if err != nil {
		return nil, err
	}
	info, err := s.Stat(name)
	if err != nil {
		return nil, err
	}
	f, err := s.Open(name)
	if err != nil {
		return nil, err
	}
	return reader{f, info.Size()}, nil
}

type upload struct {
	*os.File
	store  *remote
	name   string
	failed bool
}

func (r *remote) OpenNewFile(name string) (filesystem.WritableFile, error) {
	name, err := sharePath(name)
	if err != nil {
		return nil, err
	}
	select {
	case r.staged <- struct{}{}:
	default:
		return nil, os.ErrPermission
	}
	f, err := os.CreateTemp("", "eddy-smb-upload-")
	if err != nil {
		<-r.staged
		return nil, err
	}
	if err := os.Remove(f.Name()); err != nil {
		f.Close()
		<-r.staged
		return nil, err
	}
	return &upload{File: f, store: r, name: name}, nil
}

func (f *upload) Size() int64 {
	if info, err := f.File.Stat(); err == nil {
		return info.Size()
	}
	return 0
}
func (f *upload) WriteAt(p []byte, off int64) (int, error) {
	if off < 0 || off > maxFileSize-int64(len(p)) {
		f.failed = true
		return 0, os.ErrInvalid
	}
	var disk syscall.Statfs_t
	if err := syscall.Fstatfs(int(f.Fd()), &disk); err != nil ||
		disk.Bavail*uint64(disk.Bsize) < (2<<30)+uint64(len(p)) {
		f.failed = true
		return 0, syscall.ENOSPC
	}
	n, err := f.File.WriteAt(p, off)
	f.failed = f.failed || err != nil
	return n, err
}
func (f *upload) Truncate(size int64) error {
	if size < 0 || size > maxFileSize {
		f.failed = true
		return os.ErrInvalid
	}
	err := f.File.Truncate(size)
	f.failed = f.failed || err != nil
	return err
}
func (f *upload) Close() error {
	defer func() { <-f.store.staged }()
	return f.File.Close()
}

func (f *upload) Commit() error {
	if f.failed {
		return os.ErrPermission
	}
	s, transport, err := f.store.connect()
	if err != nil {
		return err
	}
	// Closing the SSH transport without a successful SFTP CLOSE aborts a
	// failed transfer, so the catalogue never exposes a partial file.
	defer transport.Close()
	out, err := s.OpenFile(f.name, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	_, err = io.CopyBuffer(struct{ io.Writer }{out}, struct{ io.Reader }{f.File}, make([]byte, 32*1024))
	if err != nil {
		return err
	}
	return out.Close()
}
