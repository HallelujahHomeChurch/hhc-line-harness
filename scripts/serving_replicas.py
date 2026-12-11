"""Reconcile the revision's reported count with the separate replica inventory."""


def replica_count(revision, inventory):
    reported = revision['properties'].get('replicas')
    if type(reported) is not int or reported < 0 or not isinstance(inventory, list) or reported != len(inventory):
        raise ValueError('revision replica count unavailable or inconsistent')
    return reported
