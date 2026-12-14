"""Бинарные датчики Relikt: связь с облаком и подключение к аккаунту."""

from __future__ import annotations

from homeassistant.components.binary_sensor import BinarySensorDeviceClass, BinarySensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import DOMAIN
from .coordinator import ReliktCoordinator
from .entity import ReliktEntity


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    coordinator: ReliktCoordinator = hass.data[DOMAIN][entry.entry_id]
    async_add_entities(
        [
            ReliktCloudConnectivity(coordinator, entry),
            ReliktLinked(coordinator, entry),
        ]
    )


class ReliktCloudConnectivity(ReliktEntity, BinarySensorEntity):
    """Есть ли связь дополнения с relikt.pro."""

    _attr_translation_key = "cloud_connection"
    _attr_device_class = BinarySensorDeviceClass.CONNECTIVITY

    def __init__(self, coordinator: ReliktCoordinator, entry: ConfigEntry) -> None:
        super().__init__(coordinator, entry)
        self._attr_unique_id = f"{entry.entry_id}_online"

    @property
    def is_on(self) -> bool:
        return bool(self.coordinator.data.get("online"))


class ReliktLinked(ReliktEntity, BinarySensorEntity):
    """Подключён ли сервер к аккаунту Relikt."""

    _attr_translation_key = "linked"
    _attr_icon = "mdi:account-check"

    def __init__(self, coordinator: ReliktCoordinator, entry: ConfigEntry) -> None:
        super().__init__(coordinator, entry)
        self._attr_unique_id = f"{entry.entry_id}_linked"

    @property
    def is_on(self) -> bool:
        return bool(self.coordinator.data.get("linked"))
