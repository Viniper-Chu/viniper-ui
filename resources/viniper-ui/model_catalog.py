"""Packaged model facts and pure migration, independent of HTTP and credentials."""

import copy
import json
import re
from pathlib import Path


CATALOG = json.loads(Path(__file__).with_name("model-capabilities.json").read_text(encoding="utf-8"))
DEFAULT_DEEPSEEK_MODEL = CATALOG["default_deepseek_model"]
PROVIDER_MODEL_ALIASES = CATALOG["provider_model_aliases"]
OFFICIAL_DEEPSEEK_ENDPOINTS = {"https://api.deepseek.com", "https://api.deepseek.com/v1",
                              "https://api.deepseek.com/chat/completions", "https://api.deepseek.com/v1/chat/completions",
                              "https://api.deepseek.com/anthropic", "https://api.deepseek.com/anthropic/v1/messages"}


_SERVICE_MODEL_ID = re.compile(r"[^\s:]{1,180}")
_MAX_REGISTERED_MODELS = 80


class ServiceModelConflict(ValueError):
    def __init__(self, current):
        super().__init__("模型列表已在其他位置修改，请核对已保存的版本。")
        self.current = list(current)


def _service_model_ids(value, *, strict):
    if not isinstance(value, list):
        if strict:
            raise ValueError("模型列表必须是数组")
        return []
    valid = [model for model in value if isinstance(model, str) and _SERVICE_MODEL_ID.fullmatch(model)]
    if strict and len(valid) != len(value):
        raise ValueError("请填写有效的模型 ID，每行一个")
    return list(dict.fromkeys(valid))


def registered_service_models(raw, services):
    if not isinstance(raw, dict):
        return {}
    return {key: _service_model_ids(value, strict=False) for key, value in raw.items()
            if key in services and isinstance(value, list)}


def reconcile_service_models(current, requested, original):
    if isinstance(requested, list) and len(requested) > _MAX_REGISTERED_MODELS:
        raise ValueError("每个服务最多注册 80 个模型")
    desired = _service_model_ids(requested, strict=True)
    baseline = _service_model_ids(original, strict=True)
    if desired == current or desired == baseline:
        return current
    if current == baseline:
        return desired
    # Appends commute without changing the order already saved by the other editor.
    if current[:len(baseline)] == baseline and desired[:len(baseline)] == baseline:
        merged = list(dict.fromkeys([*current, *desired[len(baseline):]]))
        if len(merged) <= _MAX_REGISTERED_MODELS:
            return merged
    raise ServiceModelConflict(current)


def capacity_provider_id(provider):
    endpoint = str(provider.get("base_url") or "").strip().rstrip("/")
    return "deepseek" if endpoint in OFFICIAL_DEEPSEEK_ENDPOINTS else provider.get("id", "")


def deepseek_model_options():
    picker_ids = set(CATALOG["deepseek_picker_models"])
    entries = [item for item in CATALOG["entries"] if item["provider"] == "deepseek" and item["model"] in picker_ids]
    entries.sort(key=lambda item: item["model"] != DEFAULT_DEEPSEEK_MODEL)
    return [{"id": item["model"], "label": item["label"], "description": "",
             "context": item["context_window"]} for item in entries]


def migrate_official_deepseek_provider(provider):
    """Only official deployments own these aliases; never reinterpret a proxy's IDs."""
    result = copy.deepcopy(provider)
    endpoint = str(result.get("base_url") or "").strip().rstrip("/")
    if endpoint not in OFFICIAL_DEEPSEEK_ENDPOINTS:
        return result
    options = {item["id"]: item for item in deepseek_model_options()}
    result["model"] = PROVIDER_MODEL_ALIASES.get(result.get("model"), result.get("model"))
    if isinstance(result.get("models"), list):
        models, seen = [], set()
        for item in result["models"]:
            if not isinstance(item, dict):
                continue
            item = dict(item)
            item["id"] = PROVIDER_MODEL_ALIASES.get(item.get("id"), item.get("id"))
            if item["id"] in seen:
                continue
            seen.add(item["id"])
            if item["id"] in options:
                item["label"] = options[item["id"]]["label"]
            models.append(item)
        result["models"] = models
        # Retire the old bundled Pro/Flash picker, not the Provider's actual
        # Pro API or a user-authored custom list. Historical messages stay intact.
        if seen == {"deepseek-v4-pro", DEFAULT_DEEPSEEK_MODEL}:
            result["models"] = deepseek_model_options()
            if result.get("model") in seen:
                result["model"] = DEFAULT_DEEPSEEK_MODEL
    return result
