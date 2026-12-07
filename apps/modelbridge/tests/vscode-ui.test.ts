import { expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SourceService } from '@modelbridge/runtime'
import { AppState } from '../electron/state'

function createFakeVsCode(
  root: string,
  exeName: string,
  applicationName: string,
  commitDir?: string,
) {
  const exe = path.join(root, exeName)
  const appRoot =
    commitDir ?
      path.join(root, commitDir, 'resources', 'app')
    : path.join(root, 'resources', 'app')
  fs.mkdirSync(path.join(appRoot, 'out'), { recursive: true })
  fs.writeFileSync(exe, '')
  fs.writeFileSync(
    path.join(appRoot, 'product.json'),
    JSON.stringify({ applicationName, nameLong: applicationName }),
  )
  fs.writeFileSync(path.join(appRoot, 'out', 'cli.js'), '')
  return exe
}

test.skipIf(
  process.platform !== 'win32' || !process.env.MODELBRIDGE_TEST_ELECTRON,
)(
  'VS Code desktop discovery, edition switching, preview, verified apply and restore use only an isolated profile',
  async () => {
    const electron = process.env.MODELBRIDGE_TEST_ELECTRON
    if (!electron) throw new Error('Set MODELBRIDGE_TEST_ELECTRON.')
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-vscode-ui-'))
    const profile = path.join(directory, 'profile')
    const localAppData = path.join(directory, 'AppData', 'Local')
    const appData = path.join(directory, 'AppData', 'Roaming')
    const stableExe = createFakeVsCode(
      path.join(localAppData, 'Programs', 'Microsoft VS Code'),
      'Code.exe',
      'code',
      'fd90a6deb0',
    )
    const insidersExe = createFakeVsCode(
      path.join(localAppData, 'Programs', 'Microsoft VS Code Insiders'),
      'Code - Insiders.exe',
      'code-insiders',
    )
    const stableSettings = path.join(
      appData,
      'Code',
      'User',
      'chatLanguageModels.json',
    )
    const insidersSettings = path.join(
      appData,
      'Code - Insiders',
      'User',
      'chatLanguageModels.json',
    )
    fs.mkdirSync(path.dirname(stableSettings), { recursive: true })
    fs.writeFileSync(
      stableSettings,
      JSON.stringify(
        [
          {
            name: 'Existing Provider',
            vendor: 'customendpoint',
            apiKey: 'sk-existing-secret',
            models: [
              {
                id: 'other/model',
                name: 'Other',
                url: 'https://example.invalid/v1/chat/completions',
              },
            ],
          },
        ],
        null,
        2,
      ),
    )
    const provider = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () =>
        Response.json({
          data: [
            {
              id: 'gpt-5.4',
              name: 'GPT-5.4',
              modelbridge: {
                protocol: 'responses',
                contextWindow: 1_000_000,
                maxOutputTokens: 64_000,
              },
            },
          ],
        }),
    })
    try {
      const state = AppState.open(profile)
      const service = new SourceService([], state.vault, (sources) =>
        state.save({ ...state.value, sources, role: 'client' }),
      )
      await service.add({
        label: 'Synthetic Responses',
        kind: 'api',
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        protocol: 'responses',
        apiKey: 'synthetic-provider',
        shared: false,
      })
      fs.writeFileSync(
        path.join(directory, 'package.json'),
        JSON.stringify({
          name: 'vscode-ui-fixture',
          main: 'fixture.cjs',
        }),
      )
      fs.writeFileSync(
        path.join(directory, 'fixture.cjs'),
        `
        const { app, dialog } = require('electron')
        const fs = require('node:fs')
        const cp = require('node:child_process')
        const { EventEmitter } = require('node:events')
        let vscodeWorks = true
        let selectionCancelled = false
        const [homeDir, main, appPath, stableExe, insidersExe, stableSettings, insidersSettings] = ${JSON.stringify(
          [
            directory,
            path.resolve('out/main/index.js'),
            process.cwd(),
            stableExe,
            insidersExe,
            stableSettings,
            insidersSettings,
          ],
        )}
        require('node:os').homedir = () => homeDir
        cp.execFile = (file, args, options, callback) => {
          if ((file === stableExe || file === insidersExe) && args.includes('--version')) {
            setImmediate(() => vscodeWorks
              ? callback(null, file === insidersExe ? '1.150.0-insider\\nabc\\nx64\\n' : '1.149.0\\nfd90a6deb0\\nx64\\n', '')
              : callback(new Error('Synthetic VS Code disappeared.')))
            return new EventEmitter()
          }
          setImmediate(() => callback(new Error('No external services in this isolated fixture.')))
          return new EventEmitter()
        }
        cp.execFile[require('node:util').promisify.custom] = (file, args, options) =>
          new Promise((resolve, reject) => cp.execFile(file, args, options,
            (error, stdout, stderr) => error ? reject(error) : resolve({stdout, stderr})))
        dialog.showOpenDialog = async () => ({ canceled: selectionCancelled, filePaths: selectionCancelled ? [] : [stableExe] })
        dialog.showErrorBox = (_title, message) => { throw new Error(message) }
        app.disableHardwareAcceleration()
        app.setAppPath(appPath)
        const loaded = new Promise(resolve => app.on('browser-window-created', (_event, window) => {
          window.hide()
          window.webContents.once('did-finish-load', () => resolve(window))
        }))
        require(main)
        loaded.then(async window => {
          const read = expression => window.webContents.executeJavaScript(expression)
          const wait = async expression => {
            const deadline = Date.now() + 15000
            while (!await read(expression)) {
              if (Date.now() > deadline) throw new Error('VS Code UI timed out: ' + expression)
              await new Promise(resolve => setTimeout(resolve, 50))
            }
          }
          const click = label => read(\`(() => {
            const button = [...document.querySelectorAll('.apps button')].find(item => item.textContent.trim() === \${JSON.stringify(label)})
            if (!button || button.disabled) throw new Error('Button unavailable: ' + \${JSON.stringify(label)})
            button.click()
          })()\`)
          await wait('!!document.querySelector("#tab-apps")')
          await read('document.querySelector("#tab-apps").click()')
          await read(\`(() => { const picker = document.querySelector(".app-picker select"); picker.value = "vscode"; picker.dispatchEvent(new Event("change", { bubbles: true })); })()\`)
          await wait('!!document.querySelector(".vscode-installation")')
          await wait('!document.querySelector(".vscode-installation").disabled')
          await wait('document.querySelector(".vscode-installation select").value === ' + JSON.stringify(stableExe))
          await wait('document.querySelector(".apps").textContent.includes(' + JSON.stringify(stableSettings) + ')')
          if (await read('document.querySelector(".vscode-installation").textContent.includes("Could not verify")'))
            throw new Error('Isolated VS Code discovery leaked a host installation warning.')

          // Switch to Insiders and verify Settings file updates to Code - Insiders.
          await read(\`(() => {
            const picker = document.querySelector(".vscode-installation select")
            picker.value = \${JSON.stringify(insidersExe)}
            picker.dispatchEvent(new Event("change", { bubbles: true }))
          })()\`)
          await wait('!document.querySelector(".vscode-installation").disabled')
          await wait('document.querySelector(".apps").textContent.includes(' + JSON.stringify(insidersSettings) + ')')

          // Test cancel and manual selection back to Stable.
          selectionCancelled = true
          await click('Select executable')
          await wait('document.querySelector(".vscode-installation")?.textContent.includes("cancelled")')
          selectionCancelled = false
          await click('Select executable')
          await wait('document.querySelector(".vscode-installation select").value === ' + JSON.stringify(stableExe))
          await wait('document.querySelector(".apps").textContent.includes(' + JSON.stringify(stableSettings) + ')')

          // Preview does not write and masks secrets.
          await click('Preview changes')
          await wait('!!document.querySelector(".apps .config-diff")')
          const diffText = await read('document.querySelector(".apps .config-diff").textContent')
          if (diffText.includes('sk-existing-secret')) throw new Error('Preview leaked existing provider secret.')
          if (JSON.parse(fs.readFileSync(stableSettings, 'utf8')).length !== 1) throw new Error('Preview modified VS Code settings.')

          // Apply re-verifies VS Code installation before writing.
          vscodeWorks = false
          await click('Apply')
          await wait('document.querySelector(".apps")?.textContent.includes("no longer usable")')
          if (JSON.parse(fs.readFileSync(stableSettings, 'utf8')).length !== 1) throw new Error('Failed verification wrote VS Code settings.')
          vscodeWorks = true
          await click('Cancel')
          await click('Recheck')
          await wait('!document.querySelector(".vscode-installation").disabled')
          await click('Preview changes')
          await wait('!!document.querySelector(".apps .config-diff")')
          await click('Apply')
          await wait('document.querySelector(".apps")?.textContent.includes("Uses ModelBridge")')

          const written = JSON.parse(fs.readFileSync(stableSettings, 'utf8'))
          if (written.length !== 2 || written[0].name !== 'Existing Provider')
            throw new Error('Existing BYOK provider was not preserved.')
          const mb = written[1]
          if (mb.vendor !== 'customendpoint' || mb.name !== 'ModelBridge' || mb.models[0].statefulResponses !== false)
            throw new Error('Unexpected ModelBridge VS Code provider entry.')
          if (mb.models[0].requestHeaders['x-modelbridge-app'] !== 'vscode')
            throw new Error('Missing x-modelbridge-app header.')
          if ('apiKey' in mb || !mb.models[0].requestHeaders['x-api-key'])
            throw new Error('VS Code must receive the local key as an x-api-key header, not apiKey.')
          if (mb.models.length !== 2
            || !mb.models.some(m => m.id.endsWith('/gpt-5.4') && m.contextWindow === 256000)
            || !mb.models.some(m => m.id.endsWith('/gpt-5.4-1m') && m.contextWindow === 1000000))
            throw new Error('Expected 256k and 1M variants in VS Code chatLanguageModels.json.')

          const output = process.env.MODELBRIDGE_TEST_VSCODE_SCREENSHOTS
          if (output) {
            fs.mkdirSync(output, { recursive: true })
            for (const width of [1120, 760]) {
              window.setContentSize(width, 920)
              await wait('innerWidth === ' + width)
              await read('document.querySelector(".vscode-installation").scrollIntoView({block:"start"})')
              await new Promise(resolve => setTimeout(resolve, 100))
              if (await read('document.documentElement.scrollWidth > innerWidth + 1'))
                throw new Error('VS Code setup overflow at ' + width)
              fs.writeFileSync(require('node:path').join(output, 'vscode-setup-' + width + '.png'),
                (await window.webContents.capturePage()).toPNG())
            }
          }

          // Restore removes only the ModelBridge entry and keeps the existing provider.
          await click('Preview restore')
          await wait('!!document.querySelector(".apps .config-diff")')
          await click('Restore')
          await wait('!document.querySelector(".apps .config-diff")')
          const restored = JSON.parse(fs.readFileSync(stableSettings, 'utf8'))
          if (restored.length !== 1 || restored[0].name !== 'Existing Provider')
            throw new Error('VS Code restore did not preserve existing provider.')
          process.stdout.write('VSCODE_UI_OK\\n', () => app.quit())
        }).catch(error => { console.error(error.message); app.exit(1) })
      `,
      )
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        MODELBRIDGE_PORT: '0',
        MODELBRIDGE_UPDATE_CHECK: '0',
        USERPROFILE: directory,
        LOCALAPPDATA: localAppData,
        APPDATA: appData,
        ProgramFiles: path.join(directory, 'ProgramFiles'),
        'ProgramFiles(x86)': path.join(directory, 'ProgramFiles86'),
        CODEX_HOME: path.join(directory, 'codex'),
        CLAUDE_CONFIG_DIR: path.join(directory, 'claude'),
      }
      for (const key of Object.keys(env)) {
        if (key.toLowerCase() === 'path') delete env[key]
      }
      env.PATH = ''
      delete env.VSCODE_USER_DATA_DIR
      delete env.VSCODE_APPDATA
      delete env.ELECTRON_RUN_AS_NODE
      const child = Bun.spawn({
        cmd: [electron, directory, `--user-data-dir=${profile}`],
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const timer = setTimeout(() => child.kill(), 60_000)
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]).finally(() => clearTimeout(timer))
      expect(code, stderr).toBe(0)
      expect(stdout).toContain('VSCODE_UI_OK')
    } finally {
      await provider.stop(true)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  },
  75_000,
)
