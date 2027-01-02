<template>
  <!-- ui-profiles UIP3.2, UIP3.6 (UIP-D4, UIP-D9, UIP-D14): «Настройки → Профили». The list has the form of the projects' list. -->
  <div class="ui-profiles-section" data-settings-subsection="profiles">
    <div>
      <div class="gnaural-band-header gnaural-band-header--row row items-center no-wrap">
        <span>{{ t('settings.profilesTitle') }}</span>
        <q-space />
        <q-btn flat dense no-caps icon="save" :label="t('settings.profilesSaveCurrent')" data-ui-profiles="save" @click="form.saveCurrent" />
        <q-btn flat dense no-caps icon="upload_file" :label="t('settings.profilesImport')" data-ui-profiles="import" @click="importInput?.click()" />
        <input ref="importInput" type="file" accept="application/json,.json" class="hidden" @change="onImportPicked">
      </div>
      <div class="text-caption text-grey-7 gnaural-band-body ui-profiles-section__caption">{{ t('settings.profilesSubtitle') }}</div>
    </div>

    <q-banner v-if="copy?.state === 'unfinished'" dense rounded class="bg-amber-2 text-amber-10" data-ui-profiles="unfinished">
      {{ t('settings.profilesUnfinished', { name: copiedName }) }}
      <template #action>
        <q-btn flat dense no-caps :label="t('settings.profilesCarryOn')" @click="profileSwitch?.carryOn()" />
        <q-btn flat dense no-caps :label="t('settings.profilesReturn')" @click="profileSwitch?.goBack()" />
      </template>
    </q-banner>
    <q-banner v-if="form.listError.value !== null" dense rounded class="bg-red-1 text-red-10" data-ui-profiles="list-error">{{ form.listError.value }}</q-banner>
    <q-list v-else bordered separator class="rounded-borders ui-profiles-section__list">
      <q-item dense data-ui-profile-default>
        <q-item-section>
          <q-item-label>{{ hasDefault ? t('settings.profilesDefault') : t('settings.profilesOriginal') }}</q-item-label>
          <q-item-label caption>{{ defaultCaption }}</q-item-label>
        </q-item-section>
        <q-item-section side>
          <div class="row no-wrap items-center">
            <q-btn
              v-if="form.defaultState.value !== 'unreadable'" flat dense no-caps color="primary" :disable="!canApply"
              :label="t('settings.profilesApply')" data-ui-profile-action="apply" @click="applyProfile(null)"
            />
            <q-btn
              v-if="hasDefault" flat dense round size="sm" icon="save"
              :aria-label="t('settings.profilesSaveInto')" data-ui-profile-action="save" @click="form.saveInto(null)"
            >
              <app-tooltip>{{ t('settings.profilesSaveInto') }}</app-tooltip>
            </q-btn>
            <q-btn
              v-if="form.isDefaultOwn.value" flat dense round size="sm" icon="restore"
              :aria-label="t('settings.profilesFactory')" data-ui-profile-action="factory" @click="form.returnFactoryDefault"
            >
              <app-tooltip>{{ t('settings.profilesFactory') }}</app-tooltip>
            </q-btn>
            <q-btn
              v-if="form.defaultState.value === 'ready'" flat dense round size="sm" icon="download"
              :aria-label="t('settings.profilesExport')" data-ui-profile-action="export" @click="form.exportProfile(null)"
            >
              <app-tooltip>{{ t('settings.profilesExport') }}</app-tooltip>
            </q-btn>
          </div>
        </q-item-section>
      </q-item>
      <q-item v-for="profile in form.profiles.value" :key="profile.name" dense :data-ui-profile="profile.name">
        <q-item-section>
          <q-item-label class="ellipsis">{{ profile.name }}</q-item-label>
          <q-item-label caption :class="{ 'text-negative': profile.problem !== null }">
            {{ profile.problem === null ? t('settings.profilesSavedAt', { at: formatTime(profile.savedAt) }) : uiProfileProblemText(profile.problem, translate) }}
          </q-item-label>
        </q-item-section>
        <q-item-section side>
          <div class="row no-wrap items-center">
            <template v-if="profile.problem === null">
              <q-btn
                flat dense no-caps color="primary" :disable="!canApply" :label="t('settings.profilesApply')"
                data-ui-profile-action="apply" @click="applyProfile(profile.name)"
              />
              <q-btn flat dense round size="sm" icon="save" :aria-label="t('settings.profilesSaveInto')" data-ui-profile-action="save" @click="form.saveInto(profile.name)">
                <app-tooltip>{{ t('settings.profilesSaveInto') }}</app-tooltip>
              </q-btn>
              <q-btn flat dense round size="sm" icon="edit" :aria-label="t('settings.profilesRename')" data-ui-profile-action="rename" @click="form.rename(profile.name)">
                <app-tooltip>{{ t('settings.profilesRename') }}</app-tooltip>
              </q-btn>
              <q-btn flat dense round size="sm" icon="download" :aria-label="t('settings.profilesExport')" data-ui-profile-action="export" @click="form.exportProfile(profile.name)">
                <app-tooltip>{{ t('settings.profilesExport') }}</app-tooltip>
              </q-btn>
            </template>
            <q-btn flat dense round size="sm" icon="delete" color="negative" :aria-label="t('settings.profilesDelete')" data-ui-profile-action="delete" @click="form.remove(profile.name)">
              <app-tooltip>{{ t('settings.profilesDelete') }}</app-tooltip>
            </q-btn>
          </div>
        </q-item-section>
      </q-item>
    </q-list>
    <div v-if="copy?.state === 'finished'" class="row items-center no-wrap" data-ui-profiles="return">
      <q-btn flat dense no-caps icon="restore" :label="t('settings.profilesReturn')" @click="profileSwitch?.goBack()" />
      <div class="text-caption text-grey-7 q-ml-sm ellipsis">{{ t('settings.profilesReturnHint', { name: copiedName }) }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onMounted, ref } from 'vue'
import { useQuasar } from 'quasar'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'

import { UI_PROFILE_SWITCH_KEY } from '../ui-profiles/use-ui-profile-switch'
import { uiProfileNameProblem } from '../ui-profiles/ui-profile-name'
import { uiProfileProblemText, useUiProfilesForm } from '../ui-profiles/ui-profiles-form'
import { collectViewInForce } from '../ui-profiles/view-in-force'

const { t } = useI18n()
const $q = useQuasar()
const translate = (aKey: string, aParams?: Record<string, string>): string => t(aKey, aParams ?? {})
const importInput = ref<HTMLInputElement | null>(null)

const form = useUiProfilesForm({
  t: translate,
  askName: (aQuestion, aValue) => new Promise((aResolve) => {
    $q.dialog({
      title: aQuestion.title,
      ...(aQuestion.message === undefined ? {} : { message: aQuestion.message }),
      prompt: {
        model: aValue,
        type: 'text',
        label: t('settings.profilesName'),
        isValid: (aTyped: string) => uiProfileNameProblem(aTyped, translate) === null,
        rules: [(aTyped: string) => uiProfileNameProblem(aTyped, translate) ?? true],
        'data-testid': 'ui-profile-name',
      },
      ok: { label: aQuestion.ok, flat: true, 'data-testid': 'ui-profile-ok' },
      cancel: { label: t('audio.cancel'), flat: true },
    }).onOk((aTyped: string) => aResolve(aTyped.trim())).onDismiss(() => aResolve(null))
  }),
  confirm: (aQuestion, aIsLoss) => new Promise((aResolve) => {
    $q.dialog({
      title: aQuestion.title,
      message: aQuestion.message ?? '',
      ok: { label: aQuestion.ok, flat: true, 'data-testid': 'ui-profile-ok', ...(aIsLoss ? { color: 'negative' } : {}) },
      cancel: { label: t('audio.cancel'), flat: true },
    }).onOk(() => aResolve(true)).onDismiss(() => aResolve(false))
  }),
  tell: (aType, aMessage) => { $q.notify({ type: aType, message: aMessage }) },
  saveFile: (aFileName, aText) => {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([aText], { type: 'application/json' }))
    link.download = aFileName
    link.click()
    URL.revokeObjectURL(link.href)
  },
  collect: collectViewInForce,
})

const profileSwitch = inject(UI_PROFILE_SWITCH_KEY, null)
const copy = computed(() => profileSwitch?.copy.value ?? null)
const copiedName = computed(() => copy.value?.target.name ?? t('settings.profilesOriginal'))
// An application that was interrupted is answered first (UIP-D7).
const canApply = computed(() => profileSwitch !== null && copy.value?.state !== 'unfinished')

async function applyProfile(aName: string | null): Promise<void> {
  if (aName === null && form.defaultState.value === 'none') {
    await profileSwitch?.apply({ name: null, values: {} })
    return
  }
  const profile = await form.fetchToApply(aName)
  // The default one is called in the question as it is in the list: its file may bear the name of another profile.
  if (profile !== null) await profileSwitch?.apply(aName === null ? { ...profile, name: t('settings.profilesDefault') } : profile)
}

// A host without a default profile has the program's own view in its place (UIP-D9).
const hasDefault = computed(() => form.defaultState.value !== 'none')
const defaultCaption = computed(() => {
  if (form.defaultState.value === 'none') return t('settings.profilesOriginalHint')
  if (form.defaultState.value === 'unreadable') return t('settings.profilesProblemUnreadable')
  return form.isDefaultOwn.value ? t('settings.profilesDefaultOwnHint') : t('settings.profilesDefaultHint')
})

const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' })
function formatTime(aIso: string | null): string {
  const time = new Date(aIso ?? '')
  return Number.isNaN(time.getTime()) ? '—' : timeFormat.format(time)
}

async function onImportPicked(aEvent: Event): Promise<void> {
  const input = aEvent.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = '' // the same file may be picked again
  if (file !== undefined) await form.importFile(await file.text())
}

onMounted(() => {
  void form.load()
  void profileSwitch?.refresh()
})
</script>

<style scoped>
.ui-profiles-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ui-profiles-section__caption {
  margin-top: 4px;
}
</style>

<style src="../styles/band-header.css"></style>
