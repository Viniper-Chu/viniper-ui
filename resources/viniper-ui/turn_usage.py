"""Decode cumulative turn counters and present the same reconciled receipt to the desktop."""
from collections.abc import Mapping

from token_counters import TOKEN_FIELDS, has_token_counts, nonnegative_integer, token_counts

_EXTRA_FIELDS = {
    "total_tokens": ("total_tokens", "total"),
    "reasoning_tokens": ("reasoning_tokens",),
    "tool_use_tokens": ("tool_use_tokens",),
    "prompt_ms": ("prompt_ms", "promptMs"),
    "output_ms": ("output_ms", "outputMs", "predicted_ms"),
}
_FIELDS = (*TOKEN_FIELDS, *_EXTRA_FIELDS)


def _fields(source):
    if not isinstance(source, Mapping):
        return {}
    values = token_counts(source) if has_token_counts(source) else {}
    for field, aliases in _EXTRA_FIELDS.items():
        if any(key in source for key in aliases):
            values[field] = nonnegative_integer(source, aliases)
    return values


def read_turn_usage(event, *, nested=True):
    if not isinstance(event, Mapping):
        return None
    containers = [event]
    if nested:
        containers.extend(value for key in ("message", "delta") if isinstance(value := event.get(key), Mapping))
    candidates = []
    source = event.get("source")
    for container in containers:
        raw = container.get("turn_usage") or container.get("usage")
        if not isinstance(raw, Mapping) and container is not event:
            raw = container
        if isinstance(raw, Mapping):
            candidates.append(_fields(raw))
            source = source or raw.get("source")
        models = container.get("modelUsage") or container.get("model_usage")
        if isinstance(models, Mapping):
            direct = _fields(models)
            if direct:
                candidates.append(direct)
            else:
                totals = {}
                for value in models.values():
                    for field, count in _fields(value).items():
                        totals[field] = totals.get(field, 0) + count
                candidates.append(totals)
    observed = {}
    for candidate in candidates:
        for field, count in candidate.items():
            observed[field] = max(observed.get(field, 0), count)
    if not observed:
        return None
    return {**observed, "source": "estimated" if source == "estimated" else "provider"}


def reconcile_usage(current, observed):
    """Provider counters replace estimates; repeated cumulative frames cannot add a second turn."""
    previous = current or {}
    if previous.get("source") == "provider" and observed["source"] == "estimated":
        return {key: previous[key] for key in (*_FIELDS, "source") if key in previous}
    if previous.get("source") == "estimated" and observed["source"] == "provider":
        previous = {}
    values = {field: max(previous.get(field, 0), observed.get(field, 0)) for field in _FIELDS
              if field in previous or field in observed}
    values["total_tokens"] = max(values.get("total_tokens", 0), sum(values.get(field, 0) for field in TOKEN_FIELDS))
    return {**values, "source": observed["source"]}


def replace_usage(record, usage):
    """Keep record metadata and extensions while replacing the entire counter projection."""
    return {**{key: value for key, value in record.items() if key not in _FIELDS}, **usage}


def display_usage(receipt):
    result = {key: receipt[key] for key in _FIELDS if key in receipt}
    read = result.pop("cache_read_input_tokens", 0)
    created = result.pop("cache_creation_input_tokens", 0)
    result.update(source=receipt["source"], cache_read_tokens=read, cache_creation_tokens=created)
    if read or created:
        result["cache_hit_ratio"] = round(read / (result.get("input_tokens", 0) + read + created), 4)
        result["cache_source"] = receipt["source"]
    return result
