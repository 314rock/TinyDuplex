# Ліцензії компонентів

Власний код і документація TinyDuplex доступні за [Apache License 2.0](LICENSE). Сторонні компоненти зберігають свої ліцензії.

| Компонент | Версія | Ліцензія і джерело |
| --- | --- | --- |
| TinyASR runtime і `en-ru-uk` | `e034289132667fa8e87dd8d474a4dc59d447b2dc` | GPL-3.0-or-later. [Ліцензія](vendor/tinyasr/LICENSE) · [Архів вихідного коду WASM](vendor/tinyasr/source-e034289.zip) · [Репозиторій автора](https://github.com/dkaraush/tinyasr/tree/e034289132667fa8e87dd8d474a4dc59d447b2dc) |
| Silero VAD | ONNX з того ж коміту TinyASR, SHA-256 у `models/assets.json` | MIT. [Ліцензія](vendor/tinyasr/SILERO-LICENSE) · [Репозиторій](https://github.com/snakers4/silero-vad) |
| TinyTTS SDK | `17145251b0b1ed8c4daf0f3095798c281f759e63` | Apache-2.0. [Ліцензія](vendor/tinytts/LICENSE) · [Джерело SDK та інструкції збірки](https://github.com/314rock/tinytts/tree/17145251b0b1ed8c4daf0f3095798c281f759e63) |
| Supertonic 3 ST3 `small` | `8dd77ff5e6f4b57282f76c676cd70379b08f2fd5` | BigScience Open RAIL-M з умовами використання. [Ліцензія](vendor/tinytts/model-license.txt) · [Атрибуція і модифікації](vendor/tinytts/model-notice.txt) · [Модель](https://huggingface.co/Iam314rock/supertonic-3-st3/tree/8dd77ff5e6f4b57282f76c676cd70379b08f2fd5) |
| MaAI / VAP | Досліджено для режиму E | Код MaAI MIT. Окремі права на checkpoints і залежні енкодери перевіряються перед включенням конкретної моделі в збірку. [MaAI](https://github.com/MaAI-Kyoto/MaAI) · [VAP](https://github.com/ErikEkstedt/VoiceActivityProjection) |

## Поширення TinyASR у складі TinyDuplex

Програмна збірка TinyDuplex із TinyASR поширюється за GPL-3.0-or-later відповідно до GPLv3 §§ 5–6. Умови Apache-2.0 для власних файлів TinyDuplex і SDK TinyTTS зберігаються. При поширенні зберігайте тексти ліцензій та повідомлення про авторство. [GPLv3](vendor/tinyasr/LICENSE) · [Сумісність Apache 2.0 і GPLv3](https://www.apache.org/licenses/GPL-compatibility.html)

Локальний архів містить вихідні файли Rust, C-заголовок, Cargo-маніфести, обгортку WASM та скрипт збирання з точного upstream-коміту. Обидва WASM і опубліковані ваги `en-ru-uk.tzf.gz` збігаються з файлами цієї ревізії. Файли ваг доступні в каталозі [`models/asr`](models/asr). У репозиторії TinyDuplex також доступні код застосунку, ASR-воркер і засоби запуску. [Маніфест і SHA-256](models/assets.json)

При публікації вебзбірки надавайте поруч із WASM безоплатний доступ до архіву TinyASR та до вихідного дерева TinyDuplex тієї самої ревізії, з якої опубліковано збірку. TinyASR вказує YODAS v3 як основний навчальний корпус. Атрибуція окремих записів наведена у картці датасету. [TinyASR](https://raw.githubusercontent.com/dkaraush/tinyasr/e034289132667fa8e87dd8d474a4dc59d447b2dc/README.md) · [YODAS v3](https://huggingface.co/datasets/espnet/yodas3)

## Модель Supertonic 3

Supertone Inc. є автором оригінальної моделі та голосових пресетів. Профіль ST3 перетворює та квантує вихідну модель. Використання моделі й похідного профілю має відповідати § 5 та Додатку A BigScience Open RAIL-M. Поширюючи ваги, зберігайте повний текст ліцензії й повідомлення про модифікацію та передавайте обмеження використання одержувачам. Для згенерованих WAV застосовується положення про вихідні дані в § 6 ліцензії моделі. [Повний текст ліцензії](vendor/tinytts/model-license.txt) · [Повідомлення про модифікацію](vendor/tinytts/model-notice.txt) · [Картка моделі Supertone](https://huggingface.co/Supertone/supertonic-3)

TinyDuplex доповнює браузерний SDK TinyTTS мітками часу для першої фрази, окремого виклику синтезу та надходження PCM. Бінарні збірки WASM і ваги моделі збережено у вихідному вигляді.
