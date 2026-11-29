# Ліцензії компонентів

| Компонент | Версія | Ліцензія і джерело |
| --- | --- | --- |
| TinyASR runtime і `en-ru-uk` | `e034289132667fa8e87dd8d474a4dc59d447b2dc` | GPL-3.0-or-later за README проєкту. [Ліцензія](vendor/tinyasr/LICENSE) · [Відповідний вихідний код](https://github.com/dkaraush/tinyasr/tree/e034289132667fa8e87dd8d474a4dc59d447b2dc) |
| Silero VAD | ONNX з того ж коміту TinyASR, SHA-256 у `models/assets.json` | MIT. [Ліцензія](vendor/tinyasr/SILERO-LICENSE) · [Репозиторій](https://github.com/snakers4/silero-vad) |
| TinyTTS SDK | `17145251b0b1ed8c4daf0f3095798c281f759e63` | Apache-2.0. [Ліцензія](vendor/tinytts/LICENSE) · [Джерело SDK та інструкції збірки](https://github.com/314rock/tinytts/tree/17145251b0b1ed8c4daf0f3095798c281f759e63) |
| Supertonic 3 ST3 `small` | `8dd77ff5e6f4b57282f76c676cd70379b08f2fd5` | BigScience Open RAIL-M з умовами використання. [Ліцензія](vendor/tinytts/model-license.txt) · [Атрибуція і модифікації](vendor/tinytts/model-notice.txt) · [Модель](https://huggingface.co/Iam314rock/supertonic-3-st3/tree/8dd77ff5e6f4b57282f76c676cd70379b08f2fd5) |
| MaAI / VAP | Досліджено для режиму E | Код MaAI MIT. Окремі права на checkpoints і залежні енкодери перевіряються перед включенням конкретної моделі в збірку. [MaAI](https://github.com/MaAI-Kyoto/MaAI) · [VAP](https://github.com/ErikEkstedt/VoiceActivityProjection) |

При поширенні цього застосунку разом із GPL WASM і вагами TinyASR врахуйте GPLv3 §5–6. Надайте відповідний вихідний код отримувачам, включно з точним вихідним деревом і засобами збирання, збережіть повідомлення про ліцензії. Автор TinyASR явно просить відкривати вихідний код застосунку при поширенні з його бібліотекою або моделями. Документація та вихідний код цього експерименту містяться в робочій копії. Для публічного релізу визначте ліцензування застосунку й перевірте умови поширення всього пакета. [TinyASR](https://github.com/dkaraush/tinyasr/tree/e034289132667fa8e87dd8d474a4dc59d447b2dc#license) · [GPLv3](https://www.gnu.org/licenses/gpl-3.0.html)

TinyDuplex доповнює браузерний SDK TinyTTS мітками часу для першої фрази, окремого виклику синтезу та надходження PCM. Бінарні збірки WASM і ваги моделі збережено у вихідному вигляді.
