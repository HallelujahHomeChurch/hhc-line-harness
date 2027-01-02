"""Bounded Harness deployment; admission and webhook ownership stay operator-controlled."""
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from serving_replicas import ReplicaMismatch, replica_count

SUBSCRIPTION = '3765a72c-2c30-492c-8b88-7a26522903f8'
GROUP = 'hhc-line-harness'
ROOT = f'/subscriptions/{SUBSCRIPTION}/resourceGroups/{GROUP}/providers/'
ENVIRONMENT = f'/subscriptions/{SUBSCRIPTION}/resourceGroups/alive/providers/Microsoft.App/managedEnvironments/alive-env'

def resource_id(stage):
    if stage not in ['api', 'migrate', 'worker', 'embedding']:
        raise ValueError('unsupported release stage')
    kind = 'containerApps' if stage == 'api' else 'jobs'
    return ROOT + f'Microsoft.App/{kind}/hhc-line-harness-{stage}'

def render(stage, image, secrets, serving=None):
    resource_id(stage)
    if not re.fullmatch(r'alive\.azurecr\.io/hhc-line-harness@sha256:[0-9a-f]{64}', image):
        raise ValueError('expected immutable Harness image')
    if serving is not None:
        if set(serving) - {'EMBEDDING_CLIENT_ID', 'LINE_LIFF_ID', 'GROUP_TURNS_GROUP_IDS', 'BOOKING_VEHICLE_CONFIG', 'BOOKING_VENUE_CONFIG'} != {'LINE_CHANNEL_ID', 'LINE_BOT_ID', 'LINE_LOGIN_CHANNEL_ID', 'HARNESS_RUNTIME_GENERATION'} or not all(isinstance(v, str) for v in serving.values()):
            raise ValueError('invalid serving settings')
        if not re.fullmatch(r'U[0-9a-f]{32}', serving['LINE_BOT_ID']) or serving['LINE_CHANNEL_ID'] != serving['LINE_BOT_ID'] or not re.fullmatch(r'[0-9]{1,20}', serving['LINE_LOGIN_CHANNEL_ID']) or not re.fullmatch(r'[1-9][0-9]{0,15}', serving['HARNESS_RUNTIME_GENERATION']):
            raise ValueError('invalid LINE identity')
    booking = []
    groups_used = set()
    identities = {serving['LINE_BOT_ID'], serving['LINE_LOGIN_CHANNEL_ID']} if serving else set()
    for profile in ['vehicle','venue']:
        raw = (serving or {}).get('BOOKING_' + profile.upper() + '_CONFIG')
        if not raw: continue
        config = json.loads(raw)
        if not isinstance(config,dict) or set(config) - {'liffId','standby','privateOnly'} != {'botId','channelId','loginChannelId','groups'}:
            raise ValueError('invalid booking profile')
        for name, pattern in [('botId',r'U[0-9a-f]{32}'),('channelId',r'[0-9]{1,32}'),('loginChannelId',r'[0-9]{1,32}')]:
            value = config[name]
            if not isinstance(value,str) or not re.fullmatch(pattern,value) or value in identities:
                raise ValueError('invalid booking identity')
            identities.add(value)
        if 'liffId' in config and not re.fullmatch(re.escape(config['loginChannelId']) + r'-[A-Za-z0-9]{4,32}',config['liffId']):
            raise ValueError('invalid booking LIFF')
        if 'privateOnly' in config and (profile != 'vehicle' or config['privateOnly'] is not True or 'standby' in config or 'liffId' not in config):
            raise ValueError('invalid private pilot')
        groups = config['groups']
        if 'standby' in config:
            if profile != 'vehicle' or config['standby'] is not True or groups != {} or 'liffId' not in config:
                raise ValueError('invalid vehicle standby')
        elif not isinstance(groups,dict) or not 1 <= len(groups) <= 20 or any(
            group in groups_used or not re.fullmatch(r'C[0-9a-f]{32}',group) or not isinstance(keys,list)
            or not 1 <= len(keys) <= 40 or any(not isinstance(key,str) or len(key)>120 or not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*',key) for key in keys)
            or len(keys)!=len(set(keys)) for group,keys in groups.items()):
            raise ValueError('invalid booking scope')
        groups_used.update(groups)
        booking.append(profile)
    transfer = stage == 'api' and image != PRE_TRANSFER_IMAGE and os.environ.get('HELPER_VEHICLE_SHA256')
    if transfer:
        require_vehicle_scope(serving, True)
        serving = dict(serving)
        former = json.loads(serving.pop('BOOKING_VEHICLE_CONFIG'))
        group, = former['groups']
        serving['HELPER_VEHICLE_CONFIG'] = json.dumps(dict(group=group, resource=former['groups'][group][0],
                                                       previousChannel=former['channelId']),separators=(',',':'))
        liff = os.environ.get('HELPER_VEHICLE_LIFF_ID','')
        if liff and image != PRE_VEHICLE_LIFF_IMAGE:
            serving['HELPER_VEHICLE_LIFF_ID'] = liff
    if serving is not None and 'GROUP_TURNS_GROUP_IDS' in serving:
        groups = serving['GROUP_TURNS_GROUP_IDS'].split(',') if serving['GROUP_TURNS_GROUP_IDS'] else []
        if len(groups) > 20 or len(groups) != len(set(groups)) or any(not re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', g) for g in groups):
            raise ValueError('invalid group turn allowlist')
    if serving is not None and 'LINE_LIFF_ID' in serving and not re.fullmatch(re.escape(serving['LINE_LOGIN_CHANNEL_ID']) + r'-[A-Za-z0-9]{4,32}', serving['LINE_LIFF_ID']):
        raise ValueError('LIFF must belong to the existing Login channel')
    if serving is not None and 'EMBEDDING_CLIENT_ID' in serving and not re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', serving['EMBEDDING_CLIENT_ID']):
        raise ValueError('invalid embedding identity')
    if stage == 'embedding' and (serving is None or 'EMBEDDING_CLIENT_ID' not in serving):
        raise ValueError('embedding requires dedicated identity')
    if stage in ['worker', 'embedding'] and serving is None:
        raise ValueError('worker requires serving settings')
    keys = ['api-database-url', 'channel-secret'] if stage == 'api' else ['api-database-url'] if stage == 'embedding' else [stage + '-database-url']
    bindings = {}
    if serving is not None and stage == 'api':
        bindings = {'LINE_API_ACCESS_TOKEN': 'api-line-token', 'REPLY_ENCRYPTION_KEY': 'reply-key',
                    'ASSET_SOURCE_GATE_TOKEN': 'source-gate-token', 'ACCOUNT_HARNESS_PRIVATE_TOKEN': 'account-token',
                    'HARNESS_GATEWAY_PRIVATE_TOKEN': 'gateway-token', 'AUDIT_HARNESS_TOKEN': 'audit-token', 'OPENAI_API_KEY': 'openai-key', 'OPENAI_PROXY_URL': 'openai-proxy'}
    ai_slots = {"ai-line-token": "line", "ai-embedding-token": "embedding"}
    shared = serving is not None and bool(ai_slots.keys() & secrets.keys())
    if shared:
        if not ai_slots.keys() <= secrets.keys() or {"openai-key", "openai-proxy"} & secrets.keys():
            raise ValueError("incomplete or mixed AI secret references")
        if stage == "api":
            del bindings["OPENAI_API_KEY"], bindings["OPENAI_PROXY_URL"]
            bindings["HHC_AI_LINE_TOKEN"] = "ai-line-token"
        if stage in ("api","embedding"):
            bindings["HHC_AI_EMBEDDING_TOKEN"] = "ai-embedding-token"
    if stage == 'api' and serving is not None and 'projector-config' in secrets:
        if os.environ.get('PROJECTOR_CONFIG_ACTIVE') == 'true':
            bindings['HHC_PROJECTOR_CONFIG'] = 'projector-config'
        else:
            keys += ['projector-config']
    if booking and stage == 'api':
        bindings['OPERATIONS_BOOKING_TOKEN'] = 'operations-booking-token'
        for profile in booking:
            if transfer and profile == 'vehicle':
                # ACA shares the app secret catalogue with the draining baseline.
                # Neither credential is bound into the helper revision.
                keys += ['booking-vehicle-channel-secret','booking-vehicle-access-token']
                continue
            for slot in ['channel-secret','access-token']:
                bindings['BOOKING_' + profile.upper() + '_' + slot.upper().replace('-','_')] = 'booking-' + profile + '-' + slot
    if stage == 'worker':
        bindings = {'LINE_DOWNLOAD_ACCESS_TOKEN': 'download-token'}
    keys += list(bindings.values())
    if stage == "api" and serving and "RETAINED_AI_CATALOG" in os.environ:
        # Keep the app-wide recovery references last, exactly as in release
        # 50310821470. Neither serving revision receives direct credentials.
        old = retained_catalog(secrets)
        secrets = secrets | old
        keys += sorted(old)
    if stage=="api" and serving and os.environ.get("AI_BASE_BINDINGS"):
        # ACA's identity and secret catalog are app-wide. During transition the
        # old revision must still start, even if the candidate fails to boot.
        previous = json.loads(os.environ["AI_BASE_BINDINGS"])
        cleanup = previous.get("cleanup") is True
        retained = image == APPLICATION_BASE_IMAGE and "retained" in previous
        if retained or (image == APPLICATION_BASE_IMAGE) == cleanup:
            old = prior_pair({"image":previous["image"],"slots":previous["retained"]} if retained else previous, secrets)
            secrets = secrets | old
            keys += sorted(old)

    for key in keys:
        vault_name = "hhc-ai-api-" + ai_slots[key] + "-token" if key in ai_slots else 'operations-harness-private-token' if key == 'operations-booking-token' else 'hhc-line-harness-' + key
        if not re.fullmatch(r'https://alive-vault\.vault\.azure\.net/secrets/' + re.escape(vault_name) + r'/[0-9a-f]{32}', secrets.get(key, '')):
            raise ValueError('expected exact versioned secret slot')
    identity = ROOT + 'Microsoft.ManagedIdentity/userAssignedIdentities/hhc-line-harness-' + stage
    env = [{'name': name, 'value': value} for name, value in {
        'HARNESS_ENABLED': 'false', 'AGENT_ENABLED': 'false', 'EMBEDDING_ENABLED': 'false',
        'HARNESS_RUNTIME_GENERATION': '1', 'HOST': '0.0.0.0', 'PORT': '3000',
    }.items()]
    if serving is not None and stage != 'migrate':
        values = {
            'HARNESS_ENABLED': 'true', 'LINE_CHANNEL_ID': serving['LINE_CHANNEL_ID'],
            'HARNESS_RUNTIME_GENERATION': serving['HARNESS_RUNTIME_GENERATION'],
            'ASSET_API_ORIGIN': 'https://asset-api.internal.gentleriver-81abd7bc.eastasia.azurecontainerapps.io',
            'ASSET_WORKLOAD_AUDIENCE': 'api://603d78de-1f3e-448f-b716-0a4ffaa58887',
            'HARNESS_QUEUE_URL': 'https://alivestoragebb99ee6e.queue.core.windows.net/hhc-line-harness-wakes',
            'AZURE_CLIENT_ID': serving['EMBEDDING_CLIENT_ID'] if stage == 'embedding' else '3d69ffef-71f7-4743-ad87-184a4aa472a5' if stage == 'api' else '90d03d34-cd52-49dd-a828-c10d91015585',
        }
        if stage == 'api':
            if booking:
                values['OPERATIONS_API_ORIGIN'] = 'https://operations-api.internal.gentleriver-81abd7bc.eastasia.azurecontainerapps.io'
            values.update({k: v for k, v in serving.items() if k != 'EMBEDDING_CLIENT_ID'})
            values.update({'LINE_HARNESS_PROFILE': 'helper', 'ADMIN_ORIGIN': 'https://admin.alive.org.tw',
                'ACCOUNT_API_ORIGIN': 'https://account-api.internal.gentleriver-81abd7bc.eastasia.azurecontainerapps.io',
                'AUDIT_API_ORIGIN': 'https://audit-log.internal.gentleriver-81abd7bc.eastasia.azurecontainerapps.io'})
        elif stage == 'worker':
            values['ASSET_UPLOAD_ORIGINS'] = 'https://alivestoragebb99ee6e.blob.core.windows.net'
        if stage in ['api', 'embedding']:
            values.update({'EMBEDDING_ENABLED': 'true', 'EMBEDDING_PROVIDER': 'azure',
                'AZURE_OPENAI_ENDPOINT': 'https://bible-text-embedding-resource.openai.azure.com/openai/v1/',
                'EMBEDDING_MODEL': 'text-embedding-3-small', 'EMBEDDING_RESPONSE_MODEL': 'text-embedding-3-small',
                'EMBEDDING_VERSION': 'azure-text-embedding-3-small-v1', 'EMBEDDING_DIMENSIONS': '1536',
                'EMBEDDING_INPUT_MICROS_PER_MILLION': '20000'})
        if stage == 'api':
            tariff = json.dumps({'inputMicrosPerMillion': 1000000, 'outputMicrosPerMillion': 5000000,
                'cachedInputMicrosPerMillion': 50000, 'cacheWriteMicrosPerMillion': 1250000,
                'cacheWriteLongMicrosPerMillion': 2500000}, separators=(',', ':'))
            if shared:
                tariff = json.dumps({'inputMicrosPerMillion': 2000000, 'outputMicrosPerMillion': 7500000,
                    'cachedInputMicrosPerMillion': 100000, 'cacheWriteMicrosPerMillion': 2500000,
                    'cacheWriteLongMicrosPerMillion': 5000000}, separators=(',', ':'))
            values.update({'AGENT_ENABLED': 'true', 'OPENAI_MODEL': 'gpt-6.1-terra',
                'AZURE_OPENAI_DEPLOYMENT': 'hhc-bulletin-ai',
                'OPENAI_TARIFF_JSON': tariff, 'AZURE_OPENAI_TARIFF_JSON': tariff})
        if stage == 'embedding':
            values = {k: v for k, v in values.items() if k.startswith('EMBEDDING_') or k in
                ['HARNESS_RUNTIME_GENERATION', 'LINE_CHANNEL_ID', 'AZURE_CLIENT_ID', 'AZURE_OPENAI_ENDPOINT']}
        if shared and stage in ("api","embedding"):
            del values["AZURE_OPENAI_ENDPOINT"]
            values.update(HHC_AI_URL="https://hhc-ai-api.internal.gentleriver-81abd7bc.eastasia.azurecontainerapps.io",
                          EMBEDDING_PROVIDER="openai", EMBEDDING_VERSION="shared-text-embedding-3-small-v1")
        env = [entry for entry in env if entry['name'] not in values]
        env += [{'name': name, 'value': value} for name, value in values.items()]
        env += [{'name': name, 'secretRef': key} for name, key in bindings.items()]
    env.append({'name': 'DATABASE_URL', 'secretRef': keys[0]})
    container = {'name': 'harness', 'image': image, 'env': env,
                 'resources': {'cpu': 0.25, 'memory': '0.5Gi'}}
    owners = {k: (f"/subscriptions/{SUBSCRIPTION}/resourceGroups/hhc-ai-api/providers/Microsoft.ManagedIdentity/userAssignedIdentities/hhc-ai-api-caller-{ai_slots[k]}" if k in ai_slots else identity) for k in keys}
    config = {'registries':  [{'server': 'alive.azurecr.io', 'identity': identity}],
              'secrets': [{'name': key, 'keyVaultUrl': secrets[key], 'identity': owners[key]} for key in keys]}
    template = {'containers': [container]}
    properties = {'workloadProfileName': 'Consumption', 'configuration': config, 'template': template}
    if stage == 'api':
        env.append({'name': 'LINE_CHANNEL_SECRET', 'secretRef': 'channel-secret'})
        properties['managedEnvironmentId'] = ENVIRONMENT
        config.update({'activeRevisionsMode': 'Single', 'maxInactiveRevisions': 2,
                       'ingress': {'external': False, 'allowInsecure': False, 'targetPort': 3000,
                                   'transport': 'http', 'traffic': [{'latestRevision': True, 'weight': 100}]}})
        # Match ACA's stored scale defaults and probe order for the exact image-only What-If.
        template['scale'] = {'minReplicas': 1, 'maxReplicas': 1, 'cooldownPeriod': 300, 'pollingInterval': 30}
        container['probes'] = [
            {'type': kind, 'httpGet': {'path': path, 'port': 3000, 'scheme': 'HTTP'},
             'periodSeconds': period, 'timeoutSeconds': 3, 'failureThreshold': count}
            for kind, path, period, count in [('Liveness', '/healthz', 30, 3), ('Readiness', '/readyz', 10, 3), ('Startup', '/healthz', 5, 30)]]
    else:
        properties['environmentId'] = ENVIRONMENT
        config.update({'triggerType': 'Manual', 'replicaTimeout': 300, 'replicaRetryLimit': 0,
                       'manualTriggerConfig': {'parallelism': 1, 'replicaCompletionCount': 1}})
        container['command'] = ['node', 'dist/src/tools/migrate.js']
        if stage == 'worker':
            config.pop('manualTriggerConfig')
            config.update({'triggerType': 'Event', 'replicaTimeout': 660,
                'eventTriggerConfig': {'parallelism': 1, 'replicaCompletionCount': 1,
                    'scale': {'pollingInterval': 5, 'minExecutions': 0, 'maxExecutions': 1,
                        'rules': [{'name': 'harness-wakes', 'type': 'azure-queue', 'identity': identity,
                            'metadata': {'accountName': 'alivestoragebb99ee6e', 'queueName': 'hhc-line-harness-wakes', 'queueLength': '1'}}]}}})
            container['command'] = ['node', 'dist/src/worker.js']
        if stage == 'embedding':
            config.pop('manualTriggerConfig')
            config.update({'triggerType': 'Schedule', 'replicaTimeout': 660,
                'scheduleTriggerConfig': {'cronExpression': '*/15 * * * *', 'parallelism': 1, 'replicaCompletionCount': 1}})
            container['command'] = ['node', 'dist/src/embedding-worker.js']
    resource = {'type': 'Microsoft.App/' + ('containerApps' if stage == 'api' else 'jobs'),
                'apiVersion': '2025-07-01', 'name': 'hhc-line-harness-' + stage,
                'location': 'eastasia', 'identity': {'type': 'UserAssigned', 'userAssignedIdentities': {owner:{} for owner in owners.values()}},
                'properties': properties}
    if stage=="embedding" and serving and image==APPLICATION_BASE_IMAGE and os.environ.get("AI_BASE_BINDINGS"):
        # A separately approved maintenance step must suspend the incumbent
        # schedule. Never race a cron tick while replacing caller identities.
        config.pop("scheduleTriggerConfig")
        config.update(triggerType="Manual",manualTriggerConfig={"parallelism":1,"replicaCompletionCount":1})
    return {'$schema': 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
            'contentVersion': '1.0.0.0', 'resources': [resource]}

def check_preview(preview, stage):
    target = resource_id(stage).lower()
    if preview.get('status') != 'Succeeded' or not isinstance(preview.get('changes'), list):
        raise ValueError('incomplete provider preview')
    seen = set()
    for change in preview['changes']:
        rid = change['resourceId'].lower()
        if rid in seen:
            raise ValueError('duplicate preview resource')
        seen.add(rid)
        allowed = ['Create', 'Modify', 'NoChange'] if rid == target else ['NoChange', 'Ignore']
        if change['changeType'] not in allowed:
            raise ValueError('preview exceeds stage scope')
    if target not in seen:
        raise ValueError('target absent from preview')

def az(*args):
    return json.loads(subprocess.check_output(['az', *args, '--only-show-errors', '-o', 'json'], stderr=subprocess.PIPE))

def verify_entrypoint(template, expected):
    def array(obj, key):
        value = obj.get(key)
        return [] if value is None else value
    if array(template,'initContainers') != array(expected,'initContainers') or len(template['containers']) != 1:
        raise ValueError('container entrypoint differs from reviewed manifest')
    for key in ('command','args'):
        if array(template['containers'][0],key) != array(expected['containers'][0],key):
            raise ValueError('container entrypoint differs from reviewed manifest')


def verify_writer_env(template, expected, execution_stage=None):
    def indexed(entries):
        values = {}
        if not isinstance(entries, list):
            raise ValueError('writer environment unavailable')
        for entry in entries:
            keys = {k for k, v in entry.items() if v is not None}
            name = entry.get('name')
            if name in values or keys not in ({'name','value'}, {'name','secretRef'}):
                raise ValueError('ambiguous writer environment')
            values[name] = {k:entry[k] for k in keys}
        return values

    wanted = indexed(expected['containers'][0]['env'])
    seen = indexed(template['containers'][0].get('env'))
    if execution_stage and set(seen) != set(wanted):
        # ACA injects the environment's seven telemetry bindings into job
        # executions. Verify their non-secret values and reject other overrides.
        name = 'hhc-line-harness-' + execution_stage
        endpoint = 'http://k8se-otel.k8se-apps.svc.cluster.local:4317'
        platform = {'CONTAINERAPP_OTEL_TRACING_GRPC_ENDPOINT': endpoint+'/v1/traces',
            'CONTAINERAPP_OTEL_LOGGING_GRPC_ENDPOINT': endpoint+'/v1/logs',
            'CONTAINERAPP_OTEL_METRIC_GRPC_ENDPOINT': endpoint+'/v1/metrics', 'OTEL_EXPORTER_OTLP_ENDPOINT': endpoint}
        platform.update(OTEL_EXPORTER_OTLP_PROTOCOL='grpc', OTEL_SERVICE_NAME=name,
            OTEL_RESOURCE_ATTRIBUTES='service.instance.id=$(CONTAINER_APP_JOB_EXECUTION_NAME),service.namespace=alive-env,service.version='+name)
        wanted.update({k:{'name':k, 'value':v} for k,v in platform.items()})
    if seen != wanted:
        raise ValueError('writer environment configuration differs from reviewed stage')


def verify(actual, expected):
    verify_entrypoint(actual['properties']['template'], expected['properties']['template'])
    verify_writer_env(actual['properties']['template'], expected['properties']['template'])
    # Azure normalizes resource ID casing in identity readback.
    if actual['identity']['type'] != 'UserAssigned' or {key.lower() for key in actual['identity']['userAssignedIdentities']} != {key.lower() for key in expected['identity']['userAssignedIdentities']}:
        raise ValueError('runtime identity mismatch')
    # Azure adds read-only defaults. Every declared security/configuration value must survive readback.
    def contains(value, wanted, path=()):
        if path == ('configuration', 'ingress', 'transport'):
            return isinstance(value, str) and value.lower() == wanted.lower()
        if isinstance(wanted, dict):
            return isinstance(value, dict) and all(k in value and contains(value[k], v, path + (k,)) for k, v in wanted.items())
        if isinstance(wanted, list):
            if not isinstance(value, list) or len(value) != len(wanted):
                return False
            if path == ('template', 'containers', 0, 'probes'):
                # ACA returns probes ordered by type, independently of request order.
                if any(not isinstance(p, dict) or not isinstance(p.get('type'), str) for p in value):
                    return False
                value = sorted(value, key=lambda p: p['type'])
                wanted = sorted(wanted, key=lambda p: p['type'])
            return all(contains(a, b, path + (i,)) for i, (a, b) in enumerate(zip(value, wanted)))
        return value == wanted
    if not contains(actual['properties'], expected['properties']):
        raise ValueError('runtime configuration differs from reviewed manifest')

# Source e0efc00d00b2d7c515750ad4326b954c8eec5069, attested by release 46952102180.
BOOKING_BASE_IMAGE = 'alive.azurecr.io/hhc-line-harness@sha256:bdf67103b46aaa28dd8957d497881fc3fb25fba8ddcf44edb292ae868fe51b92'

# Only the immutable pre-transfer API uses the former credentials.
PRE_TRANSFER_IMAGE = 'alive.azurecr.io/hhc-line-harness@sha256:f7d6418d257d327a047c50fe8149c7b59177da67c0254085ba74600c8966b17b'
PRE_VEHICLE_LIFF_IMAGE = 'alive.azurecr.io/hhc-line-harness@sha256:0b9f081fa48a08a8c64ff40718a386b7add2da2da61d853f858655ede2b51c09'
# Source 42ce341fd5d422db1ef7ee2d0ce02bb5ba0e1e86, attested by release 50246825429 attempt 1.
DIRECT_AI_IMAGE = 'alive.azurecr.io/hhc-line-harness@sha256:aacea30941d4195589c21dc07fafebe7181a87223edc3d43a84bd7105e37f332'
# Source ec2697ceced92faa9ae5d03971b9eacc42ff1c45, Release Harness 52768160897; verified serving revision 0000040.
APPLICATION_BASE_IMAGE = 'alive.azurecr.io/hhc-line-harness@sha256:9e470527796785f42143a05a60522037ff9b99b260c06ffc74f43eefc7c9c413'

# The deployed API already serves the scoped pilot. Both prior and candidate
# writers must match the exact same reviewed identities and group policy.
def require_vehicle_scope(serving, application_only):
    approval = os.environ.get('VEHICLE_PILOT_SHA256', '')
    keys = {k for k in serving or {} if k.startswith('BOOKING_')}
    helper = os.environ.get('HELPER_VEHICLE_SHA256','')
    liff = os.environ.get('HELPER_VEHICLE_LIFF_ID','')
    if liff and (not helper or not serving or liff == serving.get('LINE_LIFF_ID') or
                 not re.fullmatch(re.escape(serving.get('LINE_LOGIN_CHANNEL_ID','')) + r'-[A-Za-z0-9]{4,32}',liff)):
        raise ValueError('invalid vehicle LIFF deployment')
    if helper and not approval:
        raise ValueError('helper transfer requires confirmed prior pilot')
    if not keys and not approval:
        return
    if not application_only or keys != {'BOOKING_VEHICLE_CONFIG'}:
        raise ValueError('booking admission change forbidden')
    raw = serving['BOOKING_VEHICLE_CONFIG']
    profile = json.loads(raw)
    if not isinstance(profile, dict) or not profile.get('liffId'):
        raise ValueError('vehicle identity required')
    if not approval:
        if profile.get('standby') is not True or profile.get('groups') != {}:
            raise ValueError('vehicle activation requires explicit scope confirmation')
        return
    groups = profile.get('groups')
    if ('standby' in profile or not isinstance(groups, dict) or len(groups) != 1 or
            not all(isinstance(keys, list) and len(keys) == 1 for keys in groups.values()) or
            raw != json.dumps(profile,separators=(',',':')) or
            hashlib.sha256(raw.encode()).hexdigest() != approval):
        raise ValueError('expected one confirmed vehicle group and one resource')
    if helper:
        group, = groups
        key, = groups[group]
        if profile.get('privateOnly') is not True or not isinstance(key,str):
            raise ValueError('expected private vehicle pilot')
        scope = ':'.join(['helper-vehicle-v1',serving['LINE_CHANNEL_ID'],group,key])
        if hashlib.sha256(scope.encode()).hexdigest() != helper:
            raise ValueError('wrong helper group scope')


def retained_catalog(secrets):
    previous = json.loads(os.environ["RETAINED_AI_CATALOG"])
    if (os.environ.get("AI_BASE_BINDINGS") or not isinstance(previous, dict)
            or set(previous) != {"image", "slots"} or previous["image"] != DIRECT_AI_IMAGE
            or not isinstance(previous["slots"], dict) or set(previous["slots"]) != {"openai-key", "openai-proxy"}
            or not {"ai-line-token", "ai-embedding-token"} <= secrets.keys()
            or {"openai-key", "openai-proxy"} & secrets.keys()):
        raise ValueError("unverified recovery catalog")
    return previous["slots"]


def require_application_release(secrets, serving, image):
    if (not serving or os.environ.get("APPLICATION_ONLY") != "true"
            or os.environ.get("FILE_WRITES_LIVE") != "true" or os.environ.get("BOOKING_EXPAND_034") != "false"
            or image in (DIRECT_AI_IMAGE, APPLICATION_BASE_IMAGE)
            or not all(os.environ.get(key) for key in ("VEHICLE_PILOT_SHA256","HELPER_VEHICLE_SHA256","HELPER_VEHICLE_LIFF_ID"))):
        raise ValueError("expected a scoped application-only release")
    retained_catalog(secrets)
    require_vehicle_scope(serving, True)
    for stage in ("api", "worker", "embedding"):
        render(stage, image, secrets, serving)


def writer_bindings(current, image, secrets, base_image):
    # Only the pinned incumbent digest may use the approved previous AI pair.
    raw = os.environ.get("AI_BASE_BINDINGS")
    if not raw or current == image:
        return secrets
    previous = json.loads(raw)
    if current != APPLICATION_BASE_IMAGE or current != base_image:
        raise ValueError("unexpected AI transition digest")
    old = prior_pair(previous, secrets)
    if previous.get("cleanup"):
        return secrets
    return {k:v for k,v in secrets.items() if k not in {"openai-key","openai-proxy","ai-line-token","ai-embedding-token"}} | old


def prior_pair(previous, secrets):
    direct, shared = {"openai-key","openai-proxy"}, {"ai-line-token","ai-embedding-token"}
    slots = direct | shared
    if (not isinstance(previous,dict) or set(previous) not in ({"image","slots"},{"image","slots","cleanup"},{"image","slots","retained"}) or
            ("retained" in previous and previous["retained"] != {k:v for k,v in secrets.items() if k in slots}) or
            type(previous.get("cleanup",False)) is not bool or previous["image"] != APPLICATION_BASE_IMAGE or not isinstance(previous["slots"],dict) or
            set(previous["slots"]) not in (direct,shared) or
            set(secrets) & slots != slots - set(previous["slots"])):
        raise ValueError("invalid previous AI bindings")
    return previous["slots"]


def verify_failed_candidate(actual, revisions, image, secrets, serving):
    # Only the same workflow attempt's retained publish output and the pinned prior image
    # may participate. Check the effective traffic on each revision, not the latest alias.
    props = actual['properties']
    ready, failed = props['latestReadyRevisionName'], props['latestRevisionName']
    if ready == failed or props['template']['containers'][0]['image'] != image:
        raise ValueError('unexpected failed candidate template')
    checked = set()
    for revision in revisions:
        p = revision['properties']
        name = revision['name']
        if p['trafficWeight'] != (100 if name == ready else 0):
            raise ValueError('ambiguous failed candidate traffic')
        if name not in (ready, failed):
            if p['active'] or p['replicas'] != 0:
                raise ValueError('another serving or draining revision exists')
            continue
        if name == ready:
            if not p['active'] or p['healthState'] != 'Healthy' or p['replicas'] < 1:
                raise ValueError('previous serving revision not healthy')
            expected_image = APPLICATION_BASE_IMAGE
        else:
            if p['active'] is not False or p['replicas'] != 0:
                raise ValueError('failed candidate must be inactive and drained')
            if p.get('provisioningState') != 'Failed' and p.get('runningState') not in ('Failed', 'ActivationFailed'):
                raise ValueError('candidate has not reached a terminal failure')
            expected_image = image
        revision_actual = dict(actual, properties=dict(props, template=p['template']))
        # Secrets belong to the app, while the old healthy revision retains its old env.
        expected = render('api', expected_image, writer_bindings(expected_image,image,secrets,APPLICATION_BASE_IMAGE), serving)['resources'][0]
        if name == ready and ('BOOKING_VEHICLE_CONFIG' in serving or os.environ.get('AI_BASE_BINDINGS')):
            candidate = render('api', image, secrets, serving)['resources'][0]
            expected['properties']['configuration'] = candidate['properties']['configuration']
            expected['identity'] = candidate['identity']
        verify(revision_actual, expected)
        checked.add(name)
    if checked != {ready, failed}:
        raise ValueError('incomplete failed candidate evidence')


def verify_serving_writers(image, secrets, serving, base_image, recover=False, *, pause=False, incumbent_only=False, candidate_api=False):
    if not serving:
        raise ValueError('missing serving admission settings')
    require_vehicle_scope(serving, base_image == APPLICATION_BASE_IMAGE and image != base_image)
    if 'BOOKING_VEHICLE_CONFIG' in serving:
        render('api',image,secrets,serving)
    stranded = False
    allowed = {base_image} if incumbent_only else {base_image, image}
    def check_template(stage, template, execution=False):
        containers = template['containers']
        if len(containers) != 1 or containers[0]['image'] not in allowed:
            raise ValueError('unverified writer image')
        if candidate_api and stage == 'api' and containers[0]['image'] != image:
            raise ValueError('expected promoted API')
        expected = render(stage, containers[0]['image'], writer_bindings(containers[0]['image'],image,secrets,base_image), serving)['resources'][0]
        verify_entrypoint(template, expected['properties']['template'])
        verify_writer_env(template, expected['properties']['template'], stage if execution else None)
        return containers[0]['image']
    for stage in ['api','worker','embedding']:
        if pause and stage == 'embedding':
            pause_embedding(image, secrets, serving)
        name = 'hhc-line-harness-' + stage
        command = ['containerapp'] + ([] if stage == 'api' else ['job'])
        actual = az(*command, 'show', '-g', GROUP, '-n', name)
        props = actual['properties']
        failed_retry = stage == 'api' and recover and props['latestRevisionName'] != props['latestReadyRevisionName']
        current = image if failed_retry else check_template(stage, props['template'])
        verify(actual, render(stage, current, writer_bindings(current,image,secrets,base_image), serving)['resources'][0])
        if stage=="embedding" and current==base_image and os.environ.get("AI_BASE_BINDINGS") and props["configuration"].get("scheduleTriggerConfig"):
            raise ValueError("incumbent schedule must be suspended")
        if stage == 'api':
            revisions = az(*command, 'revision','list','-g',GROUP,'-n',name,'--all')
            for revision in revisions:
                replica_count(revision, az(*command,'replica','list','-g',GROUP,'-n',name,'--revision',revision['name']))
            if props['latestRevisionName'] != props['latestReadyRevisionName']:
                if not recover:
                    raise ValueError('serving revision not ready')
                verify_failed_candidate(actual, revisions, image, secrets, serving)
                stranded = True
                continue
            if props['runningStatus'] != 'Running':
                raise ValueError('serving revision not ready')
            active = [r for r in revisions if r['properties']['active']]
            if (incumbent_only or candidate_api) and any(r['properties']['trafficWeight'] != (100 if r['properties']['active'] else 0) or
                                       (not r['properties']['active'] and r['properties']['replicas']) for r in revisions):
                raise ValueError('expected exclusive revision traffic')
            if (len(active) != 1 or active[0]['name'] != props['latestReadyRevisionName'] or
                    active[0]['properties']['healthState'] != 'Healthy' or active[0]['properties']['replicas'] < 1):
                raise ValueError('single healthy serving revision required')
            for revision in revisions:
                if revision['properties']['active'] or revision['properties']['replicas']:
                    check_template(stage, revision['properties']['template'])
        else:
            for execution in az(*command,'execution','list','-g',GROUP,'-n',name):
                if execution['properties']['status'] not in ['Succeeded','Stopped','Failed']:
                    detail = az(*command,'execution','show','-g',GROUP,'-n',name,'--job-execution-name',execution['name'])
                    if detail['name'] != execution['name']:
                        raise ValueError('unexpected writer execution')
                    running = check_template(stage, detail['properties']['template'], execution=True)
                    if stage == "embedding" and os.environ.get("AI_BASE_BINDINGS") and running != image:
                        raise ValueError("drain incumbent embedding executions before AI transition")
    return stranded

def verify_schema_job(image, secrets, serving):
    name = 'hhc-line-harness-migrate'
    actual = az('containerapp', 'job', 'show', '-g', GROUP, '-n', name)
    container = actual['properties']['template']['containers'][0]
    current = container['image']
    if current not in {APPLICATION_BASE_IMAGE, image}:
        raise ValueError('unverified schema verifier image')
    expected = render('migrate', current, secrets, serving)['resources'][0]
    expected['properties']['template']['containers'][0]['command'].append('verify-applied')
    if actual['id'].lower() != resource_id('migrate').lower() or actual['location'].replace(' ', '').lower() != expected['location']:
        raise ValueError('unexpected schema verifier resource')
    verify(actual, expected)


def check_image_preview(preview, image, stage, suffix=None):
    change = next(c for c in preview['changes'] if c['resourceId'].lower() == resource_id(stage).lower())
    if change['changeType'] not in ('Modify','NoChange'):
        raise ValueError('resource must already exist')
    # FullResourcePayloads normalizes ARM's nested Array/Create/Delete deltas.
    # Compare the complete provider resources after allowing only the exact image transition.
    before = json.loads(json.dumps(change.get('before')))
    after = change.get('after')
    if not before or not after:
        raise ValueError('resource requires before and after evidence')
    containers = before['properties']['template']['containers']
    if len(containers) != 1 or containers[0]['image'] not in (APPLICATION_BASE_IMAGE,image):
        raise ValueError('unexpected image baseline')
    if stage == 'migrate' and containers[0]['command'] != ['node','dist/src/tools/migrate.js','verify-applied']:
        raise ValueError('unexpected schema verifier baseline command')
    current = containers[0]['image']
    containers[0]['image'] = image
    if suffix:
        before['properties']['template']['revisionSuffix'] = suffix
    if before != after:
        raise ValueError('preview exceeds exact image and command')
    return current



def check_pause_preview(preview):
    check_preview(preview, "embedding")
    target = resource_id("embedding").lower()
    change = next(c for c in preview["changes"] if c["resourceId"].lower() == target)
    before = json.loads(json.dumps(change.get("before")))
    if change["changeType"] != "Modify" or not before or not change.get("after"):
        raise ValueError("missing schedule transition evidence")
    config = before["properties"]["configuration"]
    if (before["properties"]["template"]["containers"][0]["image"] != APPLICATION_BASE_IMAGE
            or config["triggerType"] != "Schedule" or config.get("manualTriggerConfig")
            or config.pop("scheduleTriggerConfig") != {"cronExpression":"*/15 * * * *","parallelism":1,"replicaCompletionCount":1}):
        raise ValueError("unexpected incumbent schedule")
    config.update(triggerType="Manual", manualTriggerConfig={"parallelism":1,"replicaCompletionCount":1})
    if before != change["after"]:
        raise ValueError("preview exceeds trigger-only change")


def pause_embedding(image, secrets, serving):
    # Only the pinned application-only migration can start the transition.
    name = "hhc-line-harness-embedding"
    job = ("containerapp","job","show","-g",GROUP,"-n",name)
    live = az(*job)
    if live["id"].lower() != resource_id("embedding").lower():
        raise ValueError("unexpected embedding job")
    current = live["properties"]["template"]["containers"][0]["image"]
    if current == image:
        verify(live, render("embedding", image, secrets, serving)["resources"][0])
        return  # already finished on a previous attempt
    if current != APPLICATION_BASE_IMAGE:
        raise ValueError("unapproved embedding job image")
    old = writer_bindings(current, image, secrets, APPLICATION_BASE_IMAGE)
    manifest = render("embedding", current, old, serving)
    expected = manifest["resources"][0]
    if live["properties"]["configuration"]["triggerType"] == "Schedule":
        scheduled = json.loads(json.dumps(expected))
        cfg = scheduled["properties"]["configuration"]
        cfg.pop("manualTriggerConfig")
        cfg.update(triggerType="Schedule",scheduleTriggerConfig={"cronExpression":"*/15 * * * *","parallelism":1,"replicaCompletionCount":1})
        verify(live, scheduled)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "pause.json"
            path.write_text(json.dumps(manifest))
            preview = az("deployment","group","what-if","-g",GROUP,"--template-file",str(path),
                         "--result-format","FullResourcePayloads","--no-pretty-print")
            check_pause_preview(preview)
            verify(az(*job), scheduled)
            az("deployment","group","create","-g",GROUP,"-n","harness-ai-pause",
               "--mode","Incremental","--template-file",str(path))
    paused = az(*job)
    verify(paused, expected)
    if paused["properties"]["configuration"].get("scheduleTriggerConfig"):
        raise ValueError("embedding schedule still present")
    for attempt in range(46):
        runs = az("containerapp","job","execution","list","-g",GROUP,"-n",name)
        if isinstance(runs,list) and all(x["properties"]["status"] in ("Succeeded","Stopped","Failed") for x in runs):
            return
        if attempt < 45:
            time.sleep(15)
    raise ValueError("embedding drain timed out")


def await_api_drain(ready):
    # Readiness can precede retirement of the previous API. This is a wait,
    # never a substitute for the worker step's independent writer checks.
    for attempt in range(25):
        rows = az('containerapp','revision','list','-g',GROUP,'-n','hhc-line-harness-api','--all')
        active = [r['name'] for r in rows if r['properties'].get('active') is True]
        if active == [ready] and all(
                type(r['properties'].get('replicas')) is int and
                (r['properties']['replicas'] > 0 if r['name'] == ready else
                 r['properties'].get('active') is False and r['properties']['replicas'] == 0)
                for r in rows):
            return
        if attempt < 24:
            time.sleep(5)
    raise ValueError('previous API did not drain')


def check_writers_after_cutover(*args, **kwargs):
    # Azure revision and replica inventory can settle at different times.
    # Retry the full read-only gate, never an individual write or a stale snapshot.
    for attempt in range(4):
        try:
            return verify_serving_writers(*args, **kwargs)
        except ReplicaMismatch:
            if attempt == 3:
                raise
            time.sleep(15)


def run_migration(expected, expand=False):
    name = expected['name']
    template = expected['properties']['template']
    container = template['containers'][0]
    command = container['command']
    receipt = Path(os.environ['GITHUB_WORKSPACE']) / ('expand-receipt.json' if expand else 'verify-receipt.json')
    start = ['containerapp','job','start','-g',GROUP,'-n',name]
    execution = None
    def record(status):
        receipt.write_text(json.dumps({'job':name,'execution':execution, 'image':container['image'], 'command':command, 'status':status}))
    if expand:
        # ACA replaces the execution template in full, including the database secretRef.
        command = ['node', 'dist/src/tools/migrate.js', 'projector-expand-036']
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'execution.yaml'
            path.write_text(json.dumps(dict(template, containers=[dict(container,command=command)])))
            record('Unconfirmed')
            execution = az(*start,'--yaml',str(path))['name']
    else:
        record('Unconfirmed')
        execution = az(*start)['name']
    record('Unconfirmed')
    for _ in range(72):
        result = az('containerapp','job','execution','show','-g',GROUP,'-n',name,'--job-execution-name',execution)
        status = result['properties']['status']
        if status == 'Succeeded':
            actual = result['properties']['template']
            verify_entrypoint(actual, {'containers':[dict(container,command=command)]})
            verify_writer_env(actual, template, 'migrate')
            if result['name'] != execution or actual['containers'][0]['image'] != container['image']:
                raise ValueError('unexpected migration execution')
            record(status)
            return execution
        if status in ['Failed', 'Stopped']:
            record(status)
            raise ValueError('migration did not succeed')
        time.sleep(5)
    raise ValueError('migration timed out; reconcile execution before retry')


def deploy(stage, image, secrets, serving=None, booking_online=False, application_only=False, *, operation='application'):
    if operation not in ('promote-preview','expand-036','application'):
        raise ValueError('unknown operation')
    if operation != 'application' and (not application_only or (operation == 'expand-036' and stage != 'migrate')
                                       or os.environ.get('AI_BASE_BINDINGS')):
        raise ValueError('invalid schema operation')
    if booking_online and application_only:
        raise ValueError('release modes are mutually exclusive')
    if os.environ.get("AI_BASE_BINDINGS") and (not application_only or not serving or image==APPLICATION_BASE_IMAGE):
        raise ValueError("AI transition requires pinned application release")
    require_vehicle_scope(serving, application_only)
    online = booking_online or application_only
    if az('account', 'show')['id'] != SUBSCRIPTION:
        raise ValueError('wrong subscription')
    manifest = render(stage, image, secrets, serving)
    if application_only and stage == 'migrate':
        verify_schema_job(image, secrets, serving)
    if online:
        retry = os.environ.get('GITHUB_RUN_ATTEMPT', '')
        recover = application_only and stage in ('api','migrate') and retry.isdecimal() and int(retry) > 1
        check_writers = check_writers_after_cutover if application_only and stage == 'worker' else verify_serving_writers
        if operation != 'application' or (application_only and stage in ('migrate','api') and not os.environ.get('AI_BASE_BINDINGS')):
            stranded = verify_serving_writers(image, secrets, serving, APPLICATION_BASE_IMAGE,
                                               recover and operation == 'application', incumbent_only=True)
        elif application_only and stage == 'migrate' and os.environ.get("AI_BASE_BINDINGS"):
            # Check every new reference before modifying the incumbent schedule.
            for target in ("api","worker","embedding"):
                render(target, image, secrets, serving)
            stranded = verify_serving_writers(image, secrets, serving, APPLICATION_BASE_IMAGE, recover, pause=True)
        else:
            stranded = check_writers(image, secrets, serving, APPLICATION_BASE_IMAGE if application_only else BOOKING_BASE_IMAGE, recover,
                                       candidate_api=application_only and stage in ('worker','embedding'))
        if stranded and stage == 'api':
            run = os.environ.get('GITHUB_RUN_ID','')
            if not re.fullmatch('[0-9]{1,16}', run) or not re.fullmatch('[0-9]{1,4}', retry):
                raise ValueError('invalid retained run identity')
            # Changing only the suffix asks ACA to provision the same verified digest again.
            manifest['resources'][0]['properties']['template']['revisionSuffix'] = 'retry-' + run + '-' + retry
        if stage == 'migrate':
            manifest['resources'][0]['properties']['template']['containers'][0]['command'].append('verify-applied' if application_only else 'booking-expand-034')
    for app in az('containerapp', 'list', '-g', GROUP):
        if app['name'] == 'hhc-line-harness-api' and (stage == 'migrate' or serving is None) and not online:
            entries = app['properties']['template']['containers'][0]['env']
            if {x['name']: x.get('value') for x in entries}.get('HARNESS_ENABLED') != 'false':
                raise ValueError('closed bootstrap cannot migrate an admitted runtime')
            for revision in az('containerapp', 'revision', 'list', '-g', GROUP, '-n', app['name'], '--all'):
                properties = revision['properties']
                if properties.get('active') or properties.get('replicas', 0) > 0:
                    entries = properties['template']['containers'][0]['env']
                    if {x['name']: x.get('value') for x in entries}.get('HARNESS_ENABLED') != 'false':
                        raise ValueError('closed bootstrap cannot migrate an admitted revision')
    expected = manifest['resources'][0]
    name = expected['name']
    command = ['containerapp'] + (['job'] if stage != 'api' else [])
    resources = az(*command, 'list', '-g', GROUP)
    if stage == 'migrate' and not online:
        for job in resources:
            if job['name'] in ['hhc-line-harness-worker', 'hhc-line-harness-embedding']:
                entries = job['properties']['template']['containers'][0]['env']
                if {x['name']: x.get('value') for x in entries}.get('HARNESS_ENABLED' if job['name'].endswith('-worker') else 'EMBEDDING_ENABLED') != 'false':
                    raise ValueError('stop and drain the queue worker before migration')
                if any(x['properties']['status'] not in ['Succeeded', 'Failed', 'Stopped'] for x in az('containerapp', 'job', 'execution', 'list', '-g', GROUP, '-n', job['name'])):
                    raise ValueError('queue worker execution still active')
    existing = [x for x in resources if x['name'] == name]
    if existing and (stage == 'migrate' or serving is None):
        container = existing[0]['properties']['template']['containers'][0]
        if {x['name']: x.get('value') for x in container['env']}.get('HARNESS_ENABLED') != 'false':
            raise ValueError('closed bootstrap cannot replace an admitted runtime')
    if stage == 'migrate':
        executions = az(*command, 'execution', 'list', '-g', GROUP, '-n', name) if existing or application_only else []
        if any(x['properties']['status'] not in ['Succeeded', 'Failed', 'Stopped'] for x in executions):
            raise ValueError('migration execution still active')
        if application_only and operation == 'application':
            # The preceding expansion already installed the verifier. Never repair drift here.
            verify(az(*command, 'show', '-g', GROUP, '-n', name), expected)
            print(json.dumps({'image':image,'migrationExecution':run_migration(expected),'status':'Succeeded'}))
            return
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'runtime.json'
        path.write_text(json.dumps(manifest))
        preview = az('deployment', 'group', 'what-if', '-g', GROUP, '--template-file', str(path), '--result-format', 'FullResourcePayloads', '--no-pretty-print')
        check_preview(preview, stage)
        if application_only:
            current = check_image_preview(preview, image, stage, expected['properties']['template'].get('revisionSuffix'))
            if stage != 'migrate' and not stranded and current != APPLICATION_BASE_IMAGE:
                raise ValueError('expected unchanged incumbent before replacement')
            if operation == 'promote-preview':
                print(json.dumps({'stage':stage, 'before':current, 'after':image,
                                  'rollback':image if stage == 'migrate' else APPLICATION_BASE_IMAGE,
                                  'whatIf':'image-only', 'deployed':False}))
                return
        if stage == "embedding" and (os.environ.get("AI_BASE_BINDINGS") or "RETAINED_AI_CATALOG" in os.environ):
            verify_serving_writers(image,secrets,serving,APPLICATION_BASE_IMAGE,candidate_api=True)
        az('deployment', 'group', 'create', '-g', GROUP, '-n', 'harness-closed-' + stage,
           '--mode', 'Incremental', '--template-file', str(path))
        if stage == "embedding" and (os.environ.get("AI_BASE_BINDINGS") or "RETAINED_AI_CATALOG" in os.environ):
            verify_serving_writers(image,secrets,serving,APPLICATION_BASE_IMAGE,candidate_api=True)
    actual = az(*command, 'show', '-g', GROUP, '-n', name)
    verify(actual, expected)
    if stage in ['worker', 'embedding']:
        print(json.dumps({'job': name, 'image': image, 'trigger': 'own-queue-only' if stage == 'worker' else 'bounded-quarter-hour'})); return
    if stage == 'migrate':
        receipt = {'image':image}
        if operation == 'expand-036':
            receipt['expansionExecution'] = run_migration(expected, expand=True)
            verify(az(*command, 'show', '-g', GROUP, '-n', name), expected)
        receipt.update(migrationExecution=run_migration(expected), status='Succeeded')
        print(json.dumps(receipt))
        return
    for _ in range(60):
        app = az('containerapp', 'show', '-g', GROUP, '-n', name)
        revision = app['properties']['latestRevisionName']
        result = az('containerapp', 'revision', 'show', '-g', GROUP, '-n', name, '--revision', revision)
        if result['properties']['healthState'] == 'Healthy' and app['properties'].get('latestReadyRevisionName') == revision:
            verify(app, expected)
            if application_only and stage == 'api':
                await_api_drain(revision)
            print(json.dumps({'revision': revision, 'image': image, 'privateIngress': True, 'runtime': 'configured' if serving is not None else 'disabled', 'databaseAdmission': 'unchanged'})); return
        time.sleep(5)
    raise ValueError('closed API readiness not verified')

def read_identities():
    # Only the protected workflow steps receive this secret. Keep it out of child CLI environments.
    encoded = os.environ.pop('LINE_RUNTIME_IDENTITIES_B64', '')
    identities = json.loads(base64.b64decode(encoded, validate=True).decode('utf-8'))
    if not isinstance(identities, dict):
        raise ValueError('expected an identity map')
    return identities


if __name__ == '__main__':
    try:
        if len(sys.argv) != 3:
            raise ValueError('usage: closed-release.py api|migrate IMAGE_DIGEST')
        secrets = {
            'api-database-url': os.environ['API_DATABASE_SECRET_URI'],
            'migrate-database-url': os.environ['MIGRATE_DATABASE_SECRET_URI'],
            'channel-secret': os.environ['LINE_CHANNEL_SECRET_URI'],
        }
        serving = None
        if os.environ.get('SERVING') == 'true':
            secrets.update(json.loads(os.environ['RUNTIME_SECRET_URIS']))
            serving = read_identities()
        require_application_release(secrets, serving, sys.argv[2])
        deploy(sys.argv[1], sys.argv[2], secrets, serving, os.environ.get('BOOKING_EXPAND_034') == 'true', os.environ.get('APPLICATION_ONLY') == 'true', operation=os.environ['RELEASE_OPERATION'])
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError) as error:
        sys.exit('Closed release failed: ' + type(error).__name__)
