"""Release evidence fixtures; never contact GitHub or Azure."""
import importlib.util
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('resolver', Path(__file__).with_name('resolve-release-ci.py'))
resolver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(resolver)
REPO = 'HallelujahHomeChurch/' + 'hhc-line-harness'
COMMIT, HEAD, PARENT, TESTED, TREE = (letter * 40 for letter in 'abcde')


class ReleaseAdmission(TestCase):
    def setUp(self):
        self.prs = [{'merged_at': 'now', 'merge_commit_sha': COMMIT, 'number': 60, 'head': {'sha': HEAD},
                     'base': {'ref': 'main', 'repo': {'full_name': REPO}}}]
        self.run = {'id': 101, 'path': '.github/workflows/ci.yml', 'conclusion': 'success', 'head_sha': HEAD,
                    'head_repository': {'full_name': REPO}, 'event': 'pull_request', 'head_branch': 'feature'}
        self.jobs = [{'name': name, 'conclusion': 'success', 'run_attempt': 2} for name in resolver.REQUIRED_JOBS]
        self.artifacts = [{'name': f'{resolver.ARTIFACT_PREFIX}-{TESTED}-2', 'expired': False, 'id': 201}]
        self.snapshot = {'tree': {'sha': TREE}, 'parents': [{'sha': PARENT}, {'sha': HEAD}]}

    def api(self, repo, path):
        self.assertEqual(repo, REPO)
        if path.startswith('commits/'):
            return self.prs
        if path.startswith('actions/workflows/'):
            runs = [self.run] if f'head_sha={self.run["head_sha"]}' in path else []
            return {'total_count': len(runs), 'workflow_runs': runs}
        if path.endswith('jobs?filter=latest&per_page=100'):
            return {'total_count': len(self.jobs), 'jobs': self.jobs}
        if path.endswith('artifacts?per_page=100'):
            return {'total_count': len(self.artifacts), 'artifacts': self.artifacts}
        if path == f'git/commits/{TESTED}':
            return self.snapshot
        self.fail(f'unexpected API path: {path}')

    def resolve(self, requested_run=None):
        with patch.object(resolver, 'api', side_effect=self.api):
            return resolver.resolve(REPO, COMMIT, TREE, PARENT, requested_run)

    def test_exact_merge_and_selected_run(self):
        self.assertEqual(self.resolve(), (101, TESTED, 201, 'refs/pull/60/merge'))
        self.assertEqual(self.resolve(101), (101, TESTED, 201, 'refs/pull/60/merge'))
        with self.assertRaises(ValueError): self.resolve(102)

    def test_workflow_dispatch_main(self):
        self.snapshot = None  # Missing old PR snapshots must not block manual CI.
        self.run.update(event='workflow_dispatch', head_sha=COMMIT, head_branch='main')
        self.artifacts[0]['name'] = f'{resolver.ARTIFACT_PREFIX}-{COMMIT}-2'
        self.assertEqual(self.resolve(), (101, COMMIT, 201, 'refs/heads/main'))
        self.run['head_branch'] = 'feature'
        with self.assertRaises(ValueError): self.resolve()

    def test_wrong_tree_or_base(self):
        self.snapshot['tree']['sha'] = HEAD
        with self.assertRaises(ValueError): self.resolve()
        self.snapshot['tree']['sha'] = TREE
        self.snapshot['parents'][0]['sha'] = HEAD
        with self.assertRaises(ValueError): self.resolve()

    def test_job_must_have_succeeded(self):
        for conclusion in ['failure', 'skipped']:
            self.jobs[0]['conclusion'] = conclusion
            with self.assertRaises(ValueError): self.resolve()

    def test_attempt_bound_artifact(self):
        self.artifacts[0]['name'] = f'{resolver.ARTIFACT_PREFIX}-{TESTED}-1'
        with self.assertRaises(ValueError): self.resolve()
        self.artifacts.append({'name': f'{resolver.ARTIFACT_PREFIX}-{TESTED}-2', 'id': 202, 'expired': False})
        self.assertEqual(self.resolve(), (101, TESTED, 202, 'refs/pull/60/merge'))
        self.artifacts[-1]['expired'] = True
        with self.assertRaises(ValueError): self.resolve()

    def test_wrong_pr_or_base_association(self):
        self.run['pull_requests'] = [{'number': 61, 'base': {'ref': 'main', 'sha': PARENT}, 'head': {'sha': HEAD}}]
        with self.assertRaises(ValueError): self.resolve()
        self.run['pull_requests'][0]['number'] = 60
        self.run['pull_requests'][0]['base']['sha'] = HEAD
        with self.assertRaises(ValueError): self.resolve()
        self.run['pull_requests'][0]['base']['sha'] = PARENT
        self.assertEqual(self.resolve(), (101, TESTED, 201, 'refs/pull/60/merge'))
        self.snapshot = None
        with self.assertRaises(ValueError): self.resolve()

    def test_wrong_repository_or_unmerged_pr(self):
        self.run['head_repository']['full_name'] = 'fork/service'
        with self.assertRaises(ValueError): self.resolve()
        self.run['head_repository']['full_name'] = REPO
        self.prs[0]['merged_at'] = None
        with self.assertRaises(ValueError): self.resolve()


if __name__ == '__main__': main()
