# Дополнение Relikt для Home Assistant. Home Assistant собирает его прямо на вашем сервере.
# Агенту не нужны пакеты из npm: только встроенные модули Node.js.
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    DRAWER_PLATFORM="Home Assistant"
WORKDIR /app
COPY agent ./agent
COPY ha.mjs page.html ./homeassistant/addon/relikt/

LABEL io.hass.type="addon" io.hass.version="0.1.0"
CMD ["node", "/app/homeassistant/addon/relikt/ha.mjs"]
