import { contextBridge, ipcRenderer } from 'electron'
import type { ModelBridgeAPI } from '../src/types'

const api: ModelBridgeAPI = {
  status: () => ipcRenderer.invoke('modelbridge:status'),
  setRole: (role) => ipcRenderer.invoke('modelbridge:set-role', role),
  setClientName: (name) =>
    ipcRenderer.invoke('modelbridge:set-client-name', name),
  usage: (range) => ipcRenderer.invoke('modelbridge:usage', range),
  setPremiumLimits: (limits) =>
    ipcRenderer.invoke('modelbridge:premium-limits', limits),
  clearUsage: () => ipcRenderer.invoke('modelbridge:usage-clear'),
  copilotQuota: (refresh) =>
    ipcRenderer.invoke('modelbridge:copilot-quota', refresh),
  addSource: (input) => ipcRenderer.invoke('modelbridge:add-source', input),
  updateSource: (input) =>
    ipcRenderer.invoke('modelbridge:update-source', input),
  removeSource: (sourceId) =>
    ipcRenderer.invoke('modelbridge:remove-source', sourceId),
  setSourceEnabled: (sourceId, enabled) =>
    ipcRenderer.invoke('modelbridge:set-source-enabled', {
      sourceId,
      enabled,
    }),
  reorderSources: (sourceIds) =>
    ipcRenderer.invoke('modelbridge:reorder-sources', {
      orderedIds: sourceIds,
    }),
  shareSource: (sourceId, shared, sharedModelIds) =>
    ipcRenderer.invoke('modelbridge:share-source', {
      sourceId,
      shared,
      sharedModelIds,
    }),
  setWebSearchModel: (sourceId, modelId) =>
    ipcRenderer.invoke('modelbridge:web-search-model', { sourceId, modelId }),
  localKey: () => ipcRenderer.invoke('modelbridge:local-key'),
  remoteKey: () => ipcRenderer.invoke('modelbridge:remote-key'),
  loginTunnel: (provider) =>
    ipcRenderer.invoke('modelbridge:tunnel-login', provider),
  checkTunnelLogin: () => ipcRenderer.invoke('modelbridge:tunnel-check-login'),
  startSharing: () => ipcRenderer.invoke('modelbridge:sharing-start'),
  stopSharing: () => ipcRenderer.invoke('modelbridge:sharing-stop'),
  checkTunnel: () => ipcRenderer.invoke('modelbridge:tunnel-check'),
  setTunnelHealth: (settings) =>
    ipcRenderer.invoke('modelbridge:tunnel-settings', settings),
  loginCopilot: (label, shared) =>
    ipcRenderer.invoke('modelbridge:copilot-login', { label, shared }),
  cancelCopilotLogin: () => ipcRenderer.invoke('modelbridge:copilot-cancel'),
  refreshSource: (sourceId) =>
    ipcRenderer.invoke('modelbridge:refresh-source', sourceId),
  refreshAllSources: () =>
    ipcRenderer.invoke('modelbridge:refresh-all-sources'),
  codexStatus: () => ipcRenderer.invoke('modelbridge:codex-status'),
  discoverClaude: () => ipcRenderer.invoke('modelbridge:claude-discover'),
  selectClaude: () => ipcRenderer.invoke('modelbridge:claude-select'),
  selectClaudePath: (executable) =>
    ipcRenderer.invoke('modelbridge:claude-select-path', executable),
  discoverVsCode: () => ipcRenderer.invoke('modelbridge:vscode-discover'),
  selectVsCode: () => ipcRenderer.invoke('modelbridge:vscode-select'),
  selectVsCodePath: (executable) =>
    ipcRenderer.invoke('modelbridge:vscode-select-path', executable),
  discoverCodex: () => ipcRenderer.invoke('modelbridge:codex-discover'),
  selectCodex: () => ipcRenderer.invoke('modelbridge:codex-select'),
  previewCodex: (label, modelId) =>
    ipcRenderer.invoke('modelbridge:codex-preview', { label, modelId }),
  previewCodexRevision: (id) =>
    ipcRenderer.invoke('modelbridge:codex-revision', id),
  previewCodexRestore: () => ipcRenderer.invoke('modelbridge:codex-restore'),
  applyCodex: (id) => ipcRenderer.invoke('modelbridge:codex-apply', id),
  reconcileCodex: () => ipcRenderer.invoke('modelbridge:codex-reconcile'),
  openLogin: (url) => ipcRenderer.invoke('modelbridge:open-login', url),
  playgroundSend: (request) =>
    ipcRenderer.invoke('modelbridge:playground-send', request),
  playgroundCancel: (id) =>
    ipcRenderer.invoke('modelbridge:playground-cancel', id),
  onPlaygroundChunk: (listener) => {
    const receive = (_event: unknown, chunk: { id: string; text: string }) =>
      listener(chunk)
    ipcRenderer.on('modelbridge:playground-chunk', receive)
    return () => {
      ipcRenderer.removeListener('modelbridge:playground-chunk', receive)
    }
  },
  copyText: (text) => ipcRenderer.invoke('modelbridge:copy-text', text),
  copyKey: (remote) => ipcRenderer.invoke('modelbridge:copy-key', remote),
  appConfigStatus: (app) =>
    ipcRenderer.invoke('modelbridge:app-config-status', app),
  appRestoreTargets: () =>
    ipcRenderer.invoke('modelbridge:app-restore-targets'),
  previewAppConfig: (app, modelId) =>
    ipcRenderer.invoke('modelbridge:app-config-preview', { app, modelId }),
  previewAppRestore: (app) =>
    ipcRenderer.invoke('modelbridge:app-config-restore', app),
  applyAppConfig: (id) =>
    ipcRenderer.invoke('modelbridge:app-config-apply', id),
  updateModelPicker: (input) =>
    ipcRenderer.invoke('modelbridge:model-picker', input),
  checkForUpdate: () => ipcRenderer.invoke('modelbridge:update-check'),
  installUpdate: () => ipcRenderer.invoke('modelbridge:update-install'),
  openRelease: () => ipcRenderer.invoke('modelbridge:open-release'),
  chooseDataFolder: () => ipcRenderer.invoke('modelbridge:data-choose'),
  moveDataFolder: (target) =>
    ipcRenderer.invoke('modelbridge:data-move', target),
  openDataFolder: () => ipcRenderer.invoke('modelbridge:data-open'),
}
contextBridge.exposeInMainWorld('modelbridge', api)
