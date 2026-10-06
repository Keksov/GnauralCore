import en from './en.json'
import ru from './ru.json'

export default { en, ru }

/** Переводчик приложения в той форме, в какой его получают чистые правила текста и признаки на экране
 *  (`$t` из plugin.ts, `t` из useI18n — через обёртку). Один тип на всех (QF9). */
export type UiTranslate = (aKey: string, aParams?: Record<string, string>) => string