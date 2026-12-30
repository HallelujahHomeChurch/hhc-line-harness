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

    def test_live_gateway_is_explicit_and_both_routes_must_require_login(self):
        env = dict(FILE_WRITES_LIVE='true', APPLICATION_ONLY='true', SERVING='true', BOOKING_EXPAND_034='false')
        for field, invalid in [('APPLICATION_ONLY','false'),('SERVING','false'),('BOOKING_EXPAND_034','true'),('FILE_WRITES_LIVE','yes')]:
            with patch.dict(cutover.os.environ,env | {field:invalid}), self.assertRaises(ValueError):
                cutover.gateway_policy()
        for statuses in [(401,401),(401,404),(404,404),(200,),(403,),(302,),(503,)]:
            with patch.dict(cutover.os.environ,env), patch.object(cutover,'HTTPSConnection') as connection:
                connection.return_value.getresponse.side_effect = [type('Response', (), {'status': s}) for s in statuses]
                if statuses == (401,401):
                    self.assertEqual(cutover.gateway_policy(), 'authentication-required')
                    self.assertEqual([c.args[1] for c in connection.return_value.request.call_args_list],
                                     [cutover.BASE+'retry',cutover.BASE+'remove'])
                else:
                    with self.assertRaises(ValueError):
                        cutover.gateway_policy()
        with patch.dict(cutover.os.environ,{},clear=True), patch.object(cutover,'HTTPSConnection') as connection:
            connection.return_value.getresponse.return_value.status = 401
            with self.assertRaises(ValueError):
                cutover.gateway_policy()

    def test_recovery_pin_uses_serving_digest_and_successful_run_provenance(self):
        image = 'alive.azurecr.io/hhc-line-harness@sha256:'+'1'*64
        with patch.dict(cutover.os.environ,{'GITHUB_SHA':'a'*40, 'GITHUB_RUN_ID':'123', 'GITHUB_RUN_ATTEMPT':'2'}):
            receipt = cutover.dispatcher_receipt('revision', image, 'closed')
            self.assertEqual(receipt['fileWrites'],'closed')
            live = cutover.dispatcher_receipt('revision', image, 'authentication-required')
            self.assertEqual(live['fileWrites'],'authentication-required')
            self.assertEqual((receipt['recoveryImage'],receipt['sourceSha'],receipt['releaseRun'],receipt['releaseAttempt']),
                             (image,'a'*40,'123','2'))
        with patch.dict(cutover.os.environ,{'GITHUB_SHA':'main', 'GITHUB_RUN_ID':'123','GITHUB_RUN_ATTEMPT':'2'}), self.assertRaises(ValueError):
            cutover.dispatcher_receipt('revision',image,'closed')

    def test_restore_requires_stopped_writers_and_exact_staged_pair(self):
        import copy
        image='alive.azurecr.io/hhc-line-harness@sha256:'+'1'*64
        receipt={'recoveryImage':image,'servingImage':image,'sourceSha':'a'*40,'releaseRun':'123','releaseAttempt':'2'}
        template=lambda command: {'containers':[{'image':image,'command':command}]}
        api={'runningStatus':'Stopped','latestRevisionName':'ready','latestReadyRevisionName':'ready','template':template(None)}
        revision={'name':'ready','properties':{'active':True,'replicas':0,'template':template(None)}}
        job={'configuration':{'triggerType':'Manual'},'template':template(['node','dist/src/worker.js'])}
        def run(mutation=None, staged=True, other_revision=None):
            a,r,j=copy.deepcopy((api,revision,job))
            replicas=[]; executions=[]
            if mutation: mutation(a,r,j,replicas,executions)
            def az(*args):
                if args[0]=='show': return {'properties':a}
                if args[0]=='revision': return [r,other_revision] if other_revision else [r]
                if args[0]=='replica': return replicas
                if args[1]=='execution': return executions
                if args[-1].endswith('embedding'):
                    return {'properties':dict(j,template=template(['node','dist/src/embedding-worker.js']))}
                return {'properties':j}
            with patch.object(cutover,'az',az):
                return cutover.recovery_writers_stopped(receipt, staged)
        self.assertTrue(run()['stagedPairVerified'])
        prior = copy.deepcopy(revision)
        prior['name'] = 'prior'
        prior['properties']['active'] = False
        def split(a,r,j,rs,es): a['latestReadyRevisionName'] = 'prior'
        self.assertTrue(run(split,other_revision=prior)['stagedPairVerified'])
        for field in ('latestRevisionName','latestReadyRevisionName'):
            def missing(a,r,j,rs,es): a[field] = 'absent'
            with self.subTest(field=field), self.assertRaisesRegex(ValueError,'revision inventory'):
                run(missing)

        for mutate in [
            lambda a,r,j,rs,es:a.update(runningStatus='Running'),
            lambda a,r,j,rs,es:rs.append({}),
            lambda a,r,j,rs,es:j['configuration'].update(triggerType='Schedule'),
            lambda a,r,j,rs,es:es.append({'properties':{'status':'Running'}}),
        ]:
            with self.assertRaises(ValueError): run(mutate,False)
        for mutate in [
            lambda a,r,j,rs,es:r['properties']['template']['containers'][0].update(image='old'),
            lambda a,r,j,rs,es:j['template']['containers'][0].update(command=['wrong']),
        ]:
            self.assertTrue(run(mutate,False)['writersStopped'])
            with self.assertRaises(ValueError): run(mutate)

    def test_draining_inactive_replica_blocks_receipt(self):
        image = 'candidate'
        def check(old_replicas, new_replicas, weights=(0,100)):
            def az(*args):
                if args[0] == 'show':
                    return {'properties':{'runningStatus':'Running','latestRevisionName':'new','latestReadyRevisionName':'new'}}
                if args[0] == 'revision':
                    return [{'name': name, 'properties': {'active': name=='new', 'trafficWeight':weights[name=='new'], 'replicas':len(new_replicas if name=='new' else old_replicas), 'healthState':'Healthy', 'template':{'containers':[{'image':image}]}}} for name in ['old','new']]
                if args[0] == 'replica':
                    return new_replicas if args[-1] == 'new' else old_replicas
                raise AssertionError(args)
            with patch.object(cutover, 'az', az):
                return cutover.dispatchers_retired(image)
        self.assertFalse(check([{}], [{}]))
        self.assertFalse(check([], []))
        self.assertFalse(check([], [{}], (0,99)))
        self.assertFalse(check([], [{}], (1,100)))
        self.assertTrue(check([], [{}]))


if __name__ == '__main__':
    unittest.main()
