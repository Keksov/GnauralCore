// F-0028 / CH-D1: массив высот каналов общих графиков индексируется КАНАЛОМ и никогда не
// укорачивается. Обрезка жила в watch-ах TracksPanel и убивала сохранённые высоты на транзиенте
// счётчика каналов: на старте окна анализа с сервера ещё нет, счётчик временно равен 1, и
// immediate-watch резал прочитанные из localStorage [170,110] до [170]; добор после прихода
// анализа лишь размножал уцелевшее. Лишняя запись (канал, которого сейчас нет) инертна — и
// разметка, и драг разделителя адресуются каналом, а не позицией в стопке.
//
// Чистая и без Vue, чтобы арифметика стереглась юнитом (подход PL-D9); watch-и TracksPanel только
// вызывают её.

// Возвращает ТОТ ЖЕ массив, когда добирать нечего (CH-D8): новый массив разбудил бы deep-watch
// и записал бы в localStorage то же самое — а на старте счётчик каналов временно равен 1.
export function syncChannelHeights(
  aCur: number[],
  aCount: number,
  aFallback: number,
  aClamp: (aValue: number) => number,
): number[] {
  if (aCur.length >= aCount) return aCur
  const base = aCur[0] ?? aFallback
  const next = [...aCur]
  while (next.length < aCount) next.push(aClamp(base))
  return next
}
