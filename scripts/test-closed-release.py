import base64
import hashlib
import importlib.util
import json
import unittest
from unittest.mock import patch
from pathlib import Path

spec = importlib.util.spec_from_file_location('release', Path(__file__).with_name('closed-release.py'))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)

IMAGE = 'alive.azurecr.io/hhc-line-harness@sha256:' + 'a' * 64
SECRETS = {k: 'https://alive-vault.vault.azure.net/secrets/hhc-line-harness-' + k + '/' + 'b' * 32
           for k in ['api-database-url', 'migrate-database-url', 'channel-secret']}
ROOT = '/subscriptions/3765a72c-2c30-492c-8b88-7a26522903f8/resourceGroups/hhc-line-harness/providers/Microsoft.App/'

class ReleaseTest(unittest.TestCase):
    def test_pause_scope(self):
        props = {"template":{"containers":[{"image":release.APPLICATION_BASE_IMAGE}]}}
        count = {"parallelism":1,"replicaCompletionCount":1}
        change = {"resourceId":release.resource_id("embedding"),"changeType":"Modify",
                  "before":{"properties":dict(props, configuration={"triggerType":"Schedule",
                        "scheduleTriggerConfig":dict(count,cronExpression="*/15 * * * *")})},
                  "after":{"properties":dict(props, configuration={"triggerType":"Manual","manualTriggerConfig":count})}}
        preview = {"status":"Succeeded","changes":[change]}
        release.check_pause_preview(preview)
        for key,value in [("identity",{}),("properties",{}),("name","other")]:
            changed = dict(change,after=dict(change["after"], **{key:value}))
            with self.assertRaises(ValueError):
                release.check_pause_preview(dict(preview,changes=[changed]))
        for kind in ["Create","NoChange","Delete"]:
            with self.assertRaises(ValueError):
                release.check_pause_preview(dict(preview,changes=[dict(change,changeType=kind)]))

    def test_waits_for_single_active_api_and_previous_drain(self):
        ready = {"name":"new","properties":{"active":True,"replicas":1}}
        old = {"name":"old","properties":{"active":True,"replicas":1}}
        draining = {"name":"old","properties":{"active":False,"replicas":1}}
        empty = {"name":"old","properties":{"active":False,"replicas":0}}
        with patch.object(release.time,"sleep") as sleep, patch.object(release,"az") as az:
            az.side_effect = [[ready,old],[ready,draining],[ready,empty]]
            release.await_api_drain("new")
            self.assertEqual(sleep.call_count,2)
            az.side_effect = None
            for rows in ([ready,old],[ready,draining],[old],[{"name":"new","properties":{"active":True}}],[]):
                az.return_value = rows
                with self.assertRaisesRegex(ValueError,"drain"):
                    release.await_api_drain("new")


    def test_bounded_full_writer_recheck_only_for_replica_disagreement(self):
        mismatch = release.ReplicaMismatch("replica count changed")
        with patch.object(release.time, "sleep"), patch.object(release, "verify_serving_writers") as verify:
            verify.side_effect = [mismatch, False]
            self.assertFalse(release.check_writers_after_cutover(IMAGE, {}, {}, IMAGE, False))
            self.assertEqual(verify.call_count, 2)
            verify.reset_mock()
            verify.side_effect = mismatch
            with self.assertRaises(release.ReplicaMismatch):
                release.check_writers_after_cutover(IMAGE, {}, {}, IMAGE, False)
            self.assertEqual(verify.call_count, 4)
            verify.reset_mock()
            verify.side_effect = ValueError("unknown writer")
            with self.assertRaisesRegex(ValueError, "unknown writer"):
                release.check_writers_after_cutover(IMAGE, {}, {}, IMAGE, False)
            verify.assert_called_once()

    def test_identity_input_never_falls_back_to_public_variables(self):
        with patch.dict(release.os.environ,{'LINE_RUNTIME_IDENTITIES':'{}'},clear=True):
            for invalid in ['', '***', 'e30=!', base64.b64encode(b'[]').decode()]:
                release.os.environ['LINE_RUNTIME_IDENTITIES_B64'] = invalid
                with self.assertRaises(ValueError):
                    release.read_identities()
            supplied = {'LINE_LOGIN_CHANNEL_ID':'123'}
            release.os.environ['LINE_RUNTIME_IDENTITIES_B64'] = base64.b64encode(json.dumps(supplied).encode()).decode()
            self.assertEqual(release.read_identities(),supplied)

    def test_online_booking_validates_every_current_and_draining_writer_before_writes(self):
        slots = ['api-line-token','reply-key','source-gate-token','account-token','gateway-token','audit-token','openai-key','openai-proxy','worker-database-url','download-token']
        secrets = SECRETS | {k:'https://alive-vault.vault.azure.net/secrets/hhc-line-harness-'+k+'/'+'b'*32 for k in slots}
        serving = {'LINE_CHANNEL_ID':'U'+'a'*32,'LINE_BOT_ID':'U'+'a'*32,'LINE_LOGIN_CHANNEL_ID':'123456','HARNESS_RUNTIME_GENERATION':'1','EMBEDDING_CLIENT_ID':'11111111-1111-4111-8111-111111111111'}
        # Last fully deployed helper, source e0efc00, Release Harness run 46952102180.
        old = 'alive.azurecr.io/hhc-line-harness@sha256:bdf67103b46aaa28dd8957d497881fc3fb25fba8ddcf44edb292ae868fe51b92'
        def check(mutation=None, application=False, target=None, previous=None, strict=False, after=False):
            old_image = release.APPLICATION_BASE_IMAGE if application else old
            apps = {s:release.render(s,old_image,secrets,previous or serving)['resources'][0] for s in ['api','worker','embedding']}
            api = apps['api']['properties']
            api.update({'latestRevisionName':'ready','latestReadyRevisionName':'ready','runningStatus':'Running'})
            revisions = [{'name':'ready','properties':{'active':True,'trafficWeight':100,'replicas':1,'healthState':'Healthy','template':api['template']}}]
            executions = {s:[{'properties':{'status':'Running','template':apps[s]['properties']['template']}}] for s in ['worker','embedding']}
            if mutation: mutation(apps,revisions,executions)
            for index,rev in enumerate(revisions):
                rev.setdefault('name','old-'+str(index))
            for stage, rows in executions.items():
                for index, row in enumerate(rows):
                    row['name'] = 'hhc-line-harness-'+stage+'-'+str(index)
            def fake(*args):
                if 'execution' in args and 'show' in args:
                    return next(e for rows in executions.values() for e in rows if e['name'] == args[-1])
                if 'show' in args:
                    return apps[args[args.index('-n')+1].split('-')[-1]]
                if 'replica' in args:
                    p = next(r['properties'] for r in revisions if r['name'] == args[-1])
                    return [{}] * p.get('fixtureInventory',p.get('replicas') or 0)
                if 'revision' in args: return revisions
                if 'execution' in args: return executions[args[args.index('-n')+1].split('-')[-1]]
                raise AssertionError('unexpected write')
            with patch.object(release,'az',fake):
                release.verify_serving_writers(IMAGE,secrets,target or serving, release.APPLICATION_BASE_IMAGE if application else release.BOOKING_BASE_IMAGE, incumbent_only=strict, candidate_api=after)
        check(application=True, strict=True)
        with self.assertRaises(ValueError): check(application=True, after=True)
        def cutover(a,r,e):
            a['api']['properties']['template']['containers'][0]['image'] = IMAGE
        check(cutover, application=True, after=True)
        def partial(a,r,e):
            cutover(a,r,e)
            r[0]['properties']['trafficWeight'] = 95
        with self.assertRaises(ValueError): check(partial, application=True, after=True)
        for mutate in [
            lambda a,r,e: a['api']['properties']['template']['containers'][0].update(image=IMAGE),
            lambda a,r,e: a['worker']['properties']['template']['containers'][0].update(image=IMAGE),
            lambda a,r,e: r[0]['properties'].update(trafficWeight=90),
            lambda a,r,e: r.append({'properties':dict(r[0]['properties'],active=False,trafficWeight=0)}),
        ]:
            with self.assertRaises(ValueError): check(mutate, application=True, strict=True)
        check()
        check(application=True)
        for slot in ['booking-vehicle-access-token','booking-vehicle-channel-secret']:
            secrets[slot] = 'https://alive-vault.vault.azure.net/secrets/hhc-line-harness-'+slot+'/'+'b'*32
        secrets['operations-booking-token'] = 'https://alive-vault.vault.azure.net/secrets/operations-harness-private-token/'+'b'*32
        closed = {'channelId':'222','botId':'U'+'c'*32,'loginChannelId':'333','liffId':'333-test','groups':{},'standby':True}
        target = dict(serving, BOOKING_VEHICLE_CONFIG=json.dumps(closed))
        def candidate(apps,revisions,executions):
            app = release.render('api', IMAGE, secrets, target)['resources'][0]
            apps['api']['properties'].update(app['properties'])
            revisions[0]['properties']['template'] = app['properties']['template']
        with self.assertRaises(ValueError): check(application=True, target=target)
        check(application=True, target=target, previous=target)
        check(candidate, application=True, target=target)
        with self.assertRaises(ValueError): check(target=target)
        with self.assertRaises(ValueError): check(application=True,target=dict(target,LINE_LIFF_ID='123456-xxxx'))
        with self.assertRaises(ValueError): check(application=True,target=dict(target,BOOKING_VENUE_CONFIG='{}'))
        for invalid in [dict(closed,groups={'C'+'1'*32:['van']}),dict(closed,standby=False),dict(closed,standby=1),dict(closed,liffId='444-test')]:
            with self.assertRaises(ValueError):
                check(application=True,target=dict(target,BOOKING_VEHICLE_CONFIG=json.dumps(invalid)))
        def missing_standby(apps,revisions,executions):
            apps['api']['properties']['template']['containers'][0]['image'] = IMAGE
        with self.assertRaises(ValueError): check(missing_standby, application=True, target=target)
        group = 'C'+'1'*32
        active = {k:v for k,v in closed.items() if k!='standby'}
        active['groups'] = {group:['van']}
        raw = json.dumps(active,separators=(',',':'))
        admitted = dict(serving,BOOKING_VEHICLE_CONFIG=raw)
        standby = dict(serving,BOOKING_VEHICLE_CONFIG=json.dumps(closed,separators=(',',':')))
        previous = admitted
        def pilot(apps,revisions,executions):
            new = release.render('api', IMAGE, secrets, admitted)['resources'][0]
            revisions.append(dict(name='draining',properties=dict(active=False,replicas=1,template=revisions[0]['properties']['template'])))
            apps['api']['properties'].update(new['properties'])
            revisions[0]['properties']['template'] = new['properties']['template']
        for digest in ['', 'a'*64]:
            with patch.dict(release.os.environ,VEHICLE_PILOT_SHA256=digest):
                with self.assertRaises(ValueError): check(application=True,target=admitted,previous=previous)
        with patch.dict(release.os.environ,VEHICLE_PILOT_SHA256=hashlib.sha256(raw.encode()).hexdigest()):
            check(application=True,target=admitted,previous=previous)
            check(pilot,application=True,target=admitted,previous=previous)
            for before in (serving,standby,dict(previous,BOOKING_VEHICLE_CONFIG=raw.replace('333','444')),dict(previous,BOOKING_VEHICLE_CONFIG=raw.replace('van','other'))):
                with self.assertRaises(ValueError): check(application=True,target=admitted,previous=before)
            for after in (serving,standby,dict(admitted,BOOKING_VEHICLE_CONFIG=raw.replace('van','other'))):
                with self.assertRaises(ValueError): check(application=True,target=after,previous=previous)
            with self.assertRaises(ValueError): check(target=admitted,previous=previous)
        private = json.dumps(dict(active,privateOnly=True),separators=(',',':'))
        with patch.dict(release.os.environ,VEHICLE_PILOT_SHA256=hashlib.sha256(private.encode()).hexdigest()):
            private_scope = dict(admitted,BOOKING_VEHICLE_CONFIG=private)
            check(application=True,target=private_scope,previous=private_scope)
            digest = hashlib.sha256((':'.join(['helper-vehicle-v1',serving['LINE_CHANNEL_ID'],group,'van'])).encode()).hexdigest()
            with patch.dict(release.os.environ,HELPER_VEHICLE_SHA256='a'*64):
                with self.assertRaises(ValueError): release.require_vehicle_scope(private_scope,True)
            with patch.dict(release.os.environ,HELPER_VEHICLE_SHA256=digest):
                check(application=True,target=private_scope,previous=private_scope)
                def environment(image):
                    template=release.render('api',image,secrets,private_scope)['resources'][0]['properties']['template']
                    return {e['name']:e.get('value') for e in template['containers'][0]['env']}
                self.assertIn('BOOKING_VEHICLE_CONFIG',environment(release.PRE_TRANSFER_IMAGE))
                target=environment(IMAGE)
                self.assertFalse(any(k.startswith('BOOKING_VEHICLE_') for k in target))
                self.assertEqual(json.loads(target['HELPER_VEHICLE_CONFIG']),dict(group=group,resource='van',previousChannel=active['channelId']))
                self.assertIn('OPERATIONS_BOOKING_TOKEN',target)
                with patch.dict(release.os.environ,HELPER_VEHICLE_LIFF_ID='123456-vehicle'):
                    self.assertNotIn('HELPER_VEHICLE_LIFF_ID',environment(release.PRE_VEHICLE_LIFF_IMAGE))
                    self.assertEqual(environment(IMAGE),dict(target,HELPER_VEHICLE_LIFF_ID='123456-vehicle'))
                    direct_slots = {k:v for k,v in secrets.items() if k in ("openai-key","openai-proxy")}
                    shared = {k:v for k,v in secrets.items() if k not in direct_slots}
                    shared.update({"ai-"+k+"-token":"https://alive-vault.vault.azure.net/secrets/hhc-ai-api-"+k+"-token/"+"a"*32 for k in ["line","embedding"]})
                    approved = dict(RETAINED_AI_CATALOG=json.dumps(dict(image=release.DIRECT_AI_IMAGE,slots=direct_slots)),
                                    APPLICATION_ONLY="true",FILE_WRITES_LIVE="true",BOOKING_EXPAND_034="false")
                    with patch.dict(release.os.environ,approved), patch.dict(secrets,shared,clear=True):
                        release.require_application_release(secrets,private_scope,IMAGE)
                        check(application=True,target=private_scope,previous=private_scope)
                        for key in (*approved,"VEHICLE_PILOT_SHA256","HELPER_VEHICLE_SHA256","HELPER_VEHICLE_LIFF_ID"):
                            with patch.dict(release.os.environ,{key:""}), self.assertRaises(ValueError):
                                release.require_application_release(secrets,private_scope,IMAGE)
                        for digest in (release.APPLICATION_BASE_IMAGE,release.DIRECT_AI_IMAGE):
                            with self.assertRaises(ValueError):
                                release.require_application_release(secrets,private_scope,digest)
                        def drift(apps, revisions, executions):
                            apps['api']['properties']['configuration']['secrets'][-1]['keyVaultUrl'] += '0'
                        with self.assertRaises(ValueError):
                            check(drift,application=True,target=private_scope,previous=private_scope)
                    check(application=True,target=private_scope,previous=private_scope)
                    with self.assertRaises(ValueError):
                        release.require_vehicle_scope(dict(private_scope,LINE_LIFF_ID='123456-vehicle'),True)
                with patch.dict(release.os.environ,HELPER_VEHICLE_LIFF_ID='333-invalid'):
                    with self.assertRaises(ValueError):
                        release.require_vehicle_scope(private_scope,True)
                with patch.object(release,'APPLICATION_BASE_IMAGE',IMAGE):
                    self.assertEqual(environment(IMAGE),target)
            with self.assertRaises(ValueError): check(application=True,target=private_scope,previous=admitted)
            with self.assertRaises(ValueError): check(application=True,target=private_scope,previous=standby)
            with self.assertRaises(ValueError): check(application=True,target=admitted,previous=previous)
        for invalid in [dict(active,privateOnly=False),dict(active,privateOnly=1),dict(active,groups={group:['van','truck']}),dict(active,groups={group:['van'],'C'+'2'*32:['van']}),dict(active,liffId=None),dict(active,standby=False),closed]:
            bad = json.dumps(invalid,separators=(',',':'))
            with patch.dict(release.os.environ,VEHICLE_PILOT_SHA256=hashlib.sha256(bad.encode()).hexdigest()):
                with self.assertRaises(ValueError): check(application=True,target=dict(serving,BOOKING_VEHICLE_CONFIG=bad),previous=previous)
        for count in (0, 1, 2):
            def ready_count(apps,revisions,executions):
                revisions[0]['properties']['replicas'] = count
            if count:
                check(ready_count,application=True)
            else:
                with self.assertRaisesRegex(ValueError,'healthy serving revision'):
                    check(ready_count,application=True)
        def old_booking_writer(apps, revisions, executions):
            apps["worker"]["properties"]["template"]["containers"][0]["image"] = old
        with self.assertRaisesRegex(ValueError, "unverified writer image"):
            check(old_booking_writer, application=True)
        with self.assertRaisesRegex(ValueError, "mutually exclusive"):
            release.deploy("api", IMAGE, secrets, serving, True, True)
        def mixed_rollout(apps, revisions, executions):
            apps['api']['properties']['template']['containers'][0]['image'] = IMAGE
            apps['worker']['properties']['template']['containers'][0]['image'] = IMAGE
            import copy
            old_worker = copy.deepcopy(apps['worker']['properties']['template'])
            old_worker['containers'][0]['image'] = old
            executions['worker'] = [{'properties':{'status':'Running','template':old_worker}}]
            old_api = copy.deepcopy(apps['api']['properties']['template'])
            old_api['containers'][0]['image'] = old
            revisions.append({'properties':{'active':False,'replicas':1,'template':old_api}})
        check(mixed_rollout)
        retired = 'alive.azurecr.io/hhc-line-harness@sha256:8a0e17ccf6b65c047a8f0167666e03b055a2e2b4713d8b5c06a28899c31cb614'
        def retired_worker(apps, revisions, executions):
            apps['worker']['properties']['template']['containers'][0]['image'] = retired
        with self.assertRaisesRegex(ValueError, 'unverified writer image'):
            check(retired_worker)
        unreviewed = {'containers':[{'image':'unknown'}]}
        unsafe = [
            lambda a,r,e:r.append({'properties':{'active':False,'replicas':1,'template':unreviewed}}),
            lambda a,r,e:e['embedding'].append({'properties':{'status':'Running','template':unreviewed}}),
            lambda a,r,e:a['api']['properties'].update({'latestReadyRevisionName':'other'}),
            lambda a,r,e:a['worker']['properties']['template']['containers'][0]['env'].pop(),
        ]
        for change in unsafe:
            with self.assertRaises(ValueError): check(change)
        for source in ('ready','draining','worker'):
            for key, override in [('command',['unreviewed']),('args',['unreviewed']),('initContainers',[{'name':'extra'}])]:
                def override_entry(apps,revisions,executions):
                    import copy
                    if source == 'worker':
                        template = copy.deepcopy(executions['worker'][0]['properties']['template'])
                        executions['worker'][0]['properties']['template'] = template
                    else:
                        template = copy.deepcopy(revisions[0]['properties']['template'])
                        if source == 'draining':
                            revisions.append({'properties':{'active':False,'replicas':1,'template':template}})
                        else:
                            revisions[0]['properties']['template']=template
                    obj = template if key == 'initContainers' else template['containers'][0]
                    obj[key] = override
                with self.subTest(source=source,key=key), self.assertRaisesRegex(ValueError,'entrypoint'):
                    check(override_entry, application=True)
        for writer in ('draining','worker','embedding'):
            for mutation in ('secretRef','value','extra','missing','duplicate','both'):
                def drift(apps,revisions,executions):
                    import copy
                    stage = 'api' if writer == 'draining' else writer
                    t = copy.deepcopy(apps[stage]['properties']['template'])
                    env = t['containers'][0]['env']
                    ref = next(e for e in env if 'secretRef' in e)
                    value = next(e for e in env if 'value' in e)
                    if mutation == 'secretRef': ref['secretRef'] = 'unreviewed-slot'
                    if mutation == 'value': value['value'] = 'unexpected'
                    if mutation == 'extra': env.append({'name':'EXTRA','value':'x'})
                    if mutation == 'missing': env.pop()
                    if mutation == 'duplicate': env.append(ref)
                    if mutation == 'both': ref['value'] = 'unreviewed'
                    if writer == 'draining':
                        revisions.append({'properties':{'active':False,'replicas':1,'template':t}})
                    else:
                        executions[writer][0]['properties']['template']=t
                with self.subTest(writer=writer,mutation=mutation),self.assertRaisesRegex(ValueError,'environment'):
                    check(drift,application=True)
        for empty in (None, []):
            def normalized(apps,revisions,executions):
                t=revisions[0]['properties']['template']
                t['initContainers']=empty
                t['containers'][0].update(command=empty,args=empty)
            check(normalized,application=True)
        for evidence in ({}, {'replicas':None}, {'replicas':False}, {'replicas':0,'fixtureInventory':1}, {'replicas':1,'fixtureInventory':0}):
            def uncertain(apps,revisions,executions):
                revisions.append({'name':'retiring','properties':{'active':False,**evidence,'template':unreviewed}})
            with self.subTest(evidence=evidence), self.assertRaisesRegex(ValueError,'replica count'):
                check(uncertain,application=True)
        for settings in [None, dict(serving,BOOKING_VEHICLE_CONFIG='{}')]:
            with self.assertRaisesRegex(ValueError,'admission'):
                release.verify_serving_writers(IMAGE,secrets,settings,release.BOOKING_BASE_IMAGE)

    def test_execution_platform_additions_are_bounded_to_actual_provider_bindings(self):
        import copy
        template = {'containers':[{'env':[{'name':'DATABASE_URL','secretRef':'worker-database-url'}]}]}
        current = copy.deepcopy(template)
        endpoint = 'http://k8se-otel.k8se-apps.svc.cluster.local:4317'
        extra = {'CONTAINERAPP_OTEL_TRACING_GRPC_ENDPOINT':endpoint+'/v1/traces',
            'CONTAINERAPP_OTEL_LOGGING_GRPC_ENDPOINT':endpoint+'/v1/logs','CONTAINERAPP_OTEL_METRIC_GRPC_ENDPOINT':endpoint+'/v1/metrics',
            'OTEL_EXPORTER_OTLP_ENDPOINT':endpoint,'OTEL_EXPORTER_OTLP_PROTOCOL':'grpc','OTEL_SERVICE_NAME':'hhc-line-harness-worker',
            'OTEL_RESOURCE_ATTRIBUTES':'service.instance.id=$(CONTAINER_APP_JOB_EXECUTION_NAME),service.namespace=alive-env,service.version=hhc-line-harness-worker'}
        current['containers'][0]['env'] += [{'name':k,'value':v} for k,v in extra.items()]
        release.verify_writer_env(current,template,'worker')
        with self.assertRaisesRegex(ValueError,'environment'): release.verify_writer_env(current,template,'embedding')
        current['containers'][0]['env'][1]['value']='unexpected'
        with self.assertRaisesRegex(ValueError,'environment'): release.verify_writer_env(current,template,'worker')

    def test_application_rollout_runs_only_read_only_schema_check(self):
        serving = {'LINE_CHANNEL_ID':'U'+'a'*32,'LINE_BOT_ID':'U'+'a'*32,'LINE_LOGIN_CHANNEL_ID':'123456','HARNESS_RUNTIME_GENERATION':'1'}
        calls = []
        def fake_az(*args):
            calls.append(args)
            if args == ('account','show'): return {'id':release.SUBSCRIPTION}
            if 'list' in args: return []
            if 'show' in args:
                incumbent = release.render('migrate', release.APPLICATION_BASE_IMAGE, SECRETS)['resources'][0]
                incumbent['properties']['template']['containers'][0]['command'].append('verify-applied')
                return incumbent
            raise AssertionError(args)
        with patch.object(release,'az',fake_az), patch.object(release,'verify_schema_job') as schema_job, patch.object(release,'verify_serving_writers') as writers:
            with self.assertRaisesRegex(ValueError,'runtime configuration'):
                release.deploy('migrate', IMAGE, SECRETS, serving, application_only=True)
            schema_job.assert_called_once_with(IMAGE, SECRETS, serving)
            writers.assert_called_once_with(IMAGE, SECRETS, serving, release.APPLICATION_BASE_IMAGE, False, incumbent_only=True)
        self.assertFalse(any('create' in args or 'start' in args for args in calls))

    def test_failed_candidate_requires_old_revision_serving_all_traffic(self):
        import copy
        slots = ['api-line-token','reply-key','source-gate-token','account-token','gateway-token','audit-token','openai-key','openai-proxy']
        secrets = SECRETS | {k:'https://alive-vault.vault.azure.net/secrets/hhc-line-harness-'+k+'/'+'b'*32 for k in slots}
        serving = {'LINE_CHANNEL_ID':'U'+'a'*32,'LINE_BOT_ID':'U'+'a'*32,'LINE_LOGIN_CHANNEL_ID':'123456','HARNESS_RUNTIME_GENERATION':'1'}
        def resource(image):
            return release.render('api', image, secrets, serving)['resources'][0]
        actual = resource(IMAGE)
        actual['properties'].update(latestReadyRevisionName='ready',latestRevisionName='failed')
        def revision(name,image,traffic):
            return {'name':name,'properties':{'trafficWeight':traffic,'active':bool(traffic),'healthState':'Healthy' if traffic else 'Unhealthy','replicas':int(bool(traffic)),
                'provisioningState':'Provisioned' if traffic else 'Failed','template':resource(image)['properties']['template']}}
        revisions = [revision('ready',release.APPLICATION_BASE_IMAGE,100),revision('failed',IMAGE,0)]
        release.verify_failed_candidate(actual, revisions, IMAGE, secrets, serving)
        for mutate in [
            lambda r: r[0]['properties'].update(trafficWeight=90),
            lambda r: r[0]['properties'].update(healthState='Unhealthy'),
            lambda r: r[1]['properties'].update(provisioningState='Provisioning'),
            lambda r: r[1]['properties'].update(trafficWeight=1),
            lambda r: r[1]['properties'].update(active=True),
            lambda r: r[1]['properties'].update(replicas=1),
            lambda r: r[1]['properties']['template']['containers'][0].update(image=release.APPLICATION_BASE_IMAGE),
            lambda r: r[0]['properties']['template']['containers'][0]['env'].pop(),
            lambda r: r[0]['properties']['template']['containers'][0].update(command=['extra']),
            lambda r: r[1]['properties']['template']['containers'][0].update(args=['extra']),
            lambda r: r[0]['properties']['template'].update(initContainers=[{'name':'extra'}]),
            lambda r: r.append(dict(name='unexpected',properties=dict(trafficWeight=0,active=True,replicas=1))),
            lambda r: r.pop(0)
        ]:
            wrong=copy.deepcopy(revisions)
            mutate(wrong)
            with self.assertRaises(ValueError):
                release.verify_failed_candidate(actual, wrong, IMAGE, secrets, serving)

    def test_same_run_recovery_provisions_retained_digest_with_new_suffix(self):
        slots = ['api-line-token','reply-key','source-gate-token','account-token','gateway-token','audit-token','openai-key','openai-proxy']
        secrets = SECRETS | {k:'https://alive-vault.vault.azure.net/secrets/hhc-line-harness-'+k+'/'+'b'*32 for k in slots}
        serving = {'LINE_CHANNEL_ID':'U'+'a'*32,'LINE_BOT_ID':'U'+'a'*32,'LINE_LOGIN_CHANNEL_ID':'123456','HARNESS_RUNTIME_GENERATION':'1'}
        def fake(*args):
            if args == ('account','show'): return {'id':release.SUBSCRIPTION}
            if 'list' in args: return []
            if 'what-if' in args:
                template = json.loads(Path(args[args.index('--template-file')+1]).read_text())['resources'][0]['properties']['template']
                self.assertEqual(template['revisionSuffix'], 'retry-123456-2')
                self.assertEqual(template['containers'][0]['image'], IMAGE)
                raise ValueError('scoped preview observed')
            raise AssertionError(args)
        with patch.dict(release.os.environ,{'GITHUB_RUN_ID':'123456','GITHUB_RUN_ATTEMPT':'2'}), patch.object(release,'az',fake), patch.object(release,'verify_serving_writers',return_value=True) as writers:
            with self.assertRaisesRegex(ValueError,'scoped preview observed'):
                release.deploy('api', IMAGE, secrets, serving, application_only=True)
            writers.assert_called_once_with(IMAGE, secrets, serving, release.APPLICATION_BASE_IMAGE, True, incumbent_only=True)

    def test_schema_verifier_must_reuse_existing_reviewed_job_and_database(self):
        self.assertEqual(release.APPLICATION_BASE_IMAGE, 'alive.azurecr.io/hhc-line-harness@sha256:7b177c251ea0415154c1adac82b8e6d2cfed1d9a1cd6eb275fc126f8f4b36353')
        expected = release.render('migrate', release.APPLICATION_BASE_IMAGE, SECRETS)['resources'][0]
        expected['id'] = release.resource_id('migrate')
        expected['properties']['template']['containers'][0]['command'].append('verify-applied')
        with patch.object(release, 'az', return_value=expected):
            release.verify_schema_job(IMAGE, SECRETS, None)
        for alter in [
            lambda r: r['properties']['configuration']['secrets'][0].update(keyVaultUrl=SECRETS['migrate-database-url'][:-1]+'c'),
            lambda r: r['properties']['template']['containers'][0]['env'][-1].update(secretRef='other'),
            lambda r: r['properties'].update(environmentId='other'),
            lambda r: r['identity'].update(type='SystemAssigned'),
            lambda r: r['properties']['template']['containers'][0].update(command=['other']),
            lambda r: r['properties']['template']['containers'][0].update(image='alive.azurecr.io/hhc-line-harness@sha256:9a2075378e5c742b3585610658742d666b42fa65917246c05a90381d84b87a80'),
        ]:
            actual = json.loads(json.dumps(expected))
            alter(actual)
            with patch.object(release, 'az', return_value=actual), self.assertRaises(ValueError):
                release.verify_schema_job(IMAGE, SECRETS, None)
        with patch.object(release, 'az', side_effect=ValueError('missing')), self.assertRaisesRegex(ValueError,'missing'):
            release.verify_schema_job(IMAGE, SECRETS, None)

    def test_035_preview_and_execution(self):
        import copy
        serving = {'LINE_CHANNEL_ID':'U'+'a'*32,'LINE_BOT_ID':'U'+'a'*32,'LINE_LOGIN_CHANNEL_ID':'123456','HARNESS_RUNTIME_GENERATION':'1'}
        def job(image):
            resource = release.render('migrate', image, SECRETS, serving)['resources'][0]
            resource['id'] = release.resource_id('migrate')
            resource['properties']['template']['containers'][0]['command'].append('verify-applied')
            return resource
        old, new = job(release.APPLICATION_BASE_IMAGE), job(IMAGE)
        calls = []
        def fake(*args):
            calls.append(args)
            if args == ('account','show'): return {'id':release.SUBSCRIPTION}
            if 'list' in args: return []
            if 'what-if' in args:
                return {'status':'Succeeded','changes':[{'resourceId':old['id'],'changeType':'Modify','before':old,'after':new}]}
            if 'create' in args: return {}
            if 'start' in args:
                if '--yaml' in args:
                    override = json.loads(Path(args[-1]).read_text())
                    wanted = copy.deepcopy(new['properties']['template'])
                    wanted['containers'][0]['command'][-1] = 'maintenance-expand-035'
                    self.assertEqual(override, wanted)
                    return {'name':'expand'}
                return {'name':'verify'}
            if 'execution' in args:
                current = copy.deepcopy(new)
                current['name'] = args[-1]
                current['properties']['status'] = 'Succeeded'
                start = [x for x in calls if 'start' in x][-1]
                if '--yaml' in start and not ignore_override:
                    current['properties']['template']['containers'][0]['command'][-1] = 'maintenance-expand-035'
                if fail_verify and args[-1] == 'verify':
                    current['properties']['status'] = 'Failed'
                return current
            if 'show' in args: return new if installed or any('create' in x for x in calls) else old
            raise AssertionError(args)
        import tempfile
        with tempfile.TemporaryDirectory() as directory, patch.object(release,'az',fake), patch.object(release,'verify_serving_writers'), patch.dict(release.os.environ,{'GITHUB_WORKSPACE':directory}):
            def run(mode):
                calls.clear()
                release.deploy('migrate',IMAGE,SECRETS,serving,application_only=True,operation=mode)
                return [x for x in calls if 'start' in x]
            installed = fail_verify = ignore_override = False
            self.assertEqual(run('promote-preview'), [])
            self.assertFalse(any('create' in x for x in calls))
            expand, verify = run('expand-035')
            self.assertIn('--yaml',expand)
            self.assertNotIn('--yaml',verify)
            installed = True
            self.assertEqual(run('application'),[verify])
            self.assertFalse(any('create' in x for x in calls))
            installed = False
            fail_verify = True
            with self.assertRaises(ValueError): run('expand-035')
            for run_id, status in [('expand','Succeeded'), ('verify','Failed')]:
                receipt = json.loads((Path(directory)/(run_id+'-receipt.json')).read_text())
                self.assertEqual((receipt['execution'],receipt['status']), (run_id,status))
            fail_verify = False
            ignore_override = True
            with self.assertRaises(ValueError): run('expand-035')
            with patch.object(release,'az',side_effect=OSError('lost response')), self.assertRaises(OSError):
                release.run_migration(new, expand=True)
            unknown = json.loads((Path(directory)/'expand-receipt.json').read_text())
            self.assertEqual((unknown['execution'],unknown['status']), (None,'Unconfirmed'))
            with self.assertRaises(ValueError):
                release.deploy('api',IMAGE,SECRETS,serving,application_only=True,operation='expand-035')

    def test_schema_preview_is_image_and_command_only(self):
        def resource(image, mode):
            r=release.render('migrate', image, SECRETS)['resources'][0]
            r['properties']['template']['containers'][0]['command'].append(mode)
            return r
        old = resource(release.APPLICATION_BASE_IMAGE, 'verify-applied')
        new = resource(IMAGE, 'verify-applied')
        def check(kind, before, after):
            release.check_image_preview({'changes':[{'resourceId':release.resource_id('migrate'),'changeType':kind,'before':before,'after':after}]}, IMAGE, 'migrate')
        check('Modify', old, new)
        with self.assertRaisesRegex(ValueError, 'unexpected image baseline'):
            check('Modify', resource('alive.azurecr.io/hhc-line-harness@sha256:768a20c4e849fb6025202592973048283a2e9781e70f637b834a125932decd03', 'verify-applied'), new)
        with self.assertRaises(ValueError):
            check('Modify', resource(release.APPLICATION_BASE_IMAGE, 'booking-expand-034'), new)
        with self.assertRaises(ValueError):
            check('Modify', resource('alive.azurecr.io/hhc-line-harness@sha256:' + 'e'*64, 'verify-applied'), new)
        check('NoChange', new, new)
        for kind, before, after in [('Create',None,new), ('Modify',old,None), ('Modify',new,old)]:
            with self.assertRaises(ValueError):
                check(kind,before,after)
        new['properties']['configuration']['secrets'][0]['keyVaultUrl'] = SECRETS['api-database-url']
        with self.assertRaisesRegex(ValueError,'exceeds'):
            check('Modify',old,new)

    def test_booking_allowlist_is_dark_and_requires_a_dedicated_api_credential(self):
        keys = ['api-database-url','channel-secret','api-line-token','reply-key','source-gate-token','account-token','gateway-token','audit-token','openai-key','openai-proxy','worker-database-url','download-token']
        secrets = {k: 'https://alive-vault.vault.azure.net/secrets/hhc-line-harness-' + k + '/' + 'b'*32 for k in keys}
        settings = {'LINE_CHANNEL_ID':'U'+'a'*32,'LINE_BOT_ID':'U'+'a'*32,'LINE_LOGIN_CHANNEL_ID':'123456','HARNESS_RUNTIME_GENERATION':'1'}
        env = lambda stage: {v['name']:v for v in release.render(stage,IMAGE,secrets,settings)['resources'][0]['properties']['template']['containers'][0]['env']}
        self.assertNotIn('OPERATIONS_BOOKING_TOKEN',env('api'))
        settings['BOOKING_VEHICLE_CONFIG'] = json.dumps({'botId':'U'+'b'*32,'channelId':'222','loginChannelId':'333','groups':{'C'+'1'*32:['van']}})
        for slot in ['booking-vehicle-access-token','booking-vehicle-channel-secret']:
            secrets[slot]='https://alive-vault.vault.azure.net/secrets/hhc-line-harness-'+slot+'/'+'b'*32
        with self.assertRaises(ValueError): env('api')
        secrets['operations-booking-token'] = 'https://alive-vault.vault.azure.net/secrets/operations-harness-private-token/'+'b'*32
        self.assertEqual(env('api')['OPERATIONS_BOOKING_TOKEN']['secretRef'],'operations-booking-token')
        self.assertNotIn('BOOKING_VEHICLE_CONFIG',env('worker'))
        self.assertNotIn('OPERATIONS_BOOKING_TOKEN',env('worker'))
        settings['BOOKING_VEHICLE_CONFIG'] = '{"*":["van"]}'
        with self.assertRaises(ValueError): env('api')

    def test_group_turn_allowlist_is_api_only_and_can_be_disabled(self):
        secrets = {k: 'https://alive-vault.vault.azure.net/secrets/hhc-line-harness-' + k + '/' + 'b'*32 for k in ['api-database-url','channel-secret','api-line-token','reply-key','source-gate-token','account-token','gateway-token','audit-token','openai-key','openai-proxy','worker-database-url','download-token']}
        settings = {'LINE_CHANNEL_ID':'U'+'a'*32,'LINE_BOT_ID':'U'+'a'*32,'LINE_LOGIN_CHANNEL_ID':'1234567891','HARNESS_RUNTIME_GENERATION':'3','GROUP_TURNS_GROUP_IDS':'11111111-1111-4111-8111-111111111111'}
        env = lambda r: {e['name']: e.get('value') for e in r['resources'][0]['properties']['template']['containers'][0]['env']}
        self.assertEqual(env(release.render('api', IMAGE, secrets, settings))['GROUP_TURNS_GROUP_IDS'], settings['GROUP_TURNS_GROUP_IDS'])
        self.assertNotIn('GROUP_TURNS_GROUP_IDS', env(release.render('worker', IMAGE, secrets, settings)))
        self.assertEqual(env(release.render('api', IMAGE, secrets, dict(settings,GROUP_TURNS_GROUP_IDS='')))['GROUP_TURNS_GROUP_IDS'],'')
        for value in ['*','bad',settings['GROUP_TURNS_GROUP_IDS']+','+settings['GROUP_TURNS_GROUP_IDS']]:
            with self.assertRaises(ValueError): release.render('api',IMAGE,secrets,dict(settings,GROUP_TURNS_GROUP_IDS=value))

    def test_liff_settings_are_bound_to_existing_login_channel_and_api_only(self):
        secrets = {k: 'https://alive-vault.vault.azure.net/secrets/hhc-line-harness-' + k + '/' + 'b'*32 for k in ['api-database-url','channel-secret','api-line-token','reply-key','source-gate-token','account-token','gateway-token','audit-token','openai-key','openai-proxy','worker-database-url','download-token']}
        settings = {'LINE_CHANNEL_ID':'U'+'a'*32,'LINE_BOT_ID':'U'+'a'*32,'LINE_LOGIN_CHANNEL_ID':'1234567891','HARNESS_RUNTIME_GENERATION':'3','LINE_LIFF_ID':'1234567891-AbCd1234'}
        api = release.render('api', IMAGE, secrets, settings)['resources'][0]
        worker = release.render('worker', IMAGE, secrets, settings)['resources'][0]
        env = lambda r: {e['name']: e for e in r['properties']['template']['containers'][0]['env']}
        self.assertEqual(env(api)['LINE_LIFF_ID']['value'], settings['LINE_LIFF_ID'])
        self.assertNotIn('LINE_LIFF_ID', env(worker))
        for value in ['9876543210-AbCd1234', '1234567891-bad!', '', '1234567891-abc']:
            with self.assertRaises(ValueError): release.render('api', IMAGE, secrets, dict(settings, LINE_LIFF_ID=value))

    def test_private_transition_retry_and_rollback(self):
        base = release.APPLICATION_BASE_IMAGE
        pairs = [{"openai-key":"a","openai-proxy":"b"},{"ai-line-token":"c","ai-embedding-token":"d"}]
        for old,new in [pairs,pairs[::-1]]:
            with patch.dict(release.os.environ,AI_BASE_BINDINGS=json.dumps({"image":base,"slots":old})):
                self.assertEqual(release.writer_bindings(base,IMAGE,new,base),old)
                self.assertEqual(release.writer_bindings(IMAGE,IMAGE,new,base),new)
                with self.assertRaises(ValueError):
                    release.writer_bindings(release.BOOKING_BASE_IMAGE,IMAGE,new,base)
                with self.assertRaises(ValueError):
                    release.writer_bindings(base,IMAGE,new|old,base)

    def test_preserve_shared_runtime_and_rollback_catalog(self):
        settings = dict(LINE_CHANNEL_ID="U"+"a"*32,LINE_BOT_ID="U"+"a"*32,LINE_LOGIN_CHANNEL_ID="123",HARNESS_RUNTIME_GENERATION="2")
        common = SECRETS | {k:"https://alive-vault.vault.azure.net/secrets/hhc-line-harness-"+k+"/"+"b"*32 for k in ["api-line-token","reply-key","source-gate-token","account-token","gateway-token","audit-token"]}
        direct = {k:"https://alive-vault.vault.azure.net/secrets/hhc-line-harness-"+k+"/"+"b"*32 for k in ["openai-key","openai-proxy"]}
        private = {"ai-"+k+"-token":"https://alive-vault.vault.azure.net/secrets/hhc-ai-api-"+k+"-token/"+"a"*32 for k in ["line","embedding"]}
        base = release.APPLICATION_BASE_IMAGE
        settings["EMBEDDING_CLIENT_ID"] = "11111111-1111-4111-8111-111111111111"
        previous = {"image":"alive.azurecr.io/hhc-line-harness@sha256:aacea30941d4195589c21dc07fafebe7181a87223edc3d43a84bd7105e37f332","slots":direct}
        with patch.dict(release.os.environ, RETAINED_AI_CATALOG=json.dumps(previous)):
            worker = {k: "https://alive-vault.vault.azure.net/secrets/hhc-line-harness-"+k+"/"+"b"*32
                      for k in ["worker-database-url", "download-token"]}
            self.assert_rollback_receipts(common|private|worker, settings)
            for digest in (base, IMAGE):
                app = release.render("api",digest,common|private,settings)["resources"][0]
                cfg = app["properties"]["configuration"]
                self.assertEqual({s["name"]:s["keyVaultUrl"] for s in cfg["secrets"] if s["name"] in direct|private}, direct|private)
                env = app["properties"]["template"]["containers"][0]["env"]
                self.assertEqual({e.get("secretRef") for e in env} & set(direct|private), set(private))
                job = release.render("embedding",digest,common|private,settings)["resources"][0]
                self.assertEqual(job["properties"]["configuration"]["triggerType"],"Schedule")
            with self.assertRaises(ValueError):
                release.render("api",base,common|direct,settings)
            for bad in (previous|{"image":base}, previous|{"cleanup":True}, previous|{"retained":private},
                        previous|{"slots":private}, previous|{"slots":direct|{"openai-key":"invalid"}}, {}):
                with patch.dict(release.os.environ, RETAINED_AI_CATALOG=json.dumps(bad)), self.assertRaises(ValueError):
                    release.render("api",base,common|private,settings)
            with patch.dict(release.os.environ,AI_BASE_BINDINGS=json.dumps(previous)), self.assertRaises(ValueError):
                release.render("api",base,common|private,settings)

    def test_transition_keeps_exact_old_catalog_until_separate_cleanup(self):
        settings = dict(LINE_CHANNEL_ID="U"+"a"*32,LINE_BOT_ID="U"+"a"*32,LINE_LOGIN_CHANNEL_ID="123",HARNESS_RUNTIME_GENERATION="2")
        common = SECRETS | {k:"https://alive-vault.vault.azure.net/secrets/hhc-line-harness-"+k+"/"+"b"*32 for k in ["api-line-token","reply-key","source-gate-token","account-token","gateway-token","audit-token"]}
        direct = {k:"https://alive-vault.vault.azure.net/secrets/hhc-line-harness-"+k+"/"+"b"*32 for k in ["openai-key","openai-proxy"]}
        private = {"ai-"+k+"-token":"https://alive-vault.vault.azure.net/secrets/hhc-ai-api-"+k+"-token/"+"a"*32 for k in ["line","embedding"]}
        base = release.APPLICATION_BASE_IMAGE
        for old,new in [(direct,private),(private,direct)]:
            def app(image,pair):
                return release.render("api", image, common|pair, settings)["resources"][0]
            with patch.dict(release.os.environ,AI_BASE_BINDINGS=json.dumps({"image":base,"slots":old})):
                scheduled = dict(settings,EMBEDDING_CLIENT_ID="11111111-1111-4111-8111-111111111111")
                invalid = common | new | {next(iter(new)):"invalid"}
                with patch.object(release, "az", return_value={"id":release.SUBSCRIPTION}), patch.object(release,"verify_schema_job"), patch.object(release,"pause_embedding") as pause:
                    with self.assertRaisesRegex(ValueError,"expected exact versioned"):
                        release.deploy("migrate",IMAGE,invalid,scheduled,application_only=True)
                    pause.assert_not_called()
                for digest,pair,trigger in [(base,old,"Manual"),(IMAGE,new,"Schedule")]:
                    job = release.render("embedding",digest,common|pair,scheduled)["resources"][0]
                    cfg = job["properties"]["configuration"]
                    self.assertEqual(cfg["triggerType"],trigger)
                    self.assertEqual("scheduleTriggerConfig" in cfg, digest==IMAGE)
                candidate = app(IMAGE,new)
                catalog = candidate["properties"]["configuration"]["secrets"]
                self.assertEqual({s["name"]:s["keyVaultUrl"] for s in catalog if s["name"] in (old|new)},old|new)
                self.assertEqual(len(candidate["identity"]["userAssignedIdentities"]),3)
                env = candidate["properties"]["template"]["containers"][0]["env"]
                self.assertEqual({e.get("secretRef") for e in env} & set(old|new),set(new))
                candidate["properties"].update(latestRevisionName="failed",latestReadyRevisionName="ready")
                revisions = [dict(name=name,properties=dict(trafficWeight=weight,active=bool(weight),replicas=int(bool(weight)),healthState="Healthy",provisioningState="Failed" if not weight else "Provisioned",template=app(img,pair)["properties"]["template"])) for name,weight,img,pair in [("ready",100,base,old),("failed",0,IMAGE,new)]]
                release.verify_failed_candidate(candidate,revisions,IMAGE,common|new,settings)
                with patch.dict(release.os.environ, AI_BASE_BINDINGS=json.dumps({"image":base,"slots":new,"retained":old})):
                    previous = release.writer_bindings(base,IMAGE,common|old,base)
                    incumbent = release.render("api",base,previous,settings)["resources"][0]
                    self.assertEqual(incumbent["properties"]["configuration"],candidate["properties"]["configuration"])
                    self.assertEqual(incumbent["identity"],candidate["identity"])
                    reverse = app(IMAGE,old)
                    self.assertEqual({e.get("secretRef") for e in reverse["properties"]["template"]["containers"][0]["env"]} & set(old|new),set(old))
                catalog.pop()
                with self.assertRaises(ValueError):
                    release.verify_failed_candidate(candidate,revisions,IMAGE,common|new,settings)
            with patch.dict(release.os.environ,AI_BASE_BINDINGS=json.dumps({"image":base,"slots":old,"cleanup":True})):
                self.assertTrue(set(old)<={s["name"] for s in app(base,new)["properties"]["configuration"]["secrets"]})
                self.assertFalse(set(old)&{s["name"] for s in app(IMAGE,new)["properties"]["configuration"]["secrets"]})

    def test_private_inference_bindings(self):
        secrets = {k: 'https://alive-vault.vault.azure.net/secrets/hhc-line-harness-' + k + '/' + 'b'*32 for k in ['api-database-url','channel-secret','api-line-token','reply-key','source-gate-token','account-token','gateway-token','audit-token','openai-key','openai-proxy','worker-database-url','download-token']}
        settings = {'LINE_CHANNEL_ID':'U'+'a'*32,'LINE_BOT_ID':'U'+'a'*32,'LINE_LOGIN_CHANNEL_ID':'123','HARNESS_RUNTIME_GENERATION':'2','EMBEDDING_CLIENT_ID':'11111111-1111-4111-8111-111111111111'}
        secrets.pop("openai-key")
        secrets.pop("openai-proxy")
        for slot in ("line", "embedding"):
            secrets["ai-"+slot+"-token"] = "https://alive-vault.vault.azure.net/secrets/hhc-ai-api-"+slot+"-token/"+"a"*32
        for stage, slots in [("api",["line","embedding"]),("embedding",["embedding"]),("worker",[])]:
            app = release.render(stage, IMAGE, secrets, settings)["resources"][0]
            props = app["properties"]
            env = {e["name"]: e for e in props["template"]["containers"][0]["env"]}
            self.assertFalse(set(env) & {"OPENAI_API_KEY","OPENAI_PROXY_URL","AZURE_OPENAI_ENDPOINT"})
            self.assertEqual(len(app["identity"]["userAssignedIdentities"]),1+len(slots))
            self.assertEqual({k for k in env if k.startswith("HHC_AI_") and k.endswith("_TOKEN")},{"HHC_AI_"+k.upper()+"_TOKEN" for k in slots})
            if stage == "api":
                for vendor in ("OPENAI","AZURE_OPENAI"):
                    self.assertEqual(json.loads(env[vendor+"_TARIFF_JSON"]["value"]), {
                        "inputMicrosPerMillion":2000000,"outputMicrosPerMillion":7500000,
                        "cachedInputMicrosPerMillion":100000,"cacheWriteMicrosPerMillion":2500000,
                        "cacheWriteLongMicrosPerMillion":5000000})
            if slots:
                self.assertEqual(env["EMBEDDING_VERSION"]["value"],"shared-text-embedding-3-small-v1")
                self.assertTrue(env["HHC_AI_URL"]["value"].startswith("https://hhc-ai-api.internal."))
            for slot in slots:
                key = env["HHC_AI_"+slot.upper()+"_TOKEN"]["secretRef"]
                ref = next(r for r in props["configuration"]["secrets"] if r["name"]==key)
                self.assertIn(ref["identity"], app["identity"]["userAssignedIdentities"])
                self.assertTrue(ref["identity"].endswith("/hhc-ai-api-caller-"+slot))
        del secrets["ai-line-token"]
        with self.assertRaises(ValueError):
            release.render("embedding",IMAGE,secrets,settings)

    def test_models_and_embedding_job_remain_separate_from_original_downloads(self):
        secrets = {k: 'https://alive-vault.vault.azure.net/secrets/hhc-line-harness-' + k + '/' + 'b'*32 for k in ['api-database-url','channel-secret','api-line-token','reply-key','source-gate-token','account-token','gateway-token','audit-token','openai-key','openai-proxy','worker-database-url','download-token']}
        settings = {'LINE_CHANNEL_ID':'U'+'a'*32,'LINE_BOT_ID':'U'+'a'*32,'LINE_LOGIN_CHANNEL_ID':'123','HARNESS_RUNTIME_GENERATION':'2','EMBEDDING_CLIENT_ID':'11111111-1111-4111-8111-111111111111'}
        api = release.render('api', IMAGE, secrets, settings)['resources'][0]
        job = release.render('embedding', IMAGE, secrets, settings)['resources'][0]
        download = release.render('worker', IMAGE, secrets, settings)['resources'][0]
        env = lambda r: {e['name']: e for e in r['properties']['template']['containers'][0]['env']}
        self.assertEqual(env(api)['AGENT_ENABLED']['value'], 'true')
        self.assertEqual(env(api)['OPENAI_MODEL']['value'], 'gpt-6.1-terra')
        self.assertEqual(env(api)['OPENAI_PROXY_URL']['secretRef'], 'openai-proxy')
        self.assertEqual(env(api)['AZURE_OPENAI_DEPLOYMENT']['value'], 'hhc-bulletin-ai')
        self.assertEqual(env(job)['EMBEDDING_ENABLED']['value'], 'true')
        self.assertTrue(next(iter(job['identity']['userAssignedIdentities'])).endswith('/hhc-line-harness-embedding'))
        self.assertEqual(env(job)['AZURE_CLIENT_ID']['value'], settings['EMBEDDING_CLIENT_ID'])
        self.assertEqual(env(job)['DATABASE_URL']['secretRef'], 'api-database-url')
        self.assertNotIn('OPENAI_API_KEY', env(job))
        self.assertNotIn('LINE_API_ACCESS_TOKEN', env(job))
        self.assertNotIn('OPENAI_API_KEY', env(download))
        self.assertEqual(env(download)['EMBEDDING_ENABLED']['value'], 'false')
        for bad in [{k: v for k, v in settings.items() if k != 'EMBEDDING_CLIENT_ID'}, dict(settings, EMBEDDING_CLIENT_ID='invalid')]:
            with self.assertRaises(ValueError): release.render('embedding', IMAGE, secrets, bad)
        config = job['properties']['configuration']
        self.assertEqual(config['replicaTimeout'], 660)
        self.assertEqual(config['replicaRetryLimit'], 0)
        self.assertEqual(config['scheduleTriggerConfig'], {'cronExpression':'*/15 * * * *','parallelism':1,'replicaCompletionCount':1})
        self.assertEqual(job['properties']['template']['containers'][0]['command'], ['node','dist/src/embedding-worker.js'])
        self.assertEqual([s['name'] for s in config['secrets']], ['api-database-url'])

    def test_serving_api_and_worker_keep_secrets_and_permissions_separate(self):
        secrets = dict(SECRETS)
        for key in ['worker-database-url', 'api-line-token', 'download-token', 'reply-key', 'source-gate-token', 'account-token', 'gateway-token', 'audit-token', 'openai-key', 'openai-proxy']:
            secrets[key] = 'https://alive-vault.vault.azure.net/secrets/hhc-line-harness-' + key + '/' + 'b' * 32
        settings = {'LINE_CHANNEL_ID': 'U'+'a'*32, 'LINE_BOT_ID': 'U'+'a'*32, 'LINE_LOGIN_CHANNEL_ID': '1234567891', 'HARNESS_RUNTIME_GENERATION': '2'}
        api = release.render('api', IMAGE, secrets, settings)['resources'][0]
        job = release.render('worker', IMAGE, secrets, settings)['resources'][0]
        api_env = {x['name']: x for x in api['properties']['template']['containers'][0]['env']}
        worker_env = {x['name']: x for x in job['properties']['template']['containers'][0]['env']}
        self.assertEqual(api_env['HARNESS_ENABLED']['value'], 'true')
        self.assertFalse(api['properties']['configuration']['ingress']['external'])
        self.assertEqual(worker_env['DATABASE_URL']['secretRef'], 'worker-database-url')
        self.assertEqual(worker_env['LINE_DOWNLOAD_ACCESS_TOKEN']['secretRef'], 'download-token')
        for key in ['ACCOUNT_HARNESS_PRIVATE_TOKEN','HARNESS_GATEWAY_PRIVATE_TOKEN','REPLY_ENCRYPTION_KEY','LINE_API_ACCESS_TOKEN','AUDIT_HARNESS_TOKEN']:
            self.assertNotIn(key, worker_env)
        config = job['properties']['configuration']
        self.assertEqual(config['eventTriggerConfig']['scale']['maxExecutions'], 1)
        self.assertEqual(config['eventTriggerConfig']['scale']['pollingInterval'], 5)
        baseline = release.render('worker', release.APPLICATION_BASE_IMAGE, secrets, settings)['resources'][0]
        self.assertEqual(baseline['properties']['configuration']['eventTriggerConfig']['scale']['pollingInterval'], 5)
        rule = config['eventTriggerConfig']['scale']['rules'][0]
        self.assertEqual(rule['metadata']['queueName'], 'hhc-line-harness-wakes')
        self.assertTrue(rule['identity'].endswith('/hhc-line-harness-worker'))
        self.assertEqual(config['replicaRetryLimit'], 0)
        for bad in [{}, dict(settings, LINE_BOT_ID='invalid'), dict(settings, EXTRA='injected')]:
            with self.assertRaises(ValueError): release.render('api', IMAGE, secrets, bad)
        with self.assertRaises(ValueError): release.render('worker', IMAGE, secrets)
        with self.assertRaises(ValueError): release.render('api', IMAGE, dict(secrets, **{'account-token': secrets['gateway-token']}), settings)

    def test_worker_receipt_requires_scoped_deployment_and_actual_readback(self):
        secrets = dict(SECRETS)
        for key in ['worker-database-url', 'download-token']:
            secrets[key] = 'https://alive-vault.vault.azure.net/secrets/hhc-line-harness-' + key + '/' + 'b'*32
        settings = {'LINE_CHANNEL_ID':'U'+'a'*32, 'LINE_BOT_ID':'U'+'a'*32, 'LINE_LOGIN_CHANNEL_ID':'1234', 'HARNESS_RUNTIME_GENERATION':'2'}
        settings['EMBEDDING_CLIENT_ID'] = '11111111-1111-4111-8111-111111111111'
        for stage in ['worker', 'embedding']:
            calls = []
            expected = release.render(stage, IMAGE, secrets, settings)['resources'][0]
            def fake_az(*args):
                calls.append(args)
                if args == ('account','show'): return {'id':release.SUBSCRIPTION}
                if 'list' in args: return []
                if args[:3] == ('deployment','group','what-if'):
                    return {'status':'Succeeded','changes':[{'resourceId':release.resource_id(stage),'changeType':'Create'}]}
                if args[:3] == ('deployment','group','create'): return {}
                if args[:3] == ('containerapp','job','show'): return expected
                raise AssertionError(args)
            with patch.object(release, 'az', fake_az): release.deploy(stage, IMAGE, secrets, settings)
            self.assertTrue(any(c[:3] == ('deployment','group','create') for c in calls))
            self.assertEqual(calls[-1][:3], ('containerapp','job','show'))

    def assert_rollback_receipts(self, secrets, settings):
        for stage in ('api', 'worker', 'embedding'):
            def fake(*args):
                if args == ('account','show'): return {'id':release.SUBSCRIPTION}
                if 'list' in args: return []
                self.assertEqual(args[:3], ('deployment','group','what-if'))
                def resource(image):
                    return release.render(stage, image, secrets, settings)['resources'][0]
                return {'status':'Succeeded','changes':[{'resourceId':release.resource_id(stage),
                    'changeType':'Modify', 'before':resource(release.APPLICATION_BASE_IMAGE), 'after':resource(IMAGE)}]}
            with patch.object(release,'az', fake), patch.object(release,'verify_serving_writers',return_value=False), patch('builtins.print') as output:
                release.deploy(stage, IMAGE, secrets, settings, application_only=True, operation='promote-preview')
                receipt = json.loads(output.call_args.args[0])
                self.assertEqual(receipt['before'], release.APPLICATION_BASE_IMAGE)
                self.assertEqual(receipt['rollback'], release.APPLICATION_BASE_IMAGE)
                self.assertFalse(receipt['deployed'])

    def test_api_what_if_matches_incumbent_except_image(self):
        import copy
        before = release.render('api', release.APPLICATION_BASE_IMAGE, SECRETS)['resources'][0]
        template = before['properties']['template']
        template['scale'].update(cooldownPeriod=300, pollingInterval=30)
        template['containers'][0]['probes'].sort(key=lambda probe: probe['type'])
        after = release.render('api', IMAGE, SECRETS)['resources'][0]
        def check(candidate):
            change = {'resourceId':release.resource_id('api'), 'changeType':'Modify',
                      'before':before, 'after':candidate}
            return release.check_image_preview({'changes':[change]}, IMAGE, 'api')
        self.assertEqual(check(after), release.APPLICATION_BASE_IMAGE)
        for mutate in [
            lambda t: t['scale'].pop('cooldownPeriod'),
            lambda t: t['scale'].update(pollingInterval=31),
            lambda t: t['containers'][0]['probes'].reverse(),
            lambda t: t['containers'][0]['probes'][0].update(periodSeconds=31),
        ]:
            changed = copy.deepcopy(after)
            mutate(changed['properties']['template'])
            with self.assertRaisesRegex(ValueError, 'preview exceeds'):
                check(changed)

    def test_api_provider_normalization_preserves_all_probe_and_ingress_checks(self):
        expected = release.render('api', IMAGE, SECRETS)['resources'][0]
        actual = json.loads(json.dumps(expected))
        actual['properties']['configuration']['ingress']['transport'] = 'Http'
        probes = actual['properties']['template']['containers'][0]['probes']
        probes.reverse()
        unchanged = json.dumps(actual)
        release.verify(actual, expected)
        self.assertEqual(json.dumps(actual), unchanged)
        for mutation in ['transport', 'probe-period', 'duplicate-probe', 'extra-probe', 'public', 'image', 'extra-env']:
            changed = json.loads(unchanged)
            config = changed['properties']['configuration']
            container = changed['properties']['template']['containers'][0]
            if mutation == 'transport': config['ingress']['transport'] = 'tcp'
            if mutation == 'probe-period': container['probes'][0]['periodSeconds'] += 1
            if mutation == 'duplicate-probe': container['probes'][0] = container['probes'][1]
            if mutation == 'extra-probe': container['probes'].append(container['probes'][0])
            if mutation == 'public': config['ingress']['external'] = True
            if mutation == 'image': container['image'] = IMAGE[:-1] + 'b'
            if mutation == 'extra-env': container['env'].append({'name': 'EXTRA', 'value': 'true'})
            with self.subTest(mutation=mutation), self.assertRaisesRegex(ValueError, 'configuration differs'):
                release.verify(changed, expected)

    def test_identity_resource_ids_ignore_casing_but_reject_other_identities(self):
        for stage in ['api', 'migrate']:
            expected = release.render(stage, IMAGE, SECRETS)['resources'][0]
            actual = json.loads(json.dumps(expected))
            identity = next(iter(expected['identity']['userAssignedIdentities']))
            actual['identity']['userAssignedIdentities'] = {identity.lower(): {'clientId': 'provider-metadata'}}
            release.verify(actual, expected)
            for identities in [{identity.lower() + '-other': {}}, {identity.lower(): {}, identity + '-other': {}}]:
                actual['identity']['userAssignedIdentities'] = identities
                with self.assertRaisesRegex(ValueError, 'identity mismatch'):
                    release.verify(actual, expected)

    def test_cli_preview_uses_json_and_rejects_writes_outside_target(self):
        for stage in ['api', 'migrate']:
            def fake_output(args, *, stderr):
                self.assertEqual(stderr, release.subprocess.PIPE)
                if args[1:3] == ['account', 'show']:
                    return json.dumps({'id': release.SUBSCRIPTION}).encode()
                if args[1] == 'containerapp' and 'list' in args:
                    return b'[]'
                if args[1:4] == ['deployment', 'group', 'what-if']:
                    if '--no-pretty-print' not in args:
                        return b'Resource changes: 1 to create, 1 to modify.'
                    return json.dumps({'status': 'Succeeded', 'changes': [
                        {'resourceId': release.resource_id(stage), 'changeType': 'Create'},
                        {'resourceId': ROOT+'containerApps/unrelated', 'changeType': 'Modify'},
                    ]}).encode()
                raise AssertionError('unexpected write: '+str(args))
            with patch.object(release.subprocess, 'check_output', fake_output):
                with self.assertRaisesRegex(ValueError, 'preview exceeds stage scope'):
                    release.deploy(stage, IMAGE, SECRETS)

    def test_admitted_active_or_draining_revision_fences_closed_latest_template(self):
        for active, replicas in [(True, 0), (False, 1)]:
            calls = []
            def fake_az(*args):
                calls.append(args)
                if args == ('account', 'show'): return {'id': release.SUBSCRIPTION}
                if args == ('containerapp', 'list', '-g', release.GROUP):
                    return [{'name':'hhc-line-harness-api','properties':{'template':{'containers':[{'env':[{'name':'HARNESS_ENABLED','value':'false'}]}]}}}]
                if args[:3] == ('containerapp','revision','list'):
                    rows = [{'properties':{'active':active,'replicas':replicas,'template':{'containers':[{'env':[{'name':'HARNESS_ENABLED','value':'true'}]}]}}}]
                    return rows if active or '--all' in args else []
                if args == ('containerapp', 'job', 'list', '-g', release.GROUP): return []
                raise AssertionError('unexpected write: '+str(args))
            with patch.object(release, 'az', fake_az):
                with self.assertRaisesRegex(ValueError, 'admitted'):
                    release.deploy('migrate', IMAGE, SECRETS)
            self.assertFalse(any('deployment' in c or 'start' in c for c in calls))

    def test_enabled_queue_worker_fences_migration_before_cloud_write(self):
        for stage, flag in [('worker', 'HARNESS_ENABLED'), ('embedding', 'EMBEDDING_ENABLED')]:
            def fake_az(*args):
                if args == ('account', 'show'): return {'id': release.SUBSCRIPTION}
                if args == ('containerapp', 'list', '-g', release.GROUP): return []
                if args == ('containerapp', 'job', 'list', '-g', release.GROUP):
                    return [{'name':'hhc-line-harness-'+stage,'properties':{'template':{'containers':[{'env':[{'name':flag,'value':'true'}]}]}}}]
                raise AssertionError('unexpected write: '+str(args))
            with patch.object(release, 'az', fake_az), self.assertRaisesRegex(ValueError, 'worker'):
                release.deploy('migrate', IMAGE, SECRETS)

    def test_disabled_worker_must_also_be_drained_before_migration(self):
        for stage, flag in [('worker', 'HARNESS_ENABLED'), ('embedding', 'EMBEDDING_ENABLED')]:
            for status in ['Running', 'Processing', 'Unknown', 'Succeeded', 'Failed', 'Stopped']:
                calls = []
                def fake_az(*args):
                    calls.append(args)
                    if args == ('account', 'show'): return {'id': release.SUBSCRIPTION}
                    if args == ('containerapp', 'list', '-g', release.GROUP): return []
                    if args == ('containerapp', 'job', 'list', '-g', release.GROUP):
                        return [{'name':'hhc-line-harness-'+stage,'properties':{'template':{'containers':[{'env':[{'name':flag,'value':'false'}]}]}}}]
                    if args[:3] == ('containerapp','job','execution'):
                        return [{'properties':{'status':status}}]
                    if args[:3] == ('deployment','group','what-if'):
                        raise ValueError('reached scoped preview')
                    raise AssertionError('unexpected write: '+str(args))
                expected = 'reached scoped preview' if status in ['Succeeded','Failed','Stopped'] else 'worker execution still active'
                with self.subTest(status=status), patch.object(release, 'az', fake_az), self.assertRaisesRegex(ValueError, expected):
                    release.deploy('migrate', IMAGE, SECRETS)
                self.assertFalse(any('create' in c or 'start' in c for c in calls))

    def test_admitted_api_fences_migration_before_any_cloud_write(self):
        calls = []
        def fake_az(*args):
            calls.append(args)
            if args == ('account', 'show'): return {'id': release.SUBSCRIPTION}
            if args == ('containerapp', 'list', '-g', release.GROUP):
                return [{'name':'hhc-line-harness-api','properties':{'template':{'containers':[{'env':[{'name':'HARNESS_ENABLED','value':'true'}]}]}}}]
            if args == ('containerapp', 'job', 'list', '-g', release.GROUP): return []
            raise AssertionError('unexpected write or admission call: '+str(args))
        with patch.object(release, 'az', fake_az):
            with self.assertRaisesRegex(ValueError, 'admitted'):
                release.deploy('migrate', IMAGE, SECRETS)
        self.assertFalse(any('deployment' in c or 'start' in c for c in calls))

    def test_private_closed_api_and_separate_migration(self):
        api = release.render('api', IMAGE, SECRETS)['resources'][0]
        job = release.render('migrate', IMAGE, SECRETS)['resources'][0]
        self.assertEqual(api['name'], 'hhc-line-harness-api')
        self.assertEqual(job['name'], 'hhc-line-harness-migrate')
        self.assertFalse(api['properties']['configuration']['ingress']['external'])
        self.assertFalse(api['properties']['configuration']['ingress']['allowInsecure'])
        self.assertEqual(api['properties']['template']['scale'], {'minReplicas': 1, 'maxReplicas': 1, 'cooldownPeriod': 300, 'pollingInterval': 30})
        for resource in [api, job]:
            container = resource['properties']['template']['containers'][0]
            self.assertEqual(container['image'], IMAGE)
            self.assertEqual(container['resources'], {'cpu': 0.25, 'memory': '0.5Gi'})
            env = {x['name']: x for x in container['env']}
            self.assertEqual(env['HARNESS_ENABLED']['value'], 'false')
            self.assertEqual(env['AGENT_ENABLED']['value'], 'false')
            self.assertEqual(env['EMBEDDING_ENABLED']['value'], 'false')
        self.assertNotEqual(api['identity'], job['identity'])
        config = job['properties']['configuration']
        self.assertEqual(config['triggerType'], 'Manual')
        self.assertEqual(config['replicaRetryLimit'], 0)
        self.assertEqual(config['manualTriggerConfig'], {'parallelism': 1, 'replicaCompletionCount': 1})
        self.assertEqual(len(config['secrets']), 1)

    def test_rejects_wrong_image_or_secret_owner_and_unpinned_secret(self):
        for image in ['alive.azurecr.io/asset-api@sha256:' + 'a'*64, 'alive.azurecr.io/hhc-line-harness:latest']:
            with self.assertRaises(ValueError): release.render('api', image, SECRETS)
        for value in [SECRETS['migrate-database-url'], SECRETS['api-database-url'].rsplit('/', 1)[0], 'https://evil.invalid/secrets/x/'+'b'*32]:
            with self.assertRaises(ValueError):
                release.render('api', IMAGE, {**SECRETS, 'api-database-url': value})

    def test_preview_rejects_other_resources_deletion_and_incomplete_results(self):
        good = {'status': 'Succeeded', 'changes': [{'resourceId': ROOT+'containerApps/hhc-line-harness-api', 'changeType': 'Create'}]}
        release.check_preview(good, 'api')
        for preview in [{}, {'status': 'Failed', 'changes': good['changes']}, {'status': 'Succeeded', 'changes': []},
                        {'status':'Succeeded','changes':good['changes']*2}]:
            with self.assertRaises(ValueError): release.check_preview(preview, 'api')
        for kind in ['Delete', 'Deploy', 'Ignore', 'Unsupported']:
            with self.assertRaises(ValueError):
                release.check_preview({'status':'Succeeded','changes':[dict(good['changes'][0], changeType=kind)]}, 'api')
        with self.assertRaises(ValueError):
            release.check_preview({'status':'Succeeded','changes':good['changes']+[{'resourceId':ROOT+'containerApps/other','changeType':'Modify'}]}, 'api')

if __name__ == '__main__': unittest.main()
