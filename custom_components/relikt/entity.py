"""Общая основа для сущностей Relikt: одно устройство на один сервер."""

from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import DOMAIN
from .coordinator import ReliktCoordinator


class ReliktEntity(CoordinatorEntity[ReliktCoordinator]):
    """Базовая сущность Relikt."""

    _attr_has_entity_name = True

    def __init__(self, coordinator: ReliktCoordinator, entry: ConfigEntry) -> None:
        super().__init__(coordinator)
        self._entry = entry

    @property
    def device_info(self) -> DeviceInfo:
        return DeviceInfo(
            identifiers={(DOMAIN, self._entry.entry_id)},
            name=self.coordinator.data.get("name") or "Relikt",
            manufacturer="Relikt",
            model="Сервер Relikt",
            sw_version=self.coordinator.data.get("version"),
        )
