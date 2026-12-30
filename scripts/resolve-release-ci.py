#!/usr/bin/env python3
"""Admit complete CI for the exact merged tree and immutable candidate artifact."""
import json
import os
import re
import subprocess
import sys

REQUIRED_JOBS = {'verify', 'test', 'classify'}
ARTIFACT_PREFIX = 'verified-image'
ARTIFACT_JOB = 'test'


def api(repo, path):
    result = subprocess.run(['gh', 'api', f'repos/{repo}/{path}'], capture_output=True, check=False)
    if result.returncode:
        if path.startswith('git/commits/') and b'(HTTP 404)' in result.stderr:
            return None
        result.check_returncode()
    return json.loads(result.stdout)


def git(*args):
    return subprocess.check_output(['git', *args], text=True).strip()


def resolve(repo, commit, tree, parent, requested_run=None):
    pulls = api(repo, f'commits/{commit}/pulls?per_page=100')
    merged = [pr for pr in pulls if pr.get('merged_at') and pr.get('merge_commit_sha') == commit
              and pr['base']['ref'] == 'main' and pr['base']['repo']['full_name'] == repo]
    if len(merged) > 1:
        raise ValueError('Ambiguous merged pull request')
    merged_heads = {pr['head']['sha']: int(pr['number']) for pr in merged}
    for head in [commit] + sorted(set(merged_heads) - {commit}):
        response = api(repo, f'actions/workflows/ci.yml/runs?head_sha={head}&status=success&per_page=100')
        if response['total_count'] > len(response['workflow_runs']):
            raise ValueError('CI run history is incomplete')
        for run in response['workflow_runs']:
            if (run.get('path') != '.github/workflows/ci.yml' or run.get('conclusion') != 'success'
                    or run.get('head_sha') != head or (run.get('head_repository') or {}).get('full_name') != repo):
                continue
            manual = run['event'] == 'workflow_dispatch' and head == commit and run['head_branch'] == 'main'
            pull = run['event'] == 'pull_request' and head in merged_heads
            if not (manual or pull):
                continue
            if pull and run.get('pull_requests'):
                if not any(pr['number'] == merged_heads[head] and pr['base']['ref'] == 'main'
                           and pr['base']['sha'] == parent and pr['head']['sha'] == head
                           for pr in run['pull_requests']):
                    continue
            run_id = int(run['id'])
            if requested_run is not None and run_id != requested_run:
                continue
            response = api(repo, f'actions/runs/{run_id}/jobs?filter=latest&per_page=100')
            if response['total_count'] > len(response['jobs']):
                continue
            jobs = {name: [job for job in response['jobs'] if job['name'] == name] for name in REQUIRED_JOBS}
            if any(len(matches) != 1 or matches[0]['conclusion'] != 'success' for matches in jobs.values()):
                continue
            attempt = int(jobs[ARTIFACT_JOB][0]['run_attempt'])
            response = api(repo, f'actions/runs/{run_id}/artifacts?per_page=100')
            if response['total_count'] > len(response['artifacts']):
                continue
            pattern = re.compile(rf'{re.escape(ARTIFACT_PREFIX)}-([0-9a-f]{{40}})-{attempt}')
            candidates = [(artifact, pattern.fullmatch(artifact['name'])) for artifact in response['artifacts'] if not artifact['expired']]
            candidates = [(artifact, match) for artifact, match in candidates if match]
            if len(candidates) != 1:
                continue
            artifact, match = candidates[0]
            tested = match[1]
            if manual and tested != commit:
                continue
            if pull:
                snapshot = api(repo, f'git/commits/{tested}')
                if (snapshot is None or snapshot['tree']['sha'] != tree
                        or [p['sha'] for p in snapshot['parents']] != [parent, head]):
                    continue
            source_ref = 'refs/heads/main' if manual else f'refs/pull/{merged_heads[head]}/merge'
            return run_id, tested, int(artifact['id']), source_ref
    raise ValueError('No complete CI image matches the merged tree. Run CI on main for this exact commit before releasing.')


def previous_digest(repo, commit, artifact, operation, previous):
    if operation == 'promote-preview' and not previous:
        return ''
    required = {'expand-035':'promote-preview', 'application':'expand-035'}.get(operation)
    if not required or not re.fullmatch('[1-9][0-9]{0,19}', previous):
        raise ValueError('Expected preceding release run')
    path = f'actions/runs/{previous}'
    run = api(repo,path)
    if (run['path'] != '.github/workflows/release-closed.yml' or run['event'] != 'workflow_dispatch'
            or run['head_branch'] != 'main' or run['head_sha'] != commit or run['conclusion'] != 'success'
            or run['head_repository']['full_name'] != repo):
        raise ValueError('Preceding release did not succeed on this exact main commit')
    response = api(repo, path+'/artifacts?per_page=100')
    pattern = re.compile(f"closed-release-receipt-{commit}-{required}-{artifact}-([a-f0-9]{{64}})-{run['run_attempt']}")
    matches = [pattern.fullmatch(a['name']) for a in response['artifacts'] if not a['expired']]
    matches = [m for m in matches if m]
    if response['total_count'] != len(response['artifacts']) or len(matches) != 1:
        raise ValueError('No unique preceding receipt for this CI artifact')
    return matches[0][1]


def main():
    repo, commit = os.environ['GITHUB_REPOSITORY'], os.environ['GITHUB_SHA']
    if os.environ['GITHUB_REF'] != 'refs/heads/main' or git('rev-parse', 'HEAD') != commit:
        raise ValueError('Release must use the checked-out main commit')
    requested = os.environ.get('REQUESTED_CI_RUN')
    if requested and not re.fullmatch(r'[1-9][0-9]*', requested):
        raise ValueError('Invalid CI run ID')
    run, tested, artifact, source_ref = resolve(repo, commit, git('rev-parse', 'HEAD^{tree}'), git('rev-parse', 'HEAD^'),
                                    int(requested) if requested else None)
    digest = previous_digest(repo, commit, artifact, os.environ['RELEASE_OPERATION'], os.environ['PREVIOUS_RUN'])
    with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
        output.write(f'previous_digest={digest}\nrun_id={run}\ntested_commit={tested}\nimage_artifact_id={artifact}\ntested_ref={source_ref}\n')
    print(f'CI run {run} verified merged commit {commit} via {tested}')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        sys.exit(f'Release admission failed: {error}')
