export const REACTIONS = {
  neutral_mhm: { text: 'М-м.', count: 5, overlap: true, label: 'Нейтральне «м-м»', criterion: 'A short neutral listening sound without agreement.' },
  attentive_uhu: { text: 'Угу.', count: 5, overlap: true, label: 'Уважне «угу»', criterion: 'A soft Ukrainian listening acknowledgment.' },
  acknowledgment: { text: 'Ага.', count: 4, label: 'Підтвердження «ага»', criterion: 'A brief sign that the information registered, when it would not imply agreement.' },
  soft_understanding: { text: 'Розумію.', count: 3, label: 'М’яке розуміння', criterion: 'A verbal sign of understanding when the context clearly supports it.' },
  active_listening: { text: 'Я слухаю.', count: 3, label: 'Активне слухання', criterion: 'A short verbal indication of attentive listening.' },
  invite_continue: { text: 'Продовжуй.', count: 3, label: 'Запрошення продовжити', criterion: 'A friendly invitation after a meaningful hesitation.' },
  gentle_reassurance: { text: 'Не поспішай.', count: 3, label: 'М’яке заспокоєння', criterion: 'A gentle invitation to take time without evaluating the user.' },
};
