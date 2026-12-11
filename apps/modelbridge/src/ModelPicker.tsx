import { useState } from 'react'
import {
  pickerAppFor,
  type ModelPickerInput,
  type PickerApp,
  type ReasoningEffort,
} from '@modelbridge/runtime/contracts'
import { appModelKey, type AppModelChange } from '@modelbridge/runtime/picker'
import { apps } from './apps'
import type { AppStatus, PickerCandidate } from './types'
import { plural } from './format'
import type { Run } from './shared'

type Change = NonNullable<ModelPickerInput['changes']>[string]

function contextLabel(tokens: number | undefined) {
  if (!tokens) return '—'
  return tokens >= 1_000_000 ?
      `${Number((tokens / 1_000_000).toFixed(1))}M`
    : `${Math.round(tokens / 1_000)}k`
}

// The client-side model list for Codex, Hermes and every other app: one row
// per model, however many hosts serve it.
export function ModelPicker({
  status,
  busy,
  run,
}: {
  status: AppStatus
  busy: boolean
  run: Run
}) {
  const candidates = status.pickerCandidates
  if (!candidates.length) return null
  const shown = candidates.filter((item) => item.visible).length
  const fresh = candidates.filter((item) => item.isNew).length
  const update = (input: ModelPickerInput) =>
    void run(() => window.modelbridge.updateModelPicker(input))
  const change = (id: string, value: Change) =>
    update({ changes: { [id]: value } })
  const setAll = (visible: boolean) =>
    update({
      changes: Object.fromEntries(
        candidates.map((item) => [item.canonicalId, { visible }]),
      ),
    })
  const toggle = (item: PickerCandidate, visible: boolean) =>
    change(item.canonicalId, {
      visible: visible === item.defaultVisible ? null : visible,
    })
  return (
    <section>
      <div className="section-head">
        <h2>Model picker</h2>
        <div className="actions">
          <button disabled={busy} onClick={() => setAll(true)}>
            Show all
          </button>
          <button disabled={busy} onClick={() => setAll(false)}>
            Hide all
          </button>
          <button
            disabled={busy}
            title="Show the models GitHub Copilot lists in its own picker and clear your overrides."
            onClick={() => update({ reset: true })}
          >
            Copilot defaults
          </button>
        </div>
      </div>
      <p className="muted">
        {plural(shown, 'model')} of {candidates.length} appear in Codex, Hermes
        and your other apps, once each no matter how many hosts serve them.
        Hidden models stay callable by ID. Extended context adds a second,
        full-context entry you can switch to mid-chat with /model.
      </p>
      {fresh > 0 && (
        <p className="notice" role="status">
          {plural(fresh, 'new model')} arrived from your hosts.{' '}
          <button disabled={busy} onClick={() => update({})}>
            Dismiss
          </button>
        </p>
      )}
      <div className="table">
        <table>
          <thead>
            <tr>
              <th>Show</th>
              <th>Model</th>
              <th>Context</th>
              <th>Default effort</th>
              <th>Host</th>
            </tr>
          </thead>
          <tbody>
            {candidates.map((item) => (
              <tr key={item.canonicalId}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`Show ${item.name}`}
                    disabled={busy}
                    checked={item.visible}
                    onChange={(event) => toggle(item, event.target.checked)}
                  />
                </td>
                <td>
                  {item.name}{' '}
                  {item.isNew && <span className="badge info">New</span>}
                  <div className="muted">
                    <code>{item.canonicalId}</code>
                  </div>
                </td>
                <td>
                  {item.supportsExtendedContext ?
                    <label className="checkbox inline">
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={item.extendedContext}
                        onChange={(event) =>
                          change(item.canonicalId, {
                            extendedContext: event.target.checked || null,
                          })
                        }
                      />
                      256k + {contextLabel(item.contextWindow)}
                    </label>
                  : contextLabel(item.contextWindow)}
                </td>
                <td>
                  {item.reasoningEfforts.length ?
                    <select
                      aria-label={`Default effort for ${item.name}`}
                      disabled={busy}
                      value={item.effort ?? ''}
                      onChange={(event) =>
                        change(item.canonicalId, {
                          effort:
                            (event.target.value as ReasoningEffort) || null,
                        })
                      }
                    >
                      <option value="">App default</option>
                      {item.reasoningEfforts.map((effort) => (
                        <option key={effort} value={effort}>
                          {effort}
                        </option>
                      ))}
                    </select>
                  : '—'}
                </td>
                <td>
                  {item.hosts.length >= 2 ?
                    <select
                      aria-label={`Host for ${item.name}`}
                      disabled={busy}
                      value={item.pinnedSourceId ?? ''}
                      onChange={(event) =>
                        change(item.canonicalId, {
                          pinnedSourceId: event.target.value || null,
                        })
                      }
                    >
                      <option value="">
                        Pool ({plural(item.hosts.length, 'host')}, failover)
                      </option>
                      {item.hosts.map((hostItem) => (
                        <option
                          key={hostItem.sourceId}
                          value={hostItem.sourceId}
                        >
                          {hostItem.sourceLabel} only
                        </option>
                      ))}
                    </select>
                  : item.sourceLabel}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <AppModels status={status} busy={busy} update={update} />
    </section>
  )
}

const contextLimits = [128_000, 200_000, 256_000, 400_000, 1_000_000]

// Narrows what one app lists; the main table above decides the full set.
function AppModels({
  status,
  busy,
  update,
}: {
  status: AppStatus
  busy: boolean
  update: (input: ModelPickerInput) => void
}) {
  const choices = apps.filter((item) => pickerAppFor(item.id) === item.id)
  const [appId, setAppId] = useState<PickerApp>('codex')
  const all = status.appModels
  if (!all.length) return null
  const saved = status.picker.apps?.[appId]
  const selected = new Set(saved?.models ?? all.map(appModelKey))
  const listed = status.appModelsFor[appId]?.length ?? all.length
  const save = (change: AppModelChange) => update({ apps: { [appId]: change } })
  const toggle = (key: string, on: boolean) => {
    const keys = all
      .map(appModelKey)
      .filter((item) => (item === key ? on : selected.has(item)))
    save({ models: keys.length === all.length ? null : keys })
  }
  return (
    <>
      <div className="section-head">
        <h3>Per-app models</h3>
        <label className="app-picker">
          App
          <select
            value={appId}
            onChange={(event) => setAppId(event.target.value as PickerApp)}
          >
            {choices.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="muted">
        {plural(listed, 'model')} of {all.length} appear in this app. A context
        limit makes the app compact its conversation sooner. Configured apps
        update on their own.
      </p>
      <label>
        Context limit{' '}
        <select
          aria-label="Context limit"
          disabled={busy}
          value={saved?.contextLimit ?? ''}
          onChange={(event) =>
            save({ contextLimit: Number(event.target.value) || null })
          }
        >
          <option value="">Model default</option>
          {contextLimits.map((limit) => (
            <option key={limit} value={limit}>
              {contextLabel(limit)}
            </option>
          ))}
        </select>
      </label>
      <ul className="checklist">
        {all.map((model) => {
          const key = appModelKey(model)
          return (
            <li key={key}>
              <label className="checkbox">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={selected.has(key)}
                  onChange={(event) => toggle(key, event.target.checked)}
                />
                {model.name ?? model.id} <code>{key}</code>
              </label>
            </li>
          )
        })}
      </ul>
    </>
  )
}
