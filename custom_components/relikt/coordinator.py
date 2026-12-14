"""Опрос состояния дополнения Relikt по локальной сети."""

from __future__ import annotations

import asyncio
import logging
from typing import Any

import aiohttp

from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .const import DOMAIN, REQUEST_TIMEOUT, SCAN_INTERVAL, STATE_PATH

_LOGGER = logging.getLogger(__name__)


async def fetch_state(hass: HomeAssistant, host: str, port: int) -> dict[str, Any]:
    """Получить /api/state. Бросает aiohttp.ClientError или ValueError при сбое."""
    session = async_get_clientsession(hass)
    url = f"http://{host}:{port}{STATE_PATH}"
    async with asyncio.timeout(REQUEST_TIMEOUT):
        async with session.get(url) as resp:
            resp.raise_for_status()
            data = await resp.json(content_type=None)
    if not isinstance(data, dict) or "free" not in data:
        raise ValueError("unexpected response")
    return data


class ReliktCoordinator(DataUpdateCoordinator[dict[str, Any]]):
    """Раз в 30 секунд забирает состояние дополнения."""

    def __init__(self, hass: HomeAssistant, host: str, port: int, entry_id: str) -> None:
        super().__init__(
            hass,
            _LOGGER,
            name=f"{DOMAIN}_{entry_id}",
            update_interval=SCAN_INTERVAL,
        )
        self._host = host
        self._port = port

    async def _async_update_data(self) -> dict[str, Any]:
        try:
            return await fetch_state(self.hass, self._host, self._port)
        except (aiohttp.ClientError, asyncio.TimeoutError, ValueError) as err:
            raise UpdateFailed(f"Нет связи с дополнением Relikt: {err}") from err
