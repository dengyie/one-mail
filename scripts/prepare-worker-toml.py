#!/usr/bin/env python3
"""Prepare and validate worker/wrangler.toml from BACKEND_TOML in CI.

Extracted from .github/workflows/backend_deploy.yaml so the workflow stays compact
and this transformation/validation logic can be unit-tested offline.
"""

from __future__ import annotations

import argparse
import re
import sys
import tomllib
from pathlib import Path
from urllib.parse import urlparse

ATTACHMENT_STORAGE_URL = "https://inbox.mangoqwq.com/_one_mail_attachment_storage"
REQUIRED_BINDINGS = {
    "D1": {"DB"},
    "KV": {"KV"},
    "DO": {"PASSKEY_CHALLENGES", "D1_QUOTA_COORDINATOR", "FLEET_REGISTRY"},
    "send_email": {"SEND_MAIL"},
}


def transform_wrangler_toml(toml_text: str, template_text: str) -> str:
    """Normalize ATTACHMENT_STORAGE_URL, strip legacy R2 ATTACHMENTS & routes, backfill DO migrations."""
    text = toml_text.replace("\r\n", "\n").replace("\r", "\n")
    normalized_template = template_text.replace("\r\n", "\n").replace("\r", "\n")
    if re.search(r"(?m)^ATTACHMENT_STORAGE_URL\s*=", text):
        text = re.sub(
            r"(?m)^ATTACHMENT_STORAGE_URL\s*=\s*.*$",
            f'ATTACHMENT_STORAGE_URL = "{ATTACHMENT_STORAGE_URL}"',
            text,
        )
    else:
        text = text.replace(
            "[vars]\n",
            f'[vars]\nATTACHMENT_STORAGE_URL = "{ATTACHMENT_STORAGE_URL}"\n',
            1,
        )

    lines = text.splitlines(keepends=True)
    without_attachment_r2: list[str] = []
    index = 0
    while index < len(lines):
        if lines[index].strip() != "[[r2_buckets]]":
            without_attachment_r2.append(lines[index])
            index += 1
            continue
        end = index + 1
        while end < len(lines) and not lines[end].lstrip().startswith("["):
            end += 1
        stanza = "".join(lines[index:end])
        bucket = tomllib.loads(stanza).get("r2_buckets", [{}])[0]
        if bucket.get("binding") != "ATTACHMENTS":
            without_attachment_r2.extend(lines[index:end])
        index = end

    # External custom domains: strip routes (100117) and disable workers_dev;
    # backfill any [[migrations]] tag missing from BACKEND_TOML so wrangler does
    # not replay DO migrations from scratch (10074).
    text = re.sub(r"(?ms)^routes\s*=\s*\[[^\]]*\]\s*\n?", "", "".join(without_attachment_r2))
    text = text.replace("workers_dev = true", "workers_dev = false")

    existing_tags = set(re.findall(r'(?m)^tag\s*=\s*"([^"]+)"', text))
    template_migrations = re.findall(r"(?ms)^\[\[migrations\]\]\n.*?(?=^\[|\Z)", normalized_template)
    missing_migrations = [
        section
        for section in template_migrations
        if not (set(re.findall(r'(?m)^tag\s*=\s*"([^"]+)"', section)) & existing_tags)
    ]
    if missing_migrations:
        text = text.rstrip() + "\n\n" + "".join(missing_migrations)
    return text.rstrip() + "\n"


def validate_bindings(toml_text: str) -> list[str]:
    """Return a list of error strings for any missing or forbidden Worker binding."""
    config = tomllib.loads(toml_text)
    bindings = {
        "D1": {item.get("binding") for item in config.get("d1_databases", [])},
        "KV": {item.get("binding") for item in config.get("kv_namespaces", [])},
        "R2": {item.get("binding") for item in config.get("r2_buckets", [])},
        "DO": {item.get("name") for item in config.get("durable_objects", {}).get("bindings", [])},
        "send_email": {item.get("name") for item in config.get("send_email", [])},
    }
    errors: list[str] = []
    missing = [
        f"{kind}:{name}"
        for kind, names in REQUIRED_BINDINGS.items()
        for name in sorted(names - bindings[kind])
    ]
    if missing:
        errors.append("Missing required bindings: " + ", ".join(missing))
    if "ATTACHMENTS" in bindings["R2"]:
        errors.append("Legacy ATTACHMENTS R2 binding remains; remove it to use VPS attachment storage.")
    storage_url = config.get("vars", {}).get("ATTACHMENT_STORAGE_URL")
    parsed_storage = urlparse(storage_url) if isinstance(storage_url, str) else None
    if not parsed_storage or parsed_storage.scheme != "https" or not parsed_storage.netloc:
        errors.append("BACKEND_TOML vars.ATTACHMENT_STORAGE_URL must be an HTTPS URL.")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--toml", type=Path, default=Path("worker/wrangler.toml"))
    parser.add_argument("--template", type=Path, default=Path("worker/wrangler.toml.template"))
    parser.add_argument("--validate-only", action="store_true")
    args = parser.parse_args()

    text = args.toml.read_text(encoding="utf-8")
    if not args.validate_only:
        template_text = args.template.read_text(encoding="utf-8")
        text = transform_wrangler_toml(text, template_text)
        args.toml.write_text(text, encoding="utf-8")

    errors = validate_bindings(text)
    if errors:
        for err in errors:
            print(f"::error title=Invalid production Worker configuration::{err}", file=sys.stderr)
        return 1
    print("Production Worker config passed required binding and VPS storage checks")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
