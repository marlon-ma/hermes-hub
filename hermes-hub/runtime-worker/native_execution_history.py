"""Read-only native execution projections. Artifact filenames are not run IDs."""
from native_scope import PIN_DIRECTORY_SCRIPT, ProfileScope, BoardScope

READ_EXECUTIONS = PIN_DIRECTORY_SCRIPT + '''
import json, sys
path, kind, scope = sys.argv[1:4]
parent_path, filename = path.rsplit('/', 1)
parent = pin_directory(parent_path)
try:
    fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
except FileNotFoundError:
    print(json.dumps({'available': False, 'reason': 'Native execution store not created yet', 'runs': []})); sys.exit(0)
if not stat.S_ISREG(os.fstat(fd).st_mode): raise ValueError('Unsafe execution store')
# Use SQLite's own nofollow open, rather than validating a Python descriptor
# and then allowing sqlite3.connect to reopen a replaced symlink. READONLY
# retains SQLite's normal WAL semantics; immutable snapshots would lose runs.
import ctypes, ctypes.util
library = ctypes.util.find_library('sqlite3')
if not library: raise RuntimeError('SQLite shared library unavailable')
sqlite = ctypes.CDLL(library)
def api(name, args, result=ctypes.c_int):
    function = getattr(sqlite, name)
    function.argtypes, function.restype = args, result
    return function
pointer = ctypes.c_void_p
integer = ctypes.c_int
cstring = ctypes.c_char_p
version = api('sqlite3_libversion_number', [])
if version() < 3031000: raise RuntimeError('SQLite nofollow support unavailable')
open_db = api('sqlite3_open_v2', [cstring, ctypes.POINTER(pointer), integer, cstring])
close_db = api('sqlite3_close', [pointer])
prepare = api('sqlite3_prepare_v2', [pointer, cstring, integer, ctypes.POINTER(pointer), ctypes.POINTER(cstring)])
bind_text = api('sqlite3_bind_text', [pointer, integer, cstring, integer, pointer])
step = api('sqlite3_step', [pointer])
finalize = api('sqlite3_finalize', [pointer])
column_count = api('sqlite3_column_count', [pointer])
column_name = api('sqlite3_column_name', [pointer, integer], cstring)
column_type = api('sqlite3_column_type', [pointer, integer])
column_int = api('sqlite3_column_int64', [pointer, integer], ctypes.c_longlong)
column_double = api('sqlite3_column_double', [pointer, integer], ctypes.c_double)
column_text = api('sqlite3_column_text', [pointer, integer], pointer)
column_bytes = api('sqlite3_column_bytes', [pointer, integer])
timeout = api('sqlite3_busy_timeout', [pointer, integer])
# procfs descriptor paths contain a symlink themselves, which NOFOLLOW also
# rejects. Resolve the pinned parent's present location, then let SQLite reject
# any symlink encountered when it opens that complete path, including the leaf.
if sys.platform.startswith('linux'):
    parent_location = os.readlink('/proc/self/fd/%s' % parent)
elif sys.platform == 'darwin':
    import fcntl
    parent_location = fcntl.fcntl(parent, 50, bytes(1024)).split(bytes([0]), 1)[0].decode()
else:
    raise RuntimeError('Pinned directory resolution unavailable')
if parent_location.endswith(' (deleted)'): raise RuntimeError('Execution directory unavailable')
open_path = os.path.join(parent_location, filename)
connection = pointer()
if open_db(open_path.encode(), ctypes.byref(connection), 0x00000001 | 0x01000000, None) != 0:
    if connection: close_db(connection)
    raise RuntimeError('Native execution store unavailable or unsafe')
def query(sql, params=()):
    statement = pointer()
    if prepare(connection, sql.encode(), -1, ctypes.byref(statement), None) != 0:
        raise RuntimeError('Unsupported native execution schema')
    try:
        for index, value in enumerate(params, 1):
            encoded = str(value).encode()
            if bind_text(statement, index, encoded, len(encoded), pointer(-1)) != 0:
                raise RuntimeError('Invalid execution filter')
        result = []
        while True:
            state = step(statement)
            if state == 101: return result
            if state != 100: raise RuntimeError('Execution query unavailable')
            row = {}
            for index in range(column_count(statement)):
                key = column_name(statement, index).decode()
                kind = column_type(statement, index)
                if kind == 5: value = None
                elif kind == 1: value = column_int(statement, index)
                elif kind == 2: value = column_double(statement, index)
                else:
                    size = column_bytes(statement, index)
                    if size > 32768: raise RuntimeError('Execution field too large')
                    raw = column_text(statement, index)
                    value = ctypes.string_at(raw, size).decode('utf-8', errors='replace') if raw else ''
                row[key] = value
            result.append(row)
            if len(result) > 50: raise RuntimeError('Execution result too large')
    finally:
        finalize(statement)
timeout(connection, 5000)
query('PRAGMA query_only=ON')
if kind == 'cron':
    sql = 'SELECT id,job_id,source,status,claimed_at,started_at,finished_at,substr(error,1,2000) error FROM executions'
    params = []
    if scope:
        sql += ' WHERE job_id = ?'; params.append(scope)
    sql += ' ORDER BY claimed_at DESC,id DESC LIMIT 50'
else:
    sql = ''' + '"""' + '''SELECT r.id,r.task_id,r.profile,r.status,r.outcome,r.started_at,r.ended_at,
        substr(r.summary,1,8000) summary,substr(r.error,1,2000) error,
        substr(t.title,1,500) title FROM task_runs r LEFT JOIN tasks t ON t.id=r.task_id
        WHERE r.profile=? ORDER BY r.started_at DESC,r.id DESC LIMIT 50''' + '"""' + '''
    params = [scope]
try:
    rows = query(sql, params)
finally:
    close_db(connection)
print(json.dumps({'available': True, 'runs': rows}))
'''

def execution_command(kind: str, profile: str, board: str = 'default', job_id: str = '') -> list[str]:
    scope = ProfileScope(profile)
    if kind == 'cron':
        import re
        if job_id and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}',job_id):
            raise ValueError('Invalid job identifier')
        path = scope.home + '/cron/executions.db'
        value = job_id
    elif kind == 'kanban':
        path = BoardScope(board).database_path
        value = scope.name
    else:
        raise ValueError('Invalid execution kind')
    return ['python3','-c',READ_EXECUTIONS,path,kind,value]
