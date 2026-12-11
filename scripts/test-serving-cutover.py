import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('cutover', Path(__file__).with_name('serving-cutover.py'))
cutover = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cutover)


class CutoverTest(unittest.TestCase):
    def test_both_routes_must_return_exact_closed_response(self):
        for statuses in [(404, 404), (404, 401), (403,), (302,), (503,)]:
            with patch.object(cutover, 'HTTPSConnection') as connection:
                connection.return_value.getresponse.side_effect = [type('Response', (), {'status': s}) for s in statuses]
                if statuses == (404, 404):
                    cutover.gateway_closed()
                    calls = connection.return_value.request.call_args_list
                    self.assertEqual([c.args[1] for c in calls], [cutover.BASE+'retry', cutover.BASE+'remove'])
                else:
                    with self.assertRaises(ValueError):
                        cutover.gateway_closed()

    def test_recovery_pin_uses_serving_digest_and_successful_run_provenance(self):
        image = 'alive.azurecr.io/hhc-line-harness@sha256:'+'1'*64
        with patch.dict(cutover.os.environ,{'GITHUB_SHA':'a'*40, 'GITHUB_RUN_ID':'123', 'GITHUB_RUN_ATTEMPT':'2'}):
            receipt = cutover.dispatcher_receipt('revision', image)
            self.assertEqual((receipt['recoveryImage'],receipt['sourceSha'],receipt['releaseRun'],receipt['releaseAttempt']),
                             (image,'a'*40,'123','2'))
        with patch.dict(cutover.os.environ,{'GITHUB_SHA':'main', 'GITHUB_RUN_ID':'123','GITHUB_RUN_ATTEMPT':'2'}), self.assertRaises(ValueError):
            cutover.dispatcher_receipt('revision',image)

    def test_draining_inactive_replica_blocks_receipt(self):
        image = 'candidate'
        def check(old_replicas, new_replicas):
            def az(*args):
                if args[0] == 'show':
                    return {'properties':{'runningStatus':'Running','latestRevisionName':'new','latestReadyRevisionName':'new'}}
                if args[0] == 'revision':
                    return [{'name': name, 'properties': {'active': name=='new', 'healthState':'Healthy', 'template':{'containers':[{'image':image}]}}} for name in ['old','new']]
                if args[0] == 'replica':
                    return new_replicas if args[-1] == 'new' else old_replicas
                raise AssertionError(args)
            with patch.object(cutover, 'az', az):
                return cutover.dispatchers_retired(image)
        self.assertFalse(check([{}], [{}]))
        self.assertFalse(check([], []))
        self.assertTrue(check([], [{}]))


if __name__ == '__main__':
    unittest.main()
