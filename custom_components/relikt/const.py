"""Константы интеграции Relikt."""

from datetime import timedelta

DOMAIN = "relikt"

CONF_HOST = "host"
CONF_PORT = "port"

DEFAULT_PORT = 8765
STATE_PATH = "/api/state"

SCAN_INTERVAL = timedelta(seconds=30)
REQUEST_TIMEOUT = 10
