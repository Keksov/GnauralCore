/** GRL2.4: `GET`/`PUT /api/ui-diag` — the detailed trail of an installed program, written only on request. */
export interface DetailedTrailState {
  /** Off until the user asks for it; `false` — a workspace, where it is always written and has no switch. */
  readonly onRequest: boolean
  readonly recording: boolean
  /** The file to send with a bug report, a full path on the server's machine. */
  readonly path: string
}
