"""Интеграция Relikt для Home Assistant: состояние хранилища на панели."""

from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant

from . import binary_sensor, sensor  # noqa: F401  # платформы грузятся заранее, вне цикла событий
from .const import CONF_HOST, CONF_PORT, DOMAIN
from .coordinator import ReliktCoordinator

PLATFORMS: list[Platform] = [Platform.BINARY_SENSOR, Platform.SENSOR]


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Подключить устройство Relikt."""
    coordinator = ReliktCoordinator(
        hass, entry.data[CONF_HOST], entry.data[CONF_PORT], entry.entry_id
    )
    await coordinator.async_config_entry_first_refresh()
    hass.data.setdefault(DOMAIN, {})[entry.entry_id] = coordinator
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Отключить устройство Relikt."""
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unloaded:
        hass.data[DOMAIN].pop(entry.entry_id, None)
    return unloaded
