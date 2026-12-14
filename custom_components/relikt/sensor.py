"""Датчики Relikt: место на диске, файлы и отдельное место для каждого хранилища."""

from __future__ import annotations

from typing import Any

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorStateClass,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import UnitOfInformation
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import DOMAIN
from .coordinator import ReliktCoordinator
from .entity import ReliktEntity

GB = 1000**3


def to_gb(value: Any) -> float | None:
    """Байты → гигабайты с двумя знаками. Неизвестное значение → None."""
    if not isinstance(value, (int, float)):
        return None
    return round(value / GB, 2)


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    coordinator: ReliktCoordinator = hass.data[DOMAIN][entry.entry_id]
    entities: list[SensorEntity] = [
        ReliktStorageSensor(coordinator, entry, "free", "free"),
        ReliktStorageSensor(coordinator, entry, "used", "used"),
        ReliktStorageSensor(coordinator, entry, "total", "total"),
        ReliktFilesSensor(coordinator, entry),
    ]
    # Места на каждом подключённом хранилище — по тем, что есть при установке
    for root in coordinator.data.get("roots", []):
        entities.append(ReliktRootSensor(coordinator, entry, root))
    async_add_entities(entities)


class ReliktStorageSensor(ReliktEntity, SensorEntity):
    """Свободно / занято / всего, в гигабайтах."""

    _attr_device_class = SensorDeviceClass.DATA_SIZE
    _attr_native_unit_of_measurement = UnitOfInformation.GIGABYTES
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_suggested_display_precision = 1

    def __init__(
        self, coordinator: ReliktCoordinator, entry: ConfigEntry, key: str, translation_key: str
    ) -> None:
        super().__init__(coordinator, entry)
        self._key = key
        self._attr_translation_key = translation_key
        self._attr_unique_id = f"{entry.entry_id}_{key}"

    @property
    def native_value(self) -> float | None:
        return to_gb(self.coordinator.data.get(self._key))


class ReliktFilesSensor(ReliktEntity, SensorEntity):
    """Сколько файлов на сервере."""

    _attr_translation_key = "files"
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_native_unit_of_measurement = "шт."
    _attr_icon = "mdi:file-multiple"

    def __init__(self, coordinator: ReliktCoordinator, entry: ConfigEntry) -> None:
        super().__init__(coordinator, entry)
        self._attr_unique_id = f"{entry.entry_id}_files"

    @property
    def native_value(self) -> int | None:
        value = self.coordinator.data.get("files")
        return value if isinstance(value, int) else None


class ReliktRootSensor(ReliktEntity, SensorEntity):
    """Свободное место одного хранилища (папки или флэшки), подписанное его названием."""

    _attr_device_class = SensorDeviceClass.DATA_SIZE
    _attr_native_unit_of_measurement = UnitOfInformation.GIGABYTES
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_suggested_display_precision = 1
    _attr_icon = "mdi:harddisk"

    def __init__(self, coordinator: ReliktCoordinator, entry: ConfigEntry, root: dict[str, Any]) -> None:
        super().__init__(coordinator, entry)
        self._root_id = root["id"]
        self._attr_name = f"Свободно: {root.get('label') or root['id']}"
        self._attr_unique_id = f"{entry.entry_id}_root_{self._root_id}_free"

    def _root(self) -> dict[str, Any] | None:
        for root in self.coordinator.data.get("roots", []):
            if root.get("id") == self._root_id:
                return root
        return None

    @property
    def available(self) -> bool:
        return super().available and self._root() is not None

    @property
    def native_value(self) -> float | None:
        root = self._root()
        return to_gb(root.get("free")) if root else None
