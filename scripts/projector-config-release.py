"""Config-only projector admission for the already published Harness API."""
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

spec = importlib.util.spec_from_file_location('closed_release', Path(__file__).with_name('closed-release.py'))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
SLOT = 'projector-config'
ENV = 'HHC_PROJECTOR_CONFIG'


def indexed(rows):
    if not isinstance(rows,list) or any(not isinstance(row,dict) or 'name' not in row for row in rows):
        raise ValueError('invalid config list')
    result = {row['name']:row for row in rows}
    if len(result) != len(rows): raise ValueError('duplicate config entry')
    return result


def only_projector_change(before, after, enable):
    left, right = copy.deepcopy(before), copy.deepcopy(after)
    for key, path in ((SLOT, ('configuration','secrets')), (ENV, ('template','containers',0,'env'))):
        a,b = left['properties'],right['properties']
        for part in path[:-1]: a,b = a[part],b[part]
        old,new = indexed(a[path[-1]]),indexed(b[path[-1]])
        if key==ENV:
            if (key in old)==enable or (key in new)!=enable: raise ValueError('unexpected projector environment state')
            entry = (new if enable else old)[key]
            if entry != {'name':ENV,'secretRef':SLOT}: raise ValueError('invalid projector environment')
        elif key not in new or (key in old and old[key]!=new[key]) or (not enable and key not in old):
            raise ValueError('projector secret must be added or retained, never deleted')
        old.pop(key,None);new.pop(key,None)
        if old != new: raise ValueError('unrelated config list change')
        a[path[-1]]=b[path[-1]]=list(old.values())
    if left!=right: raise ValueError('unrelated resource change')


def run(image, enable, reviewed):
    secrets={'api-database-url':os.environ['API_DATABASE_SECRET_URI'], 'migrate-database-url':os.environ['MIGRATE_DATABASE_SECRET_URI'], 'channel-secret':os.environ['LINE_CHANNEL_SECRET_URI']}
    secrets.update(json.loads(os.environ['RUNTIME_SECRET_URIS']))
    serving=release.read_identities()
    release.require_vehicle_scope(serving, True)
    if SLOT not in secrets: raise ValueError('missing dedicated projector vault reference')
    without={key:value for key,value in secrets.items() if key!=SLOT}
    if release.az('account','show')['id']!=release.SUBSCRIPTION: raise ValueError('wrong subscription')
    actual=release.az('containerapp','show','-g',release.GROUP,'-n','hhc-line-harness-api')
    if actual['id'].lower()!=release.resource_id('api').lower(): raise ValueError('wrong resource')
    existing_slot=SLOT in indexed(actual['properties']['configuration']['secrets'])
    os.environ['PROJECTOR_CONFIG_ACTIVE']='false' if enable else 'true'
    before=release.render('api',image,secrets if existing_slot else without,serving)
    os.environ['PROJECTOR_CONFIG_ACTIVE']='true' if enable else 'false'
    after=release.render('api',image,secrets,serving)
    only_projector_change(before['resources'][0],after['resources'][0],enable)
    release.verify(actual,before['resources'][0]);revision=actual['properties']['latestReadyRevisionName']
    if revision!=actual['properties']['latestRevisionName']: raise ValueError('API not ready')
    # Only privileged versioned secret references and the existing configuration
    # template enter the provider preview. The actual secret value is never read.
    with tempfile.TemporaryDirectory() as directory:
        path=Path(directory)/'runtime.json';path.write_text(json.dumps(after))
        preview=release.az('deployment','group','what-if','-g',release.GROUP,'--template-file',str(path),'--result-format','FullResourcePayloads','--no-pretty-print')
        release.check_preview(preview,'api')
        target=next(c for c in preview['changes'] if c['resourceId'].lower()==release.resource_id('api').lower())
        if target['changeType']!='Modify': raise ValueError('expected existing API modification')
        release.verify(target['before'],before['resources'][0])
        release.verify(target['after'],after['resources'][0])
        only_projector_change(target['before'],target['after'],enable)
        digest=hashlib.sha256(json.dumps({'base':revision,'reviewed':after,'change':target},sort_keys=True,separators=(',',':')).encode()).hexdigest()
        print(json.dumps({'reviewed':digest,'revision':revision,'image':image,'enable':enable,'scope':'projector-config-only'}))
        if not reviewed:return
        if reviewed!=digest:raise ValueError('reviewed preview changed')
        current=release.az('containerapp','show','-g',release.GROUP,'-n','hhc-line-harness-api')
        release.verify(current,before['resources'][0])
        if current['properties']['latestReadyRevisionName']!=revision or current['properties']['latestRevisionName']!=revision:raise ValueError('serving revision changed')
        release.az('deployment','group','create','-g',release.GROUP,'-n','harness-projector-config','--mode','Incremental','--template-file',str(path))
    for _ in range(60):
        current=release.az('containerapp','show','-g',release.GROUP,'-n','hhc-line-harness-api')
        properties=current['properties'];latest=properties['latestRevisionName']
        if latest!=revision and latest==properties['latestReadyRevisionName'] and properties['runningStatus']=='Running':
            info=release.az('containerapp','revision','show','-g',release.GROUP,'-n','hhc-line-harness-api','--revision',latest)
            if info['properties']['healthState']=='Healthy':
                release.verify(current,after['resources'][0]);release.await_api_drain(latest);print(json.dumps({'revision':latest,'result':'healthy'}));return
        time.sleep(5)
    raise ValueError('projector configuration not ready')

if __name__=='__main__':
    try:
        if len(sys.argv)!=4 or sys.argv[2] not in ('enable','disable'):raise ValueError('invalid scope')
        run(sys.argv[1],sys.argv[2]=='enable',sys.argv[3])
    except (ValueError,KeyError,TypeError,OSError,subprocess.SubprocessError) as error:
        sys.exit('Projector configuration failed: '+type(error).__name__)
