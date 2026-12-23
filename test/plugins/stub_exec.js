/*    Copyright 2026 Firewalla Inc.
 *
 *    This program is free software: you can redistribute it and/or  modify
 *    it under the terms of the GNU Affero General Public License, version 3,
 *    as published by the Free Software Foundation.
 *
 *    This program is distributed in the hope that it will be useful,
 *    but WITHOUT ANY WARRANTY; without even the implied warranty of
 *    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 *    GNU Affero General Public License for more details.
 *
 *    You should have received a copy of the GNU Affero General Public License
 *    along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

// Helper for the plugin tests that assert on the command a plugin would run, rather than running
// it. Not a test file itself.
//
// A plugin captures `exec` when it is first required, so it has to be loaded while the stub is in
// place. Afterwards the real exec is put back and the shared base classes are dropped from the
// cache - otherwise the first plugin test to load would leave a stubbed InterfaceBasePlugin behind
// and test_intf_base.js, which drives real interfaces, would silently stop shelling out.

'use strict'

const path = require('path');
// plugin_loader reads config/config.json from here, resolve it from this checkout so the plugin
// suites also run off-device
process.env.FIREROUTER_HOME = process.env.FIREROUTER_HOME || path.resolve(__dirname, '../..');

const cpp = require('child-process-promise');

const calls = [];
// commands containing one of these reject instead of resolving, for the failure paths; times is how
// many matching commands still fail
const failing = [];
// stdout to return for commands containing the needle, for code that reads a command's output;
// a function is called with the command line and returns the stdout
const outputs = {};

function record(cmd, options = {}) {
  calls.push(cmd);
  const fail = failing.find(f => cmd.includes(f.needle));
  if (fail) {
    if (--fail.times <= 0)
      failing.splice(failing.indexOf(fail), 1);
    return Promise.reject(new Error(`stubbed failure: ${cmd}`));
  }
  const needle = Object.keys(outputs).find(n => cmd.includes(n));
  const out = needle ? outputs[needle] : "";
  let stdout;
  try {
    stdout = typeof out === "function" ? out(cmd) : out;
  } catch (err) {
    // a function that throws stands for a command failing with that error
    return Promise.reject(err);
  }
  // as node 10+ does, a command that prints past maxBuffer is killed and rejects
  if (options.maxBuffer && stdout.length > options.maxBuffer)
    return Promise.reject(Object.assign(new Error(`stdout maxBuffer length exceeded ${cmd}`), {code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"}));
  return Promise.resolve({stdout, stderr: ""});
}

const SHARED = [
  '../../plugins/plugin.js',
  '../../plugins/interface/intf_base_plugin.js',
];

function evict(resolvedPaths) {
  for (const p of resolvedPaths)
    delete require.cache[p];
}

// resolvedPath must come from the caller's own require.resolve, so relative paths stay readable
// in the test files
function load(resolvedPath) {
  const origExec = cpp.exec;
  const origExecFile = cpp.execFile;
  cpp.exec = (cmd) => record(cmd);
  // execFile takes argv rather than a command line, record it joined so the assertions, which are
  // about the command a plugin builds, read the same either way
  cpp.execFile = (file, args, options) => record([file].concat(args || []).join(" "), options);
  const shared = SHARED.map(p => require.resolve(p));
  evict([resolvedPath, ...shared]);
  const mod = require(resolvedPath);
  cpp.exec = origExec;
  cpp.execFile = origExecFile;
  evict(shared);
  return mod;
}

// build a configured plugin without going through the loader
function build(Klass, name, config) {
  const plugin = new Klass(name);
  plugin.networkConfig = config;
  return plugin;
}

// the interface plugin as the dhcp plugins see it through plugin_loader, with the change
// subscribers it collects exposed for assertions
function fakeInterface(overrides = {}) {
  const subscribers = [];
  return Object.assign({
    subscribers,
    _publishChangeTo: (plugin) => subscribers.push(plugin),
    isInterfacePresent: async () => true,
    getIPv4Addresses: async () => null,
    getOldIPv6Prefixes: async () => [],
  }, overrides);
}

module.exports = {
  load,
  build,
  fakeInterface,
  calls,
  reset: () => { calls.length = 0; failing.length = 0; Object.keys(outputs).forEach(k => delete outputs[k]); },
  failOn: (needle, times = Infinity) => { failing.push({needle, times}); },
  outputFor: (needle, stdout) => { outputs[needle] = stdout; },
  matching: (needle) => calls.filter(c => c.includes(needle)),
};
