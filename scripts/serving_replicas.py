"""Reconcile the revision's reported count with the separate replica inventory."""


class ReplicaMismatch(ValueError):
    """Transient disagreement between two valid Azure replica inventories."""


def replica_count(revision, inventory):
    reported = revision['properties'].get('replicas')
    if type(reported) is not int or reported < 0 or not isinstance(inventory, list):
        raise ValueError('revision replica count unavailable or inconsistent')
    if reported != len(inventory):
        raise ReplicaMismatch('revision replica count inconsistent')
    return reported
