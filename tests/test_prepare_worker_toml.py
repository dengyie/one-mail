from pathlib import Path
import importlib.util

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("prepare_worker_toml", ROOT / "scripts" / "prepare-worker-toml.py")
MOD = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(MOD)

VALID_TOML = '''
name = "one-mail"
workers_dev = true
routes = [{ pattern = "mail-api.mangoqwq.cc.cd", custom_domain = true }]

[vars]
FRONTEND_URL = "https://inbox.mangoqwq.com"

[[d1_databases]]
binding = "DB"
database_name = "one_mail_db"
database_id = "db-1"

[[kv_namespaces]]
binding = "KV"
id = "kv-1"

[[r2_buckets]]
binding = "ATTACHMENTS"
bucket_name = "old-bucket"

[[r2_buckets]]
binding = "BACKUP_BUCKET"
bucket_name = "backup-bucket"

[[durable_objects.bindings]]
name = "PASSKEY_CHALLENGES"
class_name = "PasskeyChallengeDurableObject"

[[durable_objects.bindings]]
name = "D1_QUOTA_COORDINATOR"
class_name = "D1QuotaCoordinatorDurableObject"

[[durable_objects.bindings]]
name = "FLEET_REGISTRY"
class_name = "FleetRegistryDurableObject"

[[send_email]]
name = "SEND_MAIL"
'''


def test_transform_strips_legacy_attachments_and_routes_and_backfills_migrations():
    template = (ROOT / "worker" / "wrangler.toml.template").read_text(encoding="utf-8")
    out = MOD.transform_wrangler_toml(VALID_TOML, template)
    assert 'binding = "ATTACHMENTS"' not in out
    assert 'binding = "BACKUP_BUCKET"' in out
    assert "routes =" not in out
    assert "workers_dev = false" in out
    assert MOD.ATTACHMENT_STORAGE_URL in out
    assert "[[migrations]]" in out
    assert MOD.validate_bindings(out) == []


def test_validate_bindings_flags_missing_do_and_legacy_r2():
    errors = MOD.validate_bindings('name = "x"\n[[r2_buckets]]\nbinding = "ATTACHMENTS"\n')
    assert any("Missing required bindings" in e for e in errors)
    assert any("Legacy ATTACHMENTS R2 binding remains" in e for e in errors)
    assert any("ATTACHMENT_STORAGE_URL" in e for e in errors)
