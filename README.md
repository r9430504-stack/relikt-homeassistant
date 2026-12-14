# Relikt для Home Assistant

[Relikt](https://relikt.pro) — облако из ваших собственных устройств: телефонов, компьютеров и флэшек. Этот репозиторий превращает сервер с Home Assistant в ещё одно хранилище вашего облака. Файлы остаются у вас дома, в зашифрованном виде, на нашем сервере они не хранятся.

Здесь две части:

- **Дополнение Relikt** — само хранилище. Работает на Home Assistant OS и Supervised.
- **Интеграция Relikt** — датчики на панели Home Assistant: связь с облаком, подключение к аккаунту, свободное и занятое место, число файлов.

## Дополнение

1. **Настройки → Дополнения → Магазин дополнений → ⋮ → Репозитории.**
2. Добавьте адрес `https://github.com/r9430504-stack/relikt-homeassistant`.
3. Найдите **Relikt**, установите и запустите. При первой установке Home Assistant соберёт дополнение у себя, это займёт одну-две минуты.
4. Откройте вкладку **Relikt** в боковом меню, нажмите **Подключить**, войдите на relikt.pro и проверьте, что код совпадает.

Файлы хранятся в папке `/media/relikt`. В настройках дополнения можно указать другие папки внутри `/media` или `/share`, в том числе на подключённом диске.

## Интеграция

Через HACS: **HACS → ⋮ → Пользовательские репозитории**, вставьте тот же адрес, тип — **Интеграция**. Установите **Relikt** и перезапустите Home Assistant. Затем **Настройки → Устройства и службы → Добавить интеграцию → Relikt** и укажите адрес сервера и порт дополнения (по умолчанию 8765).

Вручную: скопируйте папку `custom_components/relikt` в `config/custom_components/` и перезапустите Home Assistant.

---

## English

Relikt turns your Home Assistant server into a storage node of your [Relikt](https://relikt.pro) cloud. Files stay at home, encrypted. Add this repository to the add-on store (add-on) and to HACS as a custom repository of type *Integration* (sensors for connection, free space and file count).
