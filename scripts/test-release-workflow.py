"""Exercise the shell failure mode used by all gated deployment steps."""
from pathlib import Path
import re
import subprocess
import tempfile

workflow = Path('.github/workflows/release-closed.yml').read_text()
ci = Path('.github/workflows/ci.yml').read_text()
for content, prefix in [(ci, 'verified-image-'), (workflow, 'closed-release-receipt-')]:
    artifact_name = re.search(r'name: ('+prefix+r'.*)', content).group(1)
    assert '${{ github.run_attempt }}' in artifact_name, 'rerun must retain a distinct immutable artifact'
for title in ['Deploy and verify bounded migration', 'Deploy and verify private API', 'Deploy and verify isolated queue worker', 'Deploy and verify bounded embedding worker']:
    block = re.search(r'      - name: '+re.escape(title)+r'\n(.*?)(?=\n      - |\Z)', workflow, re.S).group(1)
    assert 'LINE_RUNTIME_IDENTITIES_B64: ${{ secrets.LINE_RUNTIME_IDENTITIES_B64 }}' in block
    args = ['bash', '-e']
    if re.search(r'^        shell: bash$', block, re.M): args += ['-o', 'pipefail']
    with tempfile.TemporaryDirectory() as directory:
        result = subprocess.run([*args, '-c', 'false | tee receipt.json'], cwd=directory, capture_output=True)
        assert result.returncode != 0, title + ' hides the release failure behind tee'
print('All release steps preserve failure through receipt capture')

# Both probes and all serving image checks are required for live file routes.
assert 'FILE_WRITES_LIVE: ${{ inputs.file_writes_live }}' in workflow
gate = 'if: inputs.application_only || inputs.file_writes_live\n        run: python3 scripts/serving-cutover.py gateway-policy'
assert workflow.index(gate) < workflow.index('closed-release.py migrate')
assert workflow.index('closed-release.py embedding') < workflow.index('serving-cutover.py dispatchers-retired')
assert 'git worktree add --detach "$current" 42ce341fd5d422db1ef7ee2d0ce02bb5ba0e1e86' in ci
assert 'test-booking-online.mjs "$previous" "$serving" "$deployed" "$current"' in ci
assert "VEHICLE_PILOT_SHA256: ${{ inputs.vehicle_pilot_sha256 }}" in workflow
assert "default: ''" in workflow.split('      vehicle_pilot_sha256:',1)[1].split('      booking_expand_034:',1)[0]
assert 'vars.LINE_RUNTIME_IDENTITIES' not in workflow
assert 'LINE_RUNTIME_IDENTITIES_B64: ${{ secrets.LINE_RUNTIME_IDENTITIES_B64 }}' in workflow

assert "HELPER_VEHICLE_SHA256: ${{ inputs.helper_vehicle_sha256 }}" in workflow

assert "HELPER_VEHICLE_LIFF_ID: ${{ inputs.helper_vehicle_liff_id }}" in workflow

assert 'RETAINED_AI_CATALOG: ${{ vars.AI_BASE_BINDINGS }}' in workflow
assert 'AI_BASE_BINDINGS:' not in workflow

# CD only admits the exact scanned artifact from a complete PR CI run.
assert 'uses: ./.github/workflows/ci.yml' not in workflow
assert 'run: python3 scripts/resolve-release-ci.py' in workflow
assert 'run-id: ${{ needs.verify.outputs.run_id }}' in workflow
assert 'artifact-ids: ${{ needs.verify.outputs.image_artifact_id }}' in workflow
assert 'digest-mismatch: error' in workflow
assert 'python3 scripts/release-image.py load verified-image "$TESTED_COMMIT" "$ARCHIVE_SHA"' in workflow
assert "module.fingerprint(sys.argv[1], os.environ['TESTED_COMMIT'])" in workflow
assert "module.verify_registry_config(refs[0], expected['config_id'])" in workflow
assert 'subject-path: verified-image/image.json' in ci
assert 'gh attestation verify verified-image/image.json' in workflow
assert '--source-ref "$TESTED_REF" --source-digest "$TESTED_COMMIT"' in workflow
promotion = re.search(r'      - name: Retain exact CI promotion provenance\n(.*?)(?=\n      - |\Z)', workflow, re.S).group(1)
assert 'TESTED_COMMIT: ${{ needs.verify.outputs.tested_commit }}' in promotion
assert 'CI_RUN_ID: ${{ needs.verify.outputs.run_id }}' in promotion
assert 'CI_ARTIFACT_ID: ${{ needs.verify.outputs.image_artifact_id }}' in promotion
assert 'IMAGE_CONFIG_ID: ${{ needs.publish.outputs.config_id }}' in promotion
with tempfile.TemporaryDirectory() as directory:
    import os, json
    env = dict(os.environ, GITHUB_SHA='a'*40, TESTED_COMMIT='b'*40, TESTED_REF='refs/pull/60/merge',
               CI_RUN_ID='101', CI_ARTIFACT_ID='201', IMAGE='alive.azurecr.io/hhc-line-harness@sha256:'+'c'*64,
               IMAGE_CONFIG_ID='sha256:'+'d'*64)
    body = '\n'.join(line[10:] for line in promotion.split('        run: |\n', 1)[1].splitlines())
    subprocess.run(['bash','-e','-c',body],env=env,cwd=directory,check=True)
    receipt = json.loads((Path(directory)/'promotion-receipt.json').read_text())
    assert receipt['sourceSha'] == 'a'*40 and receipt['testedCommit'] == 'b'*40
    assert receipt['ciRunId'] == '101' and receipt['ciArtifactId'] == '201'
    assert receipt['configDigest'] == env['IMAGE_CONFIG_ID']

assert 'options: [promote-preview, expand-036, application]' in workflow
assert 'PREVIOUS_RUN: ${{ inputs.previous_run }}' in workflow
assert 'RELEASE_OPERATION: ${{ inputs.operation }}' in workflow
assert workflow.count("inputs.operation != 'expand-036'") == 3
assert "inputs.application_only && inputs.operation == 'application'" in workflow
assert 'closed-release-receipt-${{ github.sha }}-${{ inputs.operation }}-${{ needs.verify.outputs.image_artifact_id }}-${{ needs.publish.outputs.digest }}-${{ github.run_attempt }}' in workflow
assert 'git worktree add --detach "$pre035" 02182e5faa2385971011cc2ad3b3f19047fce2e0' in ci
assert 'git worktree add --detach "$live" c148e676583676d8ea73082ed673ff047956a272' in ci
assert 'test-booking-online.mjs "$previous" "$serving" "$deployed" "$current" "$pre035" "$live"' in ci

scope = workflow.split('      - name: Check dispatch scope before promotion\n')[1].split('      - name: Admit successful CI',1)[0]
assert 'inputs.serving && inputs.application_only && inputs.file_writes_live && !inputs.booking_expand_034' in scope
valid = dict(FLAGS='true', PILOT='a'*64, HELPER='b'*64, LIFF='1234-test')
for override in [{}, {'FLAGS':'false'}, {'PILOT':''}, {'HELPER':'bad'}, {'LIFF':'wrong'}]:
    result = subprocess.run(['bash','-e','-c',scope.split('run: |\n',1)[1]], env=valid | override)
    assert (result.returncode == 0) == (not override)
before_push, after_push = workflow.split('docker push "$image"')
assert 'commits/main' in before_push and 'commits/main' in after_push
