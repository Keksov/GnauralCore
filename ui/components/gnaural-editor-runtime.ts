// track-editor TE5.4: this module outlived the general XML editor deleted in phase A, and is now the
// runtime of the PER-VOICE XML hatch. Loaded dynamically (CodeMirror is heavy and only this one panel
// needs it), it hands back the pieces the hatch asks for: basicSetup brings the line numbers the owner
// asked for, lang-xml the syntax highlighting, and @codemirror/lint the marker column beside them.
import { EditorState, type Extension } from '@codemirror/state'
import { Decoration, EditorView, MatchDecorator, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import { xml } from '@codemirror/lang-xml'
import { lintGutter, setDiagnostics, type Diagnostic } from '@codemirror/lint'
import { oneDark } from '@codemirror/theme-one-dark'
import { basicSetup } from 'codemirror'

const DESCRIPTION_TAG_REGEXP = /<description(?:\s[^>]*)?>|<\/description>/g

const descriptionTagDecorator = new MatchDecorator({
  regexp: DESCRIPTION_TAG_REGEXP,
  decoration: () => Decoration.mark({ class: 'gnaural-editor-panel__description-tag' }),
})

const descriptionTagHighlight: Extension = ViewPlugin.fromClass(class {
  public decorations

  public constructor(view: EditorView) {
    this.decorations = descriptionTagDecorator.createDeco(view)
  }

  public update(update: ViewUpdate): void {
    this.decorations = descriptionTagDecorator.updateDeco(update, this.decorations)
  }
}, {
  decorations: (value) => value.decorations,
})

export type { Diagnostic }

export interface GnauralEditorRuntime {
  readonly EditorState: typeof EditorState
  readonly EditorView: typeof EditorView
  readonly basicSetup: typeof basicSetup
  readonly xml: typeof xml
  readonly oneDark: typeof oneDark
  readonly descriptionTagHighlight: Extension
  /** TE5.4: the gutter that shows the marker, and the call that puts diagnostics in it. */
  readonly lintGutter: typeof lintGutter
  readonly setDiagnostics: typeof setDiagnostics
}

export function createGnauralEditorRuntime(): GnauralEditorRuntime {
  return {
    EditorState,
    EditorView,
    basicSetup,
    xml,
    oneDark,
    descriptionTagHighlight,
    lintGutter,
    setDiagnostics,
  }
}