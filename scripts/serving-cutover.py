"""Check the two Gateway write routes and retire the previous API audit dispatcher."""
import json
import re
import subprocess
import sys
import time
from http.client import HTTPSConnection

HOST = 'admin.alive.org.tw'
BASE = '/api/line/harness/admin/files/00000000-0000-4000-8000-000000000001/'
GROUP = 'hhc-line-harness'
APP = 'hhc-line-harness-api'


def gateway_closed():
    for action in ['retry', 'remove']:
        connection = HTTPSConnection(HOST, timeout=10)
        try:
            # No credential, content or valid operation; the route's deny fallback is 404.
            connection.request('POST', BASE + action, body=b'{}', headers={'Content-Type': 'application/json'})
            if connection.getresponse().status != 404:
                raise ValueError('file write route has not returned the closed fallback')
        finally:
            connection.close()


def az(*args):
    return json.loads(subprocess.check_output(['az', 'containerapp', *args, '--only-show-errors', '-o', 'json']))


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
        if revision['name'] == ready:
            containers = props['template']['containers']
            if (len(containers) != 1 or containers[0]['image'] != image or
                    props['healthState'] != 'Healthy' or not replicas):
                return False
        elif replicas or props.get('replicas', 0):
            return False
    return ready


if __name__ == '__main__':
    if sys.argv[1:] == ['gateway-closed']:
        gateway_closed()
        print(json.dumps({'fileWrites': 'closed'}))
    elif len(sys.argv) == 3 and sys.argv[1] == 'dispatchers-retired' and re.fullmatch(
        r'alive\.azurecr\.io/hhc-line-harness@sha256:[0-9a-f]{64}', sys.argv[2]
    ):
        for i in range(48):
            ready = dispatchers_retired(sys.argv[2])
            if ready:
                gateway_closed()
                print(json.dumps({'servingRevision': ready, 'servingImage': sys.argv[2], 'oldApiReplicas': 0, 'fileWrites': 'closed'}))
                break
            if i < 47:
                time.sleep(5)
        else:
            sys.exit('previous API dispatcher retirement unverified')
    else:
        sys.exit('expected gateway-closed or dispatchers-retired IMAGE_DIGEST')
