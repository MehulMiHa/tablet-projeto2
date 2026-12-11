'use strict';

// The pinned server normally writes a zero-length placeholder on CREATE and
// ignores filesystem Close errors. Eddy publishes a file only after the host
// explicitly closes a complete upload and acknowledges the catalogue save.
const fs = require('node:fs');
const source = 'vendor/github.com/go-filesystems/smb/file.go';
let code = fs.readFileSync(source, 'utf8');

function replaceOnce(before, after) {
  if (code.split(before).length !== 2) throw new Error('Unexpected SMB transport source');
  code = code.replace(before, after);
}

replaceOnce('action := actionOpened', 'action := actionOpened\n\tvar staged filesystem.WritableFile');
replaceOnce(
  `		} else if err := sh.fsys.WriteFile(p, nil, 0o644); err != nil {
			return errorResponse(h, statusFor(err, statusAccessDenied)), nil
		}
		action = actionCreated
		if st, statErr = sh.fsys.Stat(p); statErr != nil {
			return errorResponse(h, statusFor(statErr, statusObjectNameNotFound)), nil
		}`,
  `		} else if opener, ok := sh.fsys.(interface {
			OpenNewFile(string) (filesystem.WritableFile, error)
		}); ok {
			staged, statErr = opener.OpenNewFile(p)
			if statErr != nil {
				return errorResponse(h, statusFor(statErr, statusAccessDenied)), nil
			}
		} else if err := sh.fsys.WriteFile(p, nil, 0o644); err != nil {
			return errorResponse(h, statusFor(err, statusAccessDenied)), nil
		}
		action = actionCreated
		if staged != nil {
			st = filesystem.NewStat(0o100600, 0, 0)
		} else if st, statErr = sh.fsys.Stat(p); statErr != nil {
			return errorResponse(h, statusFor(statErr, statusObjectNameNotFound)), nil
		}`
);
replaceOnce(
  'if !dir {\n\t\tif o, canOpen :=',
  'if staged != nil {\n\t\tof.f, of.w = staged, staged\n\t} else if !dir {\n\t\tif o, canOpen :='
);
replaceOnce(
  '\tc.closeOpen(of)\n\n\tb := append(responseTo(h, statusSuccess), make([]byte, 60)...)',
  `	var closeErr error
	if uploader, ok := of.f.(interface{ Commit() error }); ok {
		if !of.deleteOnClose {
			closeErr = uploader.Commit()
			if closeErr == nil { of.share.notify(of.path, actionAdded) }
		}
		of.deleteOnClose = false
	} else if of.deleteOnClose && !of.ro {
		if of.dir {
			closeErr = of.share.fsys.DeleteDir(of.path)
		} else {
			closeErr = of.share.fsys.DeleteFile(of.path)
		}
		of.deleteOnClose = false
	}
	c.closeOpen(of)
	if closeErr != nil {
		return errorResponse(h, statusFor(closeErr, statusAccessDenied)), nil
	}

	b := append(responseTo(h, statusSuccess), make([]byte, 60)...)`
);
replaceOnce('if action == actionCreated {\n\t\tsh.notify', 'if action == actionCreated && staged == nil {\n\t\tsh.notify');
fs.writeFileSync(source, code);

const infoSource = 'vendor/github.com/go-filesystems/smb/info.go';
code = fs.readFileSync(infoSource, 'utf8');
replaceOnce(
  'if of.pipe == nil {\n\t\trelease := of.share.reading()',
  'if _, staged := of.f.(interface{ Commit() error }); staged {\n\t\tst = filesystem.NewStat(0o100600, uint64(of.f.Size()), 0)\n\t} else if of.pipe == nil {\n\t\trelease := of.share.reading()'
);
replaceOnce(
  '\tcase fileInternalInformation:\n',
  `	case 35: // FileAttributeTagInformation
		b := make([]byte, 8)
		binary.LittleEndian.PutUint32(b, attrs)
		return b

	case 59: // FileIdInformation
		b := make([]byte, 24)
		binary.LittleEndian.PutUint64(b, 1)
		binary.LittleEndian.PutUint64(b[8:], st.Inode())
		return b

	case fileInternalInformation:
`
);
replaceOnce(
  '\tconst bodyLen = 8\n\tb := append(responseTo(h, statusSuccess), make([]byte, bodyLen+len(out))...)',
  `	outputLimit := binary.LittleEndian.Uint32(body[4:])
	status := uint32(statusSuccess)
	if uint64(len(out)) > uint64(outputLimit) {
		out = out[:outputLimit]
		status = statusBufferOverflow
	}
	const bodyLen = 8
	b := append(responseTo(h, status), make([]byte, bodyLen+len(out))...)`
);
fs.writeFileSync(infoSource, code);
