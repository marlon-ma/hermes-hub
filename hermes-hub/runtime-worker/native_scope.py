"""Explicit immutable native identities; no ambient profile/board selection.

These validate address syntax only. Callers must authorize the registered
installation/board before constructing a request, and verify native existence.
"""
from __future__ import annotations
from dataclasses import dataclass
import re

_NAME = re.compile(r'[a-z0-9][a-z0-9_-]{0,63}\Z')

def _validate(name: str) -> None:
    if not isinstance(name, str) or not _NAME.fullmatch(name):
        raise ValueError('Invalid native scope')

@dataclass(frozen=True)
class ProfileScope:
    name: str = 'default'

    def __post_init__(self) -> None:
        _validate(self.name)

    @property
    def home(self) -> str:
        return '/opt/data' if self.name == 'default' else f'/opt/data/profiles/{self.name}'

    def key(self, runtime_id: str, object_id: str = '') -> tuple[str, str, str]:
        return runtime_id, self.name, object_id

    @property
    def outbox_parts(self) -> tuple[str, ...]:
        # Retain the existing default tree; named profiles never fall back to it.
        return () if self.name == 'default' else ('profiles', self.name)

@dataclass(frozen=True)
class BoardScope:
    name: str = 'default'

    def __post_init__(self) -> None:
        _validate(self.name)

    @property
    def directory(self) -> str:
        return '/opt/data/kanban' if self.name == 'default' else f'/opt/data/kanban/boards/{self.name}'

    @property
    def database_path(self) -> str:
        return '/opt/data/kanban.db' if self.name == 'default' else f'{self.directory}/kanban.db'

    @property
    def cli_args(self) -> list[str]:
        return ['--board', self.name]

    def guarded_command(self, command: list[str]) -> list[str]:
        if self.name == 'default':
            return command
        script = PIN_DIRECTORY_SCRIPT + """
import sys
path = sys.argv[1]
directory, name = path.rsplit('/', 1)
parent = pin_directory(directory)
fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
if not stat.S_ISREG(os.fstat(fd).st_mode): raise ValueError('Board unavailable')
os.close(fd)
os.execvp(sys.argv[2], sys.argv[2:])
"""
        return ['python3', '-c', script, self.database_path, *command]

    def key(self, runtime_id: str, object_id: str = '') -> tuple[str, str, str]:
        return runtime_id, self.name, object_id

# Embedded in the container-side stdlib readers. Pin each component, including
# the profile home, so symlinks cannot turn one profile's cache into another's.
PIN_DIRECTORY_SCRIPT = '''
import os, stat
_pinned_fds = []
def pin_directory(path):
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    _pinned_fds.append(fd)
    for part in path.split('/'):
        if not part: continue
        if part in ('.', '..'): raise ValueError('Unsafe store path')
        fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        _pinned_fds.append(fd)
    return fd
'''
