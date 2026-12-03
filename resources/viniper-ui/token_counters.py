"""Canonical counter names and decoding shared by native usage projections."""

from collections.abc import Mapping
from typing import Any

_COUNTER_ALIASES = {
    "input_tokens": ("input_tokens", "inputTokens", "prompt_tokens", "prompt_cache_miss_tokens"),
    "output_tokens": ("output_tokens", "outputTokens", "completion_tokens"),
    "cache_creation_input_tokens": ("cache_creation_input_tokens", "cacheCreationInputTokens", "cache_creation_tokens"),
    "cache_read_input_tokens": ("cache_read_input_tokens", "cacheReadInputTokens", "cache_read_tokens", "prompt_cache_hit_tokens", "cache_hit_tokens"),
}
TOKEN_FIELDS = tuple(_COUNTER_ALIASES)


def nonnegative_integer(source: Mapping[str, Any], keys: tuple[str, ...], default: int = 0) -> int:
    for key in keys:
        if key in source:
            try:
                return max(0, int(source[key] or 0))
            except (TypeError, ValueError, OverflowError):
                return default
    return default


def has_token_counts(source: Mapping[str, Any]) -> bool:
    return any(key in source for aliases in _COUNTER_ALIASES.values() for key in aliases)


def token_counts(source: Mapping[str, Any]) -> dict[str, int]:
    values = {field: nonnegative_integer(source, aliases) for field, aliases in _COUNTER_ALIASES.items()}
    if "input_tokens" not in source and "inputTokens" not in source:
        if "prompt_cache_miss_tokens" in source:
            values["input_tokens"] = nonnegative_integer(source, ("prompt_cache_miss_tokens",))
        elif "prompt_tokens" in source:
            # An inclusive prompt must not count cached input twice in disjoint desktop buckets.
            values["input_tokens"] = max(0, values["input_tokens"] - values["cache_read_input_tokens"] - values["cache_creation_input_tokens"])
    return values
