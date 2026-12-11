import { useState } from 'react'
import { POOL_SOURCE_ID, type Role } from '@modelbridge/runtime/contracts'
import type { AppStatus } from './types'
import { plural } from './format'
import { sharedModelIds, type Run } from './shared'
import { SourceCard, useCodexModel } from './SourceCard'
import { SourceSharing } from './SourceSharing'
import { WebSearchModel } from './WebSearchModel'
import { ModelPicker } from './ModelPicker'

function refreshSummary(
  beforeIds: Set<string>,
  after: AppStatus,
  host: boolean,
): string {
  const afterIds = new Set(after.models.map((model) => model.id))
  const added = [...afterIds].filter((id) => !beforeIds.has(id)).length
  const removed = [...beforeIds].filter((id) => !afterIds.has(id)).length
  const failed = after.sources.filter(
    (source) => after.sourceHealth[source.id]?.ok === false,
  ).length
  const parts: string[] = []
  if (added > 0) parts.push(`${added} added`)
  if (removed > 0) parts.push(`${removed} removed`)
  if (parts.length > 0)
    return `Models refreshed: ${parts.join(', ')}.${failed > 0 ? ` ${plural(failed, 'source')} unreachable.` : ''}`
  if (failed > 0)
    return `Could not reach ${plural(failed, 'source')}. Check ${host ? 'Sources above' : 'the Hosts tab'} for details.`
  return `Models are up to date (${plural(afterIds.size, 'model')}).`
}

export function ModelsPanel({
  status,
  role,
  busy,
  run,
  onSetUp,
}: {
  status: AppStatus
  role: Role
  busy: boolean
  run: Run
  onSetUp: () => void
}) {
  const [refreshNote, setRefreshNote] = useState('')
  const shared = sharedModelIds(status)
  const host = role === 'host'
  const codexModel = useCodexModel(status)
  const moveSource = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= status.sources.length) return
    const next = status.sources.map((source) => source.id)
    ;[next[index], next[target]] = [next[target], next[index]]
    void run(() => window.modelbridge.reorderSources(next))
  }
  const refreshAll = () => {
    const beforeIds = new Set(status.models.map((model) => model.id))
    let nextStatus: AppStatus | null = null
    setRefreshNote('')
    void run(async () => {
      const result = await window.modelbridge.refreshAllSources()
      if (result.ok) nextStatus = result.value
      return result
    }).then((ok) => {
      if (ok && nextStatus)
        setRefreshNote(refreshSummary(beforeIds, nextStatus, host))
    })
  }
  return (
    <>
      <section>
        <h2>Sources</h2>
        <p className="muted">
          {host ?
            "Choose all models or a specific selection for each shared source. Clients can discover and call only the models allowed here, even if they know another model's ID."
          : `Models discovered from ${plural(status.sources.length, 'connected source')}. Check, edit or remove hosts on the Hosts tab.`
          }
        </p>
        {!status.sources.length ?
          <div className="actions">
            <span>No sources yet.</span>
            <button className="primary" onClick={onSetUp}>
              {host ? 'Open host setup' : 'Connect a host'}
            </button>
          </div>
        : !host ?
          <div className="actions">
            <button onClick={onSetUp}>Manage hosts</button>
          </div>
        : <div className="source-cards">
            {status.sources.map((source, index) => (
              <SourceCard
                key={source.id}
                source={source}
                status={status}
                codexModel={codexModel}
                busy={busy}
                run={run}
                showEnableToggle
                priority={status.sources.length >= 2 ? index + 1 : undefined}
                canMoveUp={index > 0}
                canMoveDown={index < status.sources.length - 1}
                onMoveUp={
                  status.sources.length >= 2 ?
                    () => moveSource(index, -1)
                  : undefined
                }
                onMoveDown={
                  status.sources.length >= 2 ?
                    () => moveSource(index, 1)
                  : undefined
                }
              >
                <div className="source">
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={source.shared}
                      onChange={(event) =>
                        void run(() =>
                          window.modelbridge.shareSource(
                            source.id,
                            event.target.checked,
                          ),
                        )
                      }
                    />
                    Share remotely
                  </label>
                  <SourceSharing
                    source={source}
                    busy={busy}
                    onChange={(modelIds) =>
                      void run(() =>
                        window.modelbridge.shareSource(
                          source.id,
                          source.shared,
                          modelIds,
                        ),
                      )
                    }
                  />
                  {source.kind === 'copilot' && (
                    <WebSearchModel
                      source={source}
                      busy={busy}
                      onChange={(modelId) =>
                        void run(() =>
                          window.modelbridge.setWebSearchModel(
                            source.id,
                            modelId,
                          ),
                        )
                      }
                    />
                  )}
                </div>
              </SourceCard>
            ))}
          </div>
        }
      </section>
      {!!status.sources.length && (
        <ModelPicker status={status} busy={busy} run={run} />
      )}
      {!!status.sources.length && (
        <section>
          <div className="section-head">
            <h2>Models</h2>
            <button className="primary" disabled={busy} onClick={refreshAll}>
              {busy ? 'Refreshing…' : 'Refresh models'}
            </button>
          </div>
          {refreshNote && (
            <p className="notice" role="status">
              {refreshNote}
            </p>
          )}
          {!status.models.length ?
            <p className="muted">
              No models are available from your current sources yet.
            </p>
          : <div className="table">
              <table>
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>Source</th>
                    <th>Native protocol</th>
                    {host && <th>Remote client access</th>}
                    <th>Qualified model ID</th>
                  </tr>
                </thead>
                <tbody>
                  {status.models.map((model) => (
                    <tr key={model.id}>
                      <td>{model.name}</td>
                      <td>
                        {(
                          model.sourceId === POOL_SOURCE_ID
                          && model.poolSourceIds?.length
                        ) ?
                          `${model.sourceLabel} (${plural(model.poolSourceIds.length, 'active host')})`
                        : model.sourceLabel}
                      </td>
                      <td>
                        {(
                          model.upstreamProtocol
                          && model.upstreamProtocol !== model.protocol
                        ) ?
                          `${model.protocol} via ${model.upstreamProtocol}`
                        : model.protocol}
                      </td>
                      {host && (
                        <td>{shared.has(model.id) ? 'Shared' : 'Private'}</td>
                      )}
                      <td>
                        <code>{model.id}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          }
        </section>
      )}
    </>
  )
}
