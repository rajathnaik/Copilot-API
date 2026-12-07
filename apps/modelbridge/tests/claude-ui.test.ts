import { expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SourceService } from '@modelbridge/runtime'
import { AppState } from '../electron/state'

test.skipIf(
  process.platform !== 'win32' || !process.env.MODELBRIDGE_TEST_ELECTRON,
)(
  'Claude desktop discovery, preview, concurrent helper apply and restore use only an isolated profile',
  async () => {
    const electron = process.env.MODELBRIDGE_TEST_ELECTRON
    if (!electron) throw new Error('Set MODELBRIDGE_TEST_ELECTRON.')
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-claude-ui-'))
    const profile = path.join(directory, 'profile with spaces')
    const claude = path.join(directory, 'claude.exe')
    const discovered = path.join(directory, '.local', 'bin', 'claude.exe')
    const claudeHome = path.join(directory, 'claude home')
    fs.mkdirSync(path.dirname(discovered), { recursive: true })
    fs.writeFileSync(discovered, '')
    fs.writeFileSync(claude, '')
    const provider = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () =>
        Response.json({
          data: [
            {
              id: 'claude-sonnet-5.5',
              name: 'Claude Sonnet 5.5',
              modelbridge: {
                protocol: 'messages',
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
        label: 'Synthetic Claude',
        kind: 'api',
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        protocol: 'messages',
        apiKey: 'synthetic-provider',
        shared: false,
      })
      fs.writeFileSync(
        path.join(directory, 'package.json'),
        JSON.stringify({
          name: 'claude-ui-fixture',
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
        let claudeWorks = true
        let selectionCancelled = false
        const [main, appPath, claude, discovered, settings] = ${JSON.stringify([
          path.resolve('out/main/index.js'),
          process.cwd(),
          claude,
          discovered,
          path.join(claudeHome, 'settings.json'),
        ])}
        require('node:os').homedir = () => require('node:path').dirname(require('node:path').dirname(require('node:path').dirname(discovered)))
        const execFile = cp.execFile
        cp.execFile = (file, args, options, callback) => {
          if ((file === claude || file === discovered) && args.join(' ') === '--version') {
            setImmediate(() => claudeWorks
              ? callback(null, '2.1.336 (Claude Code)\\n', '')
              : callback(new Error('Synthetic installation disappeared.')))
            return new EventEmitter()
          }
          if (args.includes('--modelbridge-credential')
            || (file.toLowerCase().endsWith('cmd.exe') && args.join(' ').includes('--modelbridge-credential')))
            return execFile(file, args, options, callback)
          setImmediate(() => callback(new Error('No external services in this isolated fixture.')))
          return new EventEmitter()
        }
        cp.execFile[require('node:util').promisify.custom] = (file, args, options) =>
          new Promise((resolve, reject) => cp.execFile(file, args, options,
            (error, stdout, stderr) => error ? reject(error) : resolve({stdout, stderr})))
        dialog.showOpenDialog = async () => ({ canceled: selectionCancelled, filePaths: selectionCancelled ? [] : [claude] })
        dialog.showErrorBox = (_title, message) => { throw new Error(message) }
        app.disableHardwareAcceleration()
        app.setAppPath(appPath)
        const loaded = new Promise(resolve => app.on('browser-window-created', (_event, window) => {
          window.hide()
          window.webContents.once('did-finish-load', () => resolve(window))
        }))
        require(main)
        loaded.then(async window => {
          const coverage = process.env.MODELBRIDGE_TEST_CLAUDE_COVERAGE
          if (coverage) {
            window.webContents.debugger.attach('1.3')
            await window.webContents.debugger.sendCommand('Profiler.enable')
            await window.webContents.debugger.sendCommand('Profiler.startPreciseCoverage', { callCount: true, detailed: true })
          }
          const read = expression => window.webContents.executeJavaScript(expression)
          const wait = async expression => {
            const deadline = Date.now() + 15000
            while (!await read(expression)) {
              if (Date.now() > deadline) throw new Error('Claude UI timed out: ' + expression)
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
          await read(\`(() => { const picker = document.querySelector(".app-picker select"); picker.value = "claude-code"; picker.dispatchEvent(new Event("change", { bubbles: true })); })()\`)
          await wait('!!document.querySelector(".claude-installation")')
          await wait('!document.querySelector(".claude-installation").disabled')
          await wait('document.querySelector(".claude-installation select").value === ' + JSON.stringify(discovered))
          selectionCancelled = true
          await click('Select executable')
          await wait('document.querySelector(".claude-installation")?.textContent.includes("cancelled")')
          selectionCancelled = false
          await click('Select executable')
          await wait('document.querySelector(".claude-installation select").value === ' + JSON.stringify(claude))
          await click('Recheck')
          await wait('!document.querySelector(".claude-installation").disabled')
          await read(\`(() => {
            const picker = document.querySelector(".claude-installation select")
            picker.value = \${JSON.stringify(discovered)}
            picker.dispatchEvent(new Event("change", { bubbles: true }))
          })()\`)
          await wait('!document.querySelector(".claude-installation").disabled')
          await click('Select executable')
          await wait('document.querySelector(".claude-installation select").value === ' + JSON.stringify(claude))
          await click('Preview changes')
          await wait('!!document.querySelector(".apps .config-diff")')
          if (fs.existsSync(settings)) throw new Error('Preview wrote Claude settings.')
          claudeWorks = false
          await click('Apply')
          await wait('document.querySelector(".apps")?.textContent.includes("no longer usable")')
          if (fs.existsSync(settings)) throw new Error('Failed verification wrote Claude settings.')
          await click('Cancel')
          await click('Recheck')
          await wait('document.querySelector(".claude-installation select").value === "" && !document.querySelector(".claude-installation").disabled')
          claudeWorks = true
          await click('Select executable')
          await wait('document.querySelector(".claude-installation select").value === ' + JSON.stringify(claude))
          await click('Preview changes')
          await wait('!!document.querySelector(".apps .config-diff")')
          await click('Apply')
          await wait('document.querySelector(".apps")?.textContent.includes("Uses ModelBridge")')
          const written = JSON.parse(fs.readFileSync(settings, 'utf8'))
          if (!written.apiKeyHelper.includes('--modelbridge-credential') || written.env.ANTHROPIC_AUTH_TOKEN !== '')
            throw new Error('Expected helper auth, not an embedded key.')
          if (written.permissions || written.mcpServers) throw new Error('Setup granted permissions.')
          const pickerModels = (written.modelPicker?.options ?? []).map(item => item.model)
          if (!written.modelPicker?.replaceBuiltInOptions
            || !pickerModels.some(id => id.endsWith('/claude-sonnet-5.5'))
            || !pickerModels.some(id => id.endsWith('/claude-sonnet-5.5-1m[1m]')))
            throw new Error('Expected 256k and 1M variants in Claude Code modelPicker.')
          if (written.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS !== '256000')
            throw new Error('Expected compact 256k context cap for non-[1m] routes.')
          const output = process.env.MODELBRIDGE_TEST_CLAUDE_SCREENSHOTS
          if (output) {
            fs.mkdirSync(output, { recursive: true })
            for (const width of [1120, 760]) {
              window.setContentSize(width, 920)
              await wait('innerWidth === ' + width)
              await read('document.querySelector(".claude-installation").scrollIntoView({block:"start"})')
              await new Promise(resolve => setTimeout(resolve, 100))
              if (await read('document.documentElement.scrollWidth > innerWidth + 1'))
                throw new Error('Claude setup overflow at ' + width)
              fs.writeFileSync(require('node:path').join(output, 'claude-setup-' + width + '.png'),
                (await window.webContents.capturePage()).toPNG())
            }
          }
          await click('Preview restore')
          await wait('!!document.querySelector(".apps .config-diff")')
          await click('Restore')
          await wait('!document.querySelector(".apps .config-diff")')
          if (fs.existsSync(settings)) throw new Error('Claude restore failed.')
          if (coverage) {
            fs.writeFileSync(coverage, JSON.stringify(await window.webContents.debugger.sendCommand('Profiler.takePreciseCoverage')))
            await window.webContents.debugger.sendCommand('Profiler.stopPreciseCoverage')
            window.webContents.debugger.detach()
          }
          process.stdout.write('CLAUDE_UI_OK\\n', () => app.quit())
        }).catch(error => { console.error(error.message); app.exit(1) })
      `,
      )
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        MODELBRIDGE_PORT: '0',
        MODELBRIDGE_UPDATE_CHECK: '0',
        CLAUDE_CONFIG_DIR: claudeHome,
        CODEX_HOME: path.join(directory, 'codex'),
      }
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
      expect(stdout).toContain('CLAUDE_UI_OK')
    } finally {
      await provider.stop(true)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  },
  75_000,
)
