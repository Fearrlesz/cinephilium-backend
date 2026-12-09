# Шрифты для OG-картинок

Satori не умеет woff2 и не читает системные шрифты — поэтому TTF лежат в
репозитории и грузятся с диска при каждом рендере (кэш в
`src/services/og/fonts.js` держит разобранные буферы в памяти).

| Файл | Начертание | Где используется |
| --- | --- | --- |
| InstrumentSerif-Regular.ttf | 400 | латинские заголовки, вордмарк «cinephilium» |
| InstrumentSerif-Italic.ttf | 400 italic | вордмарк в футере карточки |
| Inter-Regular.ttf | 400 | описания, метаданные, подписи |
| Inter-SemiBold.ttf | 600 | подписи «оценка автора» |
| Inter-Bold.ttf | 700 | крупная оценка |

Почему два семейства: Instrument Serif — акцидентный шрифт бренда, но в нём
нет кириллицы (проверено: 377 глифов, «Ж» отсутствует). Русские названия
фильмов рисуются Inter — выбор автоматический, по
`/[\u0400-\u04FF]/` в `src/services/og/theme.js`.

Источник: github.com/google/fonts (каталоги `ofl/instrumentserif`, `ofl/inter`).
Лицензия — SIL Open Font License 1.1, тексты рядом: `OFL-InstrumentSerif.txt`,
`OFL-Inter.txt`. Шрифты включены в репозиторий, потому что бэкенд рендерит
картинки на сервере и не может рассчитывать на шрифты хоста.

Обновление: заменить файл, поднять `CARD_VERSION` в
`src/services/og/filmCard.js` и `src/services/og/reviewCard.js` — иначе кэш
отдаст картинки, нарисованные старыми шрифтами.
