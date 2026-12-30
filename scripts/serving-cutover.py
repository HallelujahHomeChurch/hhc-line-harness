"""Check the two Gateway write routes and retire the previous API audit dispatcher."""
import json
import os
import re
import subprocess
import sys
import time
from http.client import HTTPSConnection
from pathlib import Path
from serving_replicas import replica_count

HOST = 'admin.alive.org.tw'
BASE = '/api/line/harness/admin/files/00000000-0000-4000-8000-000000000001/'
GROUP = 'hhc-line-harness'
APP = 'hhc-line-harness-api'


def check_gateway(expected):
    for action in ['retry', 'remove']:
        connection = HTTPSConnection(HOST, timeout=10)
        try:
            # No credential, content or valid operation.
            connection.request('POST', BASE + action, body=b'{}', headers={'Content-Type': 'application/json'})
            if connection.getresponse().status != expected:
                raise ValueError('unexpected Gateway file write response')
        finally:
            connection.close()


def gateway_closed():
    check_gateway(404)


def gateway_policy():
    live = os.environ.get('FILE_WRITES_LIVE', 'false')
    if live == 'false':
        gateway_closed()
        return 'closed'
    if (live != 'true' or os.environ.get('SERVING') != 'true' or
            os.environ.get('APPLICATION_ONLY') != 'true' or os.environ.get('BOOKING_EXPAND_034') != 'false'):
        raise ValueError('live file routes require the serving application-only rollout')
    check_gateway(401)
    return 'authentication-required'


def az(*args):
    return json.loads(subprocess.check_output(['az', 'containerapp', *args, '--subscription', '3765a72c-2c30-492c-8b88-7a26522903f8', '--only-show-errors', '-o', 'json']))


def dispatchers_retired(image):
    app = az('show', '-g', GROUP, '-n', APP)['properties']
    ready = app['latestReadyRevisionName']
    if ready != app['latestRevisionName'] or app['runningStatus'] != 'Running':
        return False
    revisions = az('revision', 'list', '-g', GROUP, '-n', APP, '--all')
    active = [r for r in revisions if r['properties']['active']]
    if len(active) != 1 or active[0]['name'] != ready:
        return False
    for revision in revisions:
        props = revision['properties']
        replicas = az('replica', 'list', '-g', GROUP, '-n', APP, '--revision', revision['name'])
        count = replica_count(revision, replicas)
        if props['trafficWeight'] != (100 if revision['name'] == ready else 0):
            return False
        if revision['name'] == ready:
            containers = props['template']['containers']
            if (len(containers) != 1 or containers[0]['image'] != image or
                    props['healthState'] != 'Healthy' or not count):
                return False
        elif count:
            return False
    return ready


def dispatcher_receipt(ready, image, policy):
    source = os.environ['GITHUB_SHA']
    run, attempt = os.environ['GITHUB_RUN_ID'], os.environ['GITHUB_RUN_ATTEMPT']
    if not re.fullmatch('[0-9a-f]{40}', source) or not re.fullmatch('[1-9][0-9]*', run) or not re.fullmatch('[1-9][0-9]*', attempt):
        raise ValueError('missing release provenance for recovery tool')
    return {'servingRevision': ready, 'servingImage': image, 'oldApiReplicas': 0, 'fileWrites': policy,
            'recoveryImage': image, 'sourceSha': source, 'releaseRun': run, 'releaseAttempt': attempt}


def recovery_writers_stopped(receipt, staged=False):
    image = receipt['recoveryImage']
    if (not isinstance(image,str) or not re.fullmatch(r'alive\.azurecr\.io/hhc-line-harness@sha256:[0-9a-f]{64}',image)
            or image != receipt['servingImage'] or not re.fullmatch('[0-9a-f]{40}',receipt['sourceSha'])
            or any(not re.fullmatch('[1-9][0-9]*',receipt[key]) for key in ('releaseRun','releaseAttempt'))):
        raise ValueError('invalid recovery pair receipt')
    def check_template(template, command):
        containers = template['containers']
        if (len(containers) != 1 or containers[0]['image'] != image or
                containers[0].get('command') not in ((None,[]) if not command else (command,)) or
                containers[0].get('args') not in (None,[]) or template.get('initContainers') not in (None,[])):
            raise ValueError('recovery writer does not match compatible pair')
    app = az('show','-g',GROUP,'-n',APP)['properties']
    if app['runningStatus'] != 'Stopped':
        raise ValueError('API and its dispatcher must be stopped')
    if staged: check_template(app['template'],[])
    revisions = az('revision','list','-g',GROUP,'-n',APP,'--all')
    required = {app['latestRevisionName'], app['latestReadyRevisionName']}
    if not all(isinstance(name,str) and name for name in required) or not required.issubset(r['name'] for r in revisions):
        raise ValueError('incomplete recovery revision inventory')
    for revision in revisions:
        replicas = az('replica','list','-g',GROUP,'-n',APP,'--revision',revision['name'])
        if replica_count(revision,replicas) != 0:
            raise ValueError('API replica still exists')
        if staged and (revision['properties']['active'] or revision['name'] in (app['latestRevisionName'],app['latestReadyRevisionName'])):
            check_template(revision['properties']['template'],[])
    for kind, entrypoint in [('worker','worker'),('embedding','embedding-worker'),('migrate',None)]:
        name = 'hhc-line-harness-'+kind
        job = az('job','show','-g',GROUP,'-n',name)['properties']
        if job['configuration']['triggerType'] != 'Manual':
            raise ValueError('recovery requires disabled automated Job triggers')
        if staged and entrypoint: check_template(job['template'],['node','dist/src/'+entrypoint+'.js'])
        executions = az('job','execution','list','-g',GROUP,'-n',name)
        if not isinstance(executions,list) or any(e['properties']['status'] not in ('Succeeded','Stopped','Failed') for e in executions):
            raise ValueError('recovery Job still active')
    return {'writersStopped':True,'stagedPairVerified':staged,'recoveryImage':image}


if __name__ == '__main__':
    if sys.argv[1:] == ['gateway-closed']:
        gateway_closed()
        print(json.dumps({'fileWrites': 'closed'}))
    elif sys.argv[1:] == ['gateway-policy']:
        print(json.dumps({'fileWrites': gateway_policy()}))
    elif len(sys.argv) == 3 and sys.argv[1] in ('recovery-stopped','recovery-staged'):
        print(json.dumps(recovery_writers_stopped(json.loads(Path(sys.argv[2]).read_text()),sys.argv[1]=='recovery-staged')))
    elif len(sys.argv) == 3 and sys.argv[1] == 'dispatchers-retired' and re.fullmatch(
        r'alive\.azurecr\.io/hhc-line-harness@sha256:[0-9a-f]{64}', sys.argv[2]
    ):
        for i in range(48):
            ready = dispatchers_retired(sys.argv[2])
            if ready:
                print(json.dumps(dispatcher_receipt(ready, sys.argv[2], gateway_policy())))
                break
            if i < 47:
                time.sleep(5)
        else:
            sys.exit('previous API dispatcher retirement unverified')
    else:
        sys.exit('expected gateway-policy, gateway-closed or dispatchers-retired IMAGE_DIGEST')
