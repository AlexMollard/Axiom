import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  detectInstalledDesktop,
  findLocalDesktopInstaller,
  installDesktopApp,
  nodeScriptPath,
  runSetupStoppingAxiom,
  selectAxiomNodeProcesses,
  selectAxiomTasks,
  shouldSkipDesktopInstall,
} from '../scripts/desktop-installer.mjs';

const installDir = 'C:\\Users\\alex\\AppData\\Local\\AxiomDesktop';

test('Setup stop selects only Node processes running scripts from the install folder', () => {
  const processes = [
    {ProcessId: 1, CommandLine: '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\alex\\AppData\\Local\\AxiomDesktop\\current\\src\\server.mjs" "C:\\Users\\alex\\AppData\\Local\\Axiom\\config.json"'},
    {ProcessId: 2, CommandLine: 'node C:/Users/alex/AppData/Local/AxiomDesktop/current/integrations/mcp.mjs --config C:/Users/alex/AppData/Local/Axiom/config.json'},
    {ProcessId: 3, CommandLine: 'node --enable-source-maps "c:\\users\\alex\\appdata\\local\\axiomdesktop\\current\\integrations\\copilot-hook.mjs" preToolUse'},
    {ProcessId: 4, CommandLine: 'node C:\\Users\\alex\\AppData\\Local\\AxiomDesktopOld\\x.mjs'},
    {ProcessId: 5, CommandLine: 'node C:\\tools\\other.mjs --config C:\\Users\\alex\\AppData\\Local\\AxiomDesktop\\current\\config.json'},
    {ProcessId: 6, CommandLine: 'node -e "require(1)" C:\\Users\\alex\\AppData\\Local\\AxiomDesktop\\current\\x.mjs'},
    {ProcessId: 7, CommandLine: 'node current\\src\\server.mjs'},
    {ProcessId: 8, CommandLine: null},
  ];
  assert.deepEqual(selectAxiomNodeProcesses(processes, installDir).map(item => item.ProcessId), [1, 2, 3]);
  assert.equal(nodeScriptPath('"C:\\node.exe" --inspect "C:\\a b\\s.mjs" x'), 'C:\\a b\\s.mjs');
});

test('Setup stop selects only scheduled tasks that run this installation', () => {
  const tasks = [
    {TaskName: 'Axiom-A', TaskPath: '\\', Arguments: '--headless "pwsh.exe" -File "C:\\Users\\alex\\AppData\\Local\\AxiomDesktop\\current\\scripts\\start.ps1" -TaskLaunch -ConfigPath "c.json"'},
    {TaskName: 'Axiom-A-Health', TaskPath: '\\', Arguments: '-File "c:/users/alex/appdata/local/axiomdesktop/current/scripts/start.ps1" -Health'},
    {TaskName: 'Axiom-B', TaskPath: '\\', Arguments: '-File "C:\\src\\Axiom\\scripts\\start.ps1" -TaskLaunch'},
  ];
  assert.deepEqual(selectAxiomTasks(tasks, installDir).map(task => task.TaskName), ['Axiom-A', 'Axiom-A-Health']);
});

test('Setup pauses tasks before stopping Node and always resumes them', () => {
  const calls = [];
  const startScript = `-File "${installDir}\\current\\scripts\\start.ps1"`;
  const tasks = [
    {TaskName: 'Axiom-A', TaskPath: '\\', State: 'Ready', Arguments: `${startScript} -TaskLaunch`},
    {TaskName: 'Axiom-A-Health', TaskPath: '\\', State: 'Disabled', Arguments: `${startScript} -Health`},
  ];
  const service = {ProcessId: 41, CommandLine: `node "${installDir}\\current\\src\\server.mjs" c.json`};
  const mcp = {ProcessId: 43, CommandLine: `node ${installDir}\\current\\integrations\\mcp.mjs --config c.json`};
  let node = [service, {ProcessId: 42, CommandLine: 'node C:\\other.mjs'}];
  let failPause = false;
  const powershell = script => {
    const names = [...script.matchAll(/\$n = '([^']+)'/g)].map(match => match[1]).join(',');
    if (script.includes('Enable-')) return calls.push(`${script.includes('Start-ScheduledTask') ? 'resume+start' : 'resume'} ${names}`), null;
    if (script.includes('Disable-')) { calls.push(`pause ${names}`); if (failPause) throw new Error('pause failed'); return null; }
    if (script.includes('Stop-Process')) return calls.push(`stop ${script.match(/-Id ([\d,]+)/)[1]}`), null;
    if (script.includes('Win32_Process')) return calls.push('list-node'), node;
    return calls.push('list-tasks'), tasks;
  };
  const setup = () => (calls.push('setup'), {status: 0});
  assert.equal(runSetupStoppingAxiom('Setup.exe', {installDir, powershell, runSetup: setup}).status, 0);
  assert.deepEqual(calls, ['list-tasks', 'pause Axiom-A', 'list-node', 'stop 41', 'setup', 'resume+start Axiom-A'], 'a user-disabled task stays disabled');

  calls.length = 0;
  assert.throws(() => runSetupStoppingAxiom('Setup.exe', {installDir, powershell, runSetup: () => { throw new Error('boom'); }}), /boom/);
  assert.equal(calls.at(-1), 'resume+start Axiom-A');

  calls.length = 0;
  node = [mcp];
  runSetupStoppingAxiom('Setup.exe', {installDir, powershell, runSetup: setup});
  assert.equal(calls.at(-1), 'resume Axiom-A', 'stopping only an MCP server must not start a stopped service');

  calls.length = 0;
  failPause = true;
  assert.throws(() => runSetupStoppingAxiom('Setup.exe', {installDir, powershell, runSetup: setup}), /pause failed/);
  assert.deepEqual(calls, ['list-tasks', 'pause Axiom-A', 'resume Axiom-A'], 'a partly failed pause is still resumed');
});

test('start scripts never use the install folder as a working directory', async () => {
  const start = await fs.readFile(new URL('../scripts/start.ps1', import.meta.url), 'utf8');
  assert.doesNotMatch(start, /-WorkingDirectory \$root/);
  assert.equal(start.match(/-WorkingDirectory \$workDir/g)?.length, 4);
  const backend = await fs.readFile(new URL('../src-tauri/src/backend.rs', import.meta.url), 'utf8');
  assert.doesNotMatch(backend, /current_dir\(&app_root\)/);
  const commands = await fs.readFile(new URL('../src-tauri/src/commands.rs', import.meta.url), 'utf8');
  assert.match(commands, /Command::new\(&program\)\s*\.arg\(&full\)\s*\.current_dir\(&state\.backend\.vault_path\)/, 'VS Code must not inherit the install folder as its working directory');
});

async function packagedCopy(t) {
  // Long path: mcp.mjs's entrypoint check does not match an 8.3 short temp path.
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-replace-')));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const current = path.join(root, 'AxiomDesktop', 'current');
  for (const name of ['src', 'shared', 'integrations']) await fs.cp(path.resolve(name), path.join(current, name), {recursive: true});
  await fs.copyFile(path.resolve('package.json'), path.join(current, 'package.json'));
  await fs.symlink(path.resolve('node_modules'), path.join(current, 'node_modules'), 'junction');
  await fs.writeFile(path.join(current, 'sq.version'), '<package/>');
  const vault = path.join(root, 'vault');
  await fs.mkdir(path.join(vault, 'Owner'), {recursive: true});
  await fs.writeFile(path.join(vault, 'Owner', 'Policies.md'), '# Policies\r\n');
  const port = await new Promise(resolve => { const probe = net.createServer().listen(0, '127.0.0.1', () => { const {port} = probe.address(); probe.close(() => resolve(port)); }); });
  const configPath = path.join(root, 'config.json');
  await fs.writeFile(configPath, JSON.stringify({vault, backupDir: path.join(root, 'backup'), port, projects: []}));
  return {root, current, configPath, port};
}

// Velopack Setup renames the install folder, then extracts the new version in its place.
async function replaceInstall(root) {
  await fs.rename(path.join(root, 'AxiomDesktop'), path.join(root, 'AxiomDesktop.old'));
  await fs.mkdir(path.join(root, 'AxiomDesktop', 'current'), {recursive: true});
  await fs.writeFile(path.join(root, 'AxiomDesktop', 'current', 'sq.version'), '<package version="2"/>');
}

const exitsWithin = (child, ms) => Promise.race([once(child, 'exit').then(() => true), new Promise(resolve => setTimeout(resolve, ms, false))]);

test('a running service and MCP server leave the install folder renamable and exit once it is replaced', {skip: process.platform !== 'win32'}, async t => {
  const {root, current, configPath, port} = await packagedCopy(t);
  const server = spawn(process.execPath, [path.join(current, 'src', 'server.mjs'), configPath], {cwd: root, stdio: 'ignore'});
  const mcp = new Client({name: 'replace-test', version: '1'});
  const mcpClosed = new Promise(resolve => { mcp.onclose = () => resolve(true); });
  t.after(() => { server.kill(); return mcp.close(); });
  // A completed handshake means the server has started watching its install.
  await mcp.connect(new StdioClientTransport({command: process.execPath, args: [path.join(current, 'integrations', 'mcp.mjs'), '--config', configPath], cwd: root, stderr: 'ignore'}));
  let healthy = false;
  for (let attempt = 0; attempt < 100 && !healthy; attempt++) {
    healthy = await fetch(`http://127.0.0.1:${port}/health`).then(response => response.ok, () => false);
    if (!healthy) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(healthy, 'service did not start');

  await replaceInstall(root);
  assert.ok(await exitsWithin(server, 10000), 'service kept running stale code');
  assert.ok(await Promise.race([mcpClosed, new Promise(resolve => setTimeout(resolve, 10000, false))]), 'MCP server kept running stale code');
});

test('desktop package includes the integration installer and its local dependency', async () => {
  const script = await fs.readFile(new URL('../scripts/pack-desktop.ps1', import.meta.url), 'utf8');
  for (const name of ['install.mjs', 'desktop-installer.mjs', 'sync-integrations.mjs']) {
    assert.match(script, new RegExp(`['"]${name.replaceAll('.', '\\.')}['"]`), `${name} is not staged`);
    await fs.access(new URL(`../scripts/${name}`, import.meta.url));
  }
  assert.doesNotMatch(script, /Axiom\.CallbackShim|AxiomSetup\.cs|csc\.exe/);
  assert.match(script, /--signParams/);
  assert.match(script, /--azureTrustedSignFile/);
  assert.match(script, /Publishing without Authenticode signing/);
  const usageCss = await fs.readFile(new URL('../client/src/UsageViews.css', import.meta.url), 'utf8');
  assert.doesNotMatch(usageCss, /\\.sidebar \\.utility-nav/, 'Usage page styles must not reflow global sidebar navigation');
});

test('shouldSkipDesktopInstall honors platform, flag, env var, and temp fixtures', () => {
  assert.equal(shouldSkipDesktopInstall({platform: 'linux', homeDir: 'C:\\Users\\alex', tmpDir: 'C:\\Temp'}).skip, true);
  assert.equal(shouldSkipDesktopInstall({platform: 'win32', skipFlag: true, homeDir: 'C:\\Users\\alex', tmpDir: 'C:\\Temp'}).skip, true);
  assert.equal(shouldSkipDesktopInstall({platform: 'win32', env: {AXIOM_SKIP_DESKTOP_INSTALL: '1'}, homeDir: 'C:\\Users\\alex', tmpDir: 'C:\\Temp'}).skip, true);
  const tmp = path.join(os.tmpdir(), 'axiom-test-home');
  assert.equal(shouldSkipDesktopInstall({platform: 'win32', env: {}, homeDir: tmp, tmpDir: os.tmpdir()}).skip, true);
  assert.equal(shouldSkipDesktopInstall({platform: 'win32', env: {}, homeDir: 'C:\\Users\\alex', tmpDir: 'C:\\Users\\alex\\AppData\\Local\\Temp'}).skip, false);
});

test('installDesktopApp prefers local Releases installer and reports failures cleanly', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-desktop-pkg-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  assert.equal(findLocalDesktopInstaller(root), null);

  await fs.mkdir(path.join(root, 'Releases'), {recursive: true});
  const setupExe = path.join(root, 'Releases', 'AxiomDesktop-win-Setup.exe');
  await fs.writeFile(setupExe, 'stub');
  assert.equal(findLocalDesktopInstaller(root), setupExe);

  let invoked = null;
  const ok = await installDesktopApp({
    root,
    platform: 'win32',
    env: {LOCALAPPDATA: 'C:\\Users\\alex\\AppData\\Local'},
    homeDir: 'C:\\Users\\alex',
    tmpDir: 'C:\\Other\\Temp',
    runInstaller: p => {
      invoked = p;
      return {status: 0, stdout: '', stderr: ''};
    },
  });
  assert.equal(invoked, setupExe);
  assert.equal(ok.status, 'installed');
  assert.equal(ok.source, 'local');
  assert.equal(ok.installDir, path.join('C:\\Users\\alex\\AppData\\Local', 'AxiomDesktop'));
  assert.equal(ok.upgraded, false);

  const localAppData = path.join(root, 'LocalAppData');
  const existingExe = path.join(localAppData, 'AxiomDesktop', 'current', 'axiom.exe');
  await fs.mkdir(path.dirname(existingExe), {recursive: true});
  await fs.writeFile(existingExe, 'existing');
  assert.deepEqual(detectInstalledDesktop({env: {LOCALAPPDATA: localAppData}, homeDir: root}), {
    installed: true,
    installDir: path.join(localAppData, 'AxiomDesktop'),
    exePath: existingExe,
  });
  const upgraded = await installDesktopApp({
    root,
    platform: 'win32',
    env: {LOCALAPPDATA: localAppData},
    homeDir: root,
    tmpDir: 'C:\\Other\\Temp',
    runInstaller: () => ({status: 0, stdout: '', stderr: ''}),
  });
  assert.equal(upgraded.upgraded, true);

  await assert.rejects(
    () =>
      installDesktopApp({
        root,
        platform: 'win32',
        env: {},
        homeDir: 'C:\\Users\\alex',
        tmpDir: 'C:\\Other\\Temp',
        runInstaller: () => ({status: 1603, stdout: '', stderr: 'Setup failed'}),
      }),
    /exited with code 1603/,
  );
});
