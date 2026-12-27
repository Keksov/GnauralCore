// noise-voice NV-D26: the properties of a VOICE that only one voice type has — for «Шум» its colour (NV-D1), what its
// movement changes (NV-D22) and whether each ear moves on its own (NV-D24). One list: the tag in the file, the values,
// the default, the labels. The model, the journal, the file, the XML hatch and the server all go by it, so a property
// cannot be forgotten in one of them. The fields of a POINT are the other table, voice-point-params.ts (NV-D13).
//
// Like those, the properties travel by PRESENCE (NV-D14): a voice of any other type has no such key at all, so files,
// journals and signatures without «Шум» keep every byte.
import { NOISE_TYPE_INDEX } from './voice-types'

export interface VoiceOwnValues {
  noiseColor?: string
  noiseFlowKind?: string
  noiseFlowEars?: string
}

export type VoiceOwnKey = keyof VoiceOwnValues

export interface VoiceOwnProp {
  /** The field of a voice — in the model, in the dump and in a journal step. */
  readonly key: VoiceOwnKey
  /** The tag inside `<voice>`. */
  readonly tag: string
  /** The one voice type that has the property. */
  readonly typeIndex: number
  /** What may stand in the tag, in the order a switch shows them. */
  readonly values: readonly string[]
  /** What the engine plays where the tag is absent or holds something else. */
  readonly defaultValue: string
  /** i18n: the name; the name of a value is `<labelKey>_<value>`. */
  readonly labelKey: string
}

export const VOICE_OWN_PROPS: readonly VoiceOwnProp[] = [
  {
    key: 'noiseColor',
    tag: 'mindwave_noise_color',
    typeIndex: NOISE_TYPE_INDEX,
    values: ['white', 'pink', 'brown'],
    defaultValue: 'pink',
    labelKey: 'audio.noiseColor',
  },
  {
    key: 'noiseFlowKind',
    tag: 'mindwave_noise_flow_kind',
    typeIndex: NOISE_TYPE_INDEX,
    values: ['loudness', 'brightness', 'both'],
    defaultValue: 'both',
    labelKey: 'audio.noiseFlowKind',
  },
  {
    key: 'noiseFlowEars',
    tag: 'mindwave_noise_flow_ears',
    typeIndex: NOISE_TYPE_INDEX,
    values: ['common', 'separate'],
    defaultValue: 'common',
    labelKey: 'audio.noiseFlowEars',
  },
]

type Values = Readonly<VoiceOwnValues>

/** The properties the voice has, as a fragment to spread; the keys in the order of the list. */
export function voiceOwnValues(aVoice: Values): VoiceOwnValues {
  const out: VoiceOwnValues = {}
  for (const { key } of VOICE_OWN_PROPS) {
    const value = aVoice[key]
    if (value !== undefined) out[key] = value
  }
  return out
}

/** What a new voice of this type gets. */
export function defaultVoiceOwnValues(aTypeIndex: number): VoiceOwnValues {
  const out: VoiceOwnValues = {}
  for (const prop of VOICE_OWN_PROPS) if (prop.typeIndex === aTypeIndex) out[prop.key] = prop.defaultValue
  return out
}

export function sameVoiceOwnValues(aLeft: Values, aRight: Values): boolean {
  return VOICE_OWN_PROPS.every(({ key }) => aLeft[key] === aRight[key])
}

/** A value read from a file: what the engine plays for it. */
export function readVoiceOwnValue(aProp: VoiceOwnProp, aText: string | undefined): string {
  const text = aText?.trim() ?? ''
  return aProp.values.includes(text) ? text : aProp.defaultValue
}

/**
 * A voice of this type has every property of the type, with a value the engine knows, and has no other type's. The
 * voice itself comes back when it already is so.
 */
export function settleVoiceOwnValues<T extends VoiceOwnValues & { readonly typeIndex: number }>(aVoice: T): T {
  const settled: VoiceOwnValues = {}
  for (const prop of VOICE_OWN_PROPS) {
    if (prop.typeIndex === aVoice.typeIndex) settled[prop.key] = readVoiceOwnValue(prop, aVoice[prop.key])
  }
  if (sameVoiceOwnValues(aVoice, settled)) return aVoice
  const next = { ...aVoice }
  for (const { key } of VOICE_OWN_PROPS) delete next[key]
  return Object.assign(next, settled)
}

/** One property a journal step changed: «Цвет шума: розовый → коричневый». */
export interface VoiceOwnChange {
  readonly voiceId: number
  readonly key: VoiceOwnKey
  /** `null` — the voice had no such property on that side. */
  readonly before: string | null
  readonly after: string | null
}

export function describeVoiceOwnChanges(aVoiceId: number, aBefore: Values, aAfter: Values): VoiceOwnChange[] {
  return VOICE_OWN_PROPS
    .filter(({ key }) => aBefore[key] !== aAfter[key])
    .map(({ key }) => ({ voiceId: aVoiceId, key, before: aBefore[key] ?? null, after: aAfter[key] ?? null }))
}

/** The line of the journal tooltip. `aT` — vue-i18n's `t`. */
export function voiceOwnChangeLine(aChange: VoiceOwnChange, aT: (aKey: string) => string): string {
  const { labelKey } = VOICE_OWN_PROPS.find(({ key }) => key === aChange.key)!
  const name = (aValue: string | null): string => (aValue === null ? '—' : aT(`${labelKey}_${aValue}`))
  return `${aT(labelKey)}: ${name(aChange.before)} → ${name(aChange.after)}`
}
