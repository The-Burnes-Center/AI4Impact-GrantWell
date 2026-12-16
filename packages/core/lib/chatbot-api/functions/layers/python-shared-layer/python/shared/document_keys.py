"""Library documents a caller may select for a chat or an application."""


def own_document_keys(keys, owner):
    """The caller's own library keys ("<owner>/...", no "." or ".." segment), deduplicated in order.
    None (leave the stored selection alone) stays None."""
    if keys is None:
        return None
    return [k for k in dict.fromkeys(keys)
            if isinstance(k, str) and k.startswith(f"{owner}/") and not any(s in ('.', '..') for s in k.split('/'))]
