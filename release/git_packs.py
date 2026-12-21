# SPDX-License-Identifier: GPL-2.0-or-later
"""Transfer one pinned source tree per repository, without local Git state."""
import os
from pathlib import Path
import re
import subprocess


def offline_env():
    # Avoid Git overrides, URL rewrites, lazy object downloads and hooks.
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    return dict(env, GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
                GIT_ALLOW_PROTOCOL='', GIT_NO_LAZY_FETCH='1', GIT_NO_REPLACE_OBJECTS='1',
                GIT_OPTIONAL_LOCKS='0', GIT_TERMINAL_PROMPT='0')


def git(path, *args, **options):
    command = ['git', '-c', 'core.hooksPath=/dev/null', *args]
    options.setdefault('stdout', subprocess.PIPE)
    return subprocess.run(command, cwd=path, env=offline_env(), check=True, **options).stdout


def _tree(path, commit):
    if not re.fullmatch('[a-f0-9]{40}', commit):
        raise ValueError('Expected a full commit ID')
    if (path / '.git').is_symlink() or not (path / '.git').exists():
        raise ValueError(f'Missing source repository for {commit}')
    if git(path, 'rev-parse', 'HEAD').decode().strip() != commit:
        raise ValueError(f'Unexpected source revision for {commit}')
    objects = {commit.encode(), git(path, 'rev-parse', commit + '^{tree}').strip()}
    links = {}
    for entry in git(path, 'ls-tree', '-rzt', commit).split(b'\0'):
        if not entry:
            continue
        fields, name = entry.split(b'\t', 1)
        mode, kind, oid = fields.split()
        if mode == b'160000':
            links[name.decode()] = oid.decode()
        elif kind in (b'blob', b'tree'):
            objects.add(oid)
        else:
            raise ValueError('Unexpected source tree entry')
    return objects, links


def _export(folder, repo, commit):
    objects, links = _tree(repo, commit)
    # Enumerate objects explicitly. A revision walk could include the entire
    # private parent history. Disable delta reuse and host-dependent threading.
    with (folder / (commit + '.pack')).open('xb') as output:
        git(repo, 'pack-objects', '--stdout', '--threads=1', '--window=0',
            '--no-reuse-object', '--no-reuse-delta', '--compression=6',
            input=b'\n'.join(sorted(objects)) + b'\n', stdout=output)
    return links


def _restore(folder, repo, commit, origin):
    if not re.fullmatch('[a-f0-9]{40}', commit):
        raise ValueError('Expected a full commit ID')
    # A parent's checkout may have created an empty gitlink directory.
    repo.mkdir(parents=True, exist_ok=True)
    if repo.resolve() != repo or any(repo.iterdir()):
        raise ValueError('Refusing to restore into an existing source tree')
    git(repo, 'init', '--quiet', '--template=', '--object-format=sha1')
    (repo / '.git/shallow').write_text(commit + '\n')
    pack = folder / (commit + '.pack')
    if pack.resolve() != pack or not pack.is_file():
        raise ValueError(f'Missing regular Git pack for {commit}')
    with pack.open('rb') as stream:
        git(repo, 'index-pack', '--stdin', '--threads=1', stdin=stream)
    if origin:
        git(repo, 'remote', 'add', 'origin', origin)
    git(repo, 'checkout', '--quiet', '--detach', commit)
    git(repo, 'fsck', '--full', '--no-dangling')
    expected, links = _tree(repo, commit)
    actual = git(repo, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
    if set(actual.splitlines()) != expected:
        raise ValueError('Git pack contains unrelated objects')
    return links


class Sources:
    """Walk the same pinned graph on both sides of the transfer."""

    def __init__(self, kit: Path, *, restoring: bool):
        self.folder = kit / 'git'
        self.restoring = restoring
        self.commits = set()
        if not restoring:
            self.folder.mkdir()

    def visit(self, repo, commit, *, origin=None):
        if self.restoring:
            links = _restore(self.folder, repo, commit, origin)
        else:
            links = _export(self.folder, repo, commit)
        self.commits.add(commit)
        for name, revision in links.items():
            self.visit(repo / name, revision)
        if links and self.restoring:
            git(repo, 'submodule', 'init')

    def check(self):
        if set(self.folder.iterdir()) != {self.folder / (c + '.pack') for c in self.commits}:
            raise ValueError('Unexpected Git pack inventory')
        return len(self.commits)
