/*    Copyright 2026 Firewalla Inc.
 *
 *    This program is free software: you can redistribute it and/or modify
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

'use strict'

const chai = require('chai');
const expect = chai.expect;

const fs = require('fs');
const os = require('os');
const path = require('path');

const stub = require('../plugins/stub_exec.js');
const serviceStatus = stub.load(require.resolve('../../core/service_status.js'));
const pl = require('../../plugins/plugin_loader.js');
const platformLoader = require('../../platform/PlatformLoader.js');
const { getRestarter } = require('../../util/service_restarter.js');

describe('Test LAN service status', function() {
  const NOW = 1000;
  const originals = {};
  let instances, procStarts, hostapdPending, applyInProgress, reapplyPending, apPaused, requiredHostapd;

  // systemctl show output for units given as [name, ActiveState, seconds active]
  const show = (units) => units.map(([name, state, up]) =>
    `Id=${name}.service\nActiveState=${state}\nActiveEnterTimestampMonotonic=${state === "active" ? (NOW - up) * 1000000 : 0}\n`).join("\n");

  const dnsInstance = (name, proc) => ({ name, getServiceProcess: async () => proc });
  const dhcpInstance = (conf) => ({ getServiceConf: async () => conf });

  beforeEach(() => {
    stub.reset();
    for (const m of ['getPluginInstances', 'isApplyInProgress', 'isReapplyPending'])
      originals[m] = pl[m];
    originals.getPlatform = platformLoader.getPlatform;
    originals.uptime = serviceStatus._uptime;
    originals.processStartSec = serviceStatus._processStartSec;
    instances = { dhcp: { br0: dhcpInstance(null) }, dhcp6: {}, dns: {} };
    procStarts = {};
    hostapdPending = false;
    applyInProgress = false;
    reapplyPending = false;
    apPaused = false;
    requiredHostapd = [];
    pl.getPluginInstances = (category) => instances[category];
    pl.isApplyInProgress = () => applyInProgress;
    pl.isReapplyPending = () => reapplyPending;
    platformLoader.getPlatform = () => ({ isHostapdRestartPending: () => hostapdPending, isAPPaused: () => apPaused,
      getRequiredHostapdUnits: () => requiredHostapd });
    serviceStatus._uptime = async () => NOW;
    serviceStatus._processStartSec = async (pid) => procStarts[pid] === undefined ? null : procStarts[pid];
    stub.outputFor("systemctl list-units", "");
  });

  afterEach(() => {
    for (const m of ['getPluginInstances', 'isApplyInProgress', 'isReapplyPending'])
      pl[m] = originals[m];
    platformLoader.getPlatform = originals.getPlatform;
    serviceStatus._uptime = originals.uptime;
    serviceStatus._processStartSec = originals.processStartSec;
    for (const unit of ["firerouter_dhcp", "firerouter_dns"]) {
      getRestarter(unit).task = getRestarter(unit).running = null;
      getRestarter(unit).started = 0;
    }
    stub.reset();
  });

  const byName = (status) => Object.fromEntries(status.services.map(s => [s.name, s]));

  it('should be ok when every service has stayed up and nothing is pending', async () => {
    instances.dns = { br0: dnsInstance("br0", { pid: "4242" }), default: dnsInstance("default", null) };
    procStarts["4242"] = NOW - 50;
    stub.outputFor("systemctl list-units", "firerouter_hostapd@wlan0.service loaded active running FireRouter Wireless AP Daemon on wlan0\n");
    stub.outputFor("systemctl show", show([["firerouter_dhcp", "active", 100], ["firerouter_dns", "active", 60], ["firerouter_hostapd@wlan0", "active", 30]]));
    const status = await serviceStatus.getStatus();
    expect(status).to.deep.equal({
      ok: true, pending: false, services: [
        { name: "firerouter_dhcp", state: "active", activeSec: 100, healthy: true },
        { name: "firerouter_dns", state: "active", activeSec: 60, healthy: true },
        { name: "firerouter_dns:br0", state: "active", activeSec: 50, healthy: true },
        { name: "firerouter_hostapd@wlan0", state: "active", activeSec: 30, healthy: true }
      ]
    });
    expect(stub.matching("systemctl show")).to.deep.equal([
      "systemctl show -p Id,ActiveState,ActiveEnterTimestampMonotonic firerouter_dhcp.service firerouter_dns.service firerouter_hostapd@wlan0.service"
    ]);
  });

  it('should not be ok while DHCP has failed', async () => {
    stub.outputFor("systemctl show", show([["firerouter_dhcp", "failed"], ["firerouter_dns", "inactive"]]));
    const status = await serviceStatus.getStatus();
    expect(status.ok).to.equal(false);
    expect(byName(status).firerouter_dhcp).to.deep.equal({ name: "firerouter_dhcp", state: "failed", healthy: false });
    expect(byName(status).firerouter_dns.healthy).to.equal(true, 'no dns instance needs it');
  });

  it('should need DHCP only when the config has a dhcp or dhcp6 entry', async () => {
    stub.outputFor("systemctl show", show([["firerouter_dhcp", "inactive"], ["firerouter_dns", "inactive"]]));
    expect((await serviceStatus.getStatus()).ok).to.equal(false);
    instances.dhcp = {};
    expect((await serviceStatus.getStatus()).ok).to.equal(true);
    instances.dhcp6 = { br0: dhcpInstance(null) };
    expect((await serviceStatus.getStatus()).ok).to.equal(false);
  });

  it('should check that DHCP has a conf for each LAN that needs one', async () => {
    instances.dhcp = { br0: Object.assign(dhcpInstance({ configured: true }), { name: "br0" }), br1: Object.assign(dhcpInstance({ configured: false }), { name: "br1" }) };
    stub.outputFor("systemctl show", show([["firerouter_dhcp", "active", 100], ["firerouter_dns", "inactive"]]));
    const status = await serviceStatus.getStatus();
    expect(byName(status)["firerouter_dhcp:br0"]).to.deep.equal({ name: "firerouter_dhcp:br0", state: "active", activeSec: 100, healthy: true });
    expect(byName(status)["firerouter_dhcp:br1"]).to.deep.equal({ name: "firerouter_dhcp:br1", state: "inactive", healthy: false });
    expect(status.ok).to.equal(false, 'the shared unit is up, but br1 gets no leases');
  });

  it('should not take a service that has just started as up', async () => {
    stub.outputFor("systemctl show", show([["firerouter_dhcp", "active", 3], ["firerouter_dns", "inactive"]]));
    const status = await serviceStatus.getStatus();
    expect(status.ok).to.equal(false);
    expect(byName(status).firerouter_dhcp).to.include({ activeSec: 3, healthy: false });
  });

  it('should check each dns instance by its process, the launcher unit stays active', async () => {
    instances.dns = { br0: dnsInstance("br0", { pid: null }), "br0.10": dnsInstance("br0.10", { pid: "77" }) };
    procStarts["77"] = NOW - 2;
    stub.outputFor("systemctl show", show([["firerouter_dhcp", "active", 100], ["firerouter_dns", "active", 100]]));
    const status = await serviceStatus.getStatus();
    expect(status.ok).to.equal(false);
    expect(byName(status)["firerouter_dns:br0"]).to.deep.equal({ name: "firerouter_dns:br0", state: "inactive", healthy: false });
    expect(byName(status)["firerouter_dns:br0.10"]).to.include({ state: "active", activeSec: 2, healthy: false });
  });

  it('should take a stopped hostapd as a radio with nothing to serve, and a restarting one as down', async () => {
    stub.outputFor("systemctl list-units", "firerouter_hostapd@wlan0.service loaded inactive dead x\n● firerouter_hostapd@wlan1.service loaded activating auto-restart y\n");
    stub.outputFor("systemctl show", show([["firerouter_dhcp", "active", 100], ["firerouter_dns", "inactive"],
      ["firerouter_hostapd@wlan0", "inactive"], ["firerouter_hostapd@wlan1", "activating"]]));
    const status = await serviceStatus.getStatus();
    expect(byName(status)["firerouter_hostapd@wlan0"].healthy).to.equal(true);
    expect(byName(status)["firerouter_hostapd@wlan1"]).to.deep.equal({ name: "firerouter_hostapd@wlan1", state: "activating", healthy: false });
    expect(status.ok).to.equal(false);
  });

  it('should require the hostapd units the config needs, loaded or not', async () => {
    requiredHostapd = ["firerouter_hostapd@wlan0", "firerouter_hostapd@wlan1"];
    stub.outputFor("systemctl list-units", "firerouter_hostapd@wlan0.service loaded inactive dead x\n");
    stub.outputFor("systemctl show", show([["firerouter_dhcp", "active", 100], ["firerouter_dns", "inactive"],
      ["firerouter_hostapd@wlan0", "inactive"], ["firerouter_hostapd@wlan1", "inactive"]]));
    const status = await serviceStatus.getStatus();
    expect(status.ok).to.equal(false);
    expect(byName(status)["firerouter_hostapd@wlan0"].healthy).to.equal(false);
    expect(byName(status)["firerouter_hostapd@wlan1"]).to.deep.equal({ name: "firerouter_hostapd@wlan1", state: "inactive", healthy: false });
  });

  it('should count a paused AP band as pending, unless asked not to wait for it', async () => {
    stub.outputFor("systemctl show", show([["firerouter_dhcp", "active", 100], ["firerouter_dns", "inactive"]]));
    apPaused = true;
    expect((await serviceStatus.getStatus()).pending).to.equal(true);
    expect((await serviceStatus.getStatus({ ignorePausedAP: true })).ok).to.equal(true);
  });

  for (const [what, set] of [
    ["an apply is running", () => { applyInProgress = true; }],
    ["a reapply is queued", () => { reapplyPending = true; }],
    ["a DHCP restart is scheduled", () => { getRestarter("firerouter_dhcp").task = {}; }],
    ["a DNS restart is running", () => { getRestarter("firerouter_dns").running = Promise.resolve(); }],
    ["a hostapd restart is due", () => { hostapdPending = true; }]
  ]) {
    it(`should be pending while ${what}`, async () => {
      stub.outputFor("systemctl show", show([["firerouter_dhcp", "active", 100], ["firerouter_dns", "inactive"]]));
      expect((await serviceStatus.getStatus()).ok).to.equal(true);
      set();
      const status = await serviceStatus.getStatus();
      expect(status.pending).to.equal(true);
      expect(status.ok).to.equal(false);
      expect(status.services.every(s => s.healthy)).to.equal(true);
    });
  }

  it('should not trust a sample taken across a restart that started and finished meanwhile', async () => {
    stub.outputFor("systemctl show", (cmd) => {
      getRestarter("firerouter_dhcp").started++;
      return show([["firerouter_dhcp", "active", 100], ["firerouter_dns", "inactive"]]);
    });
    const status = await serviceStatus.getStatus();
    expect(status.pending).to.equal(true);
    expect(status.ok).to.equal(false);
  });

  it('should wait until ok, and name what is still down at the timeout', async () => {
    const originalDelay = require('../../util/util.js').delay;
    require('../../util/util.js').delay = async () => {};
    try {
      const states = [[["firerouter_dhcp", "active", 2], ["firerouter_dns", "inactive"]], [["firerouter_dhcp", "active", 12], ["firerouter_dns", "inactive"]]];
      stub.outputFor("systemctl show", () => show(states.length > 1 ? states.shift() : states[0]));
      expect(await serviceStatus.waitUntilOk(60000)).to.deep.equal([]);
      stub.outputFor("systemctl show", show([["firerouter_dhcp", "failed"], ["firerouter_dns", "inactive"]]));
      hostapdPending = true;
      expect(await serviceStatus.waitUntilOk(0)).to.deep.equal(["service firerouter_dhcp is failed", "a config apply or service restart is still pending"]);
      hostapdPending = false;
      stub.outputFor("systemctl show", show([["firerouter_dhcp", "active", 3], ["firerouter_dns", "inactive"]]));
      expect(await serviceStatus.waitUntilOk(0)).to.deep.equal(["service firerouter_dhcp is active for only 3s"]);
    } finally {
      require('../../util/util.js').delay = originalDelay;
    }
  });

  it('should read the start time of a process whose name holds spaces and parentheses', async () => {
    const statFile = path.join(os.tmpdir(), `firerouter_test_stat_${process.pid}`);
    const fields = ["S", ...Array.from({ length: 18 }, (_, i) => String(i)), "123456", "0"];
    fs.writeFileSync(statFile, `4242 (dns (a) b) ${fields.join(" ")}\n`);
    const origReadFile = fs.promises.readFile;
    fs.promises.readFile = (file, options) => origReadFile(file === "/proc/4242/stat" ? statFile : file, options);
    try {
      expect(await originals.processStartSec.call(serviceStatus, "4242")).to.equal(1234.56);
      expect(await originals.processStartSec.call(serviceStatus, "999999999")).to.equal(null);
    } finally {
      fs.promises.readFile = origReadFile;
      fs.unlinkSync(statFile);
    }
  });
});

describe('Test service restarter', function() {
  const originalSetTimeout = global.setTimeout;
  const restarterPath = require.resolve('../../util/service_restarter.js');
  const cached = require.cache[restarterPath];
  let callbacks;

  beforeEach(() => {
    stub.reset();
    callbacks = [];
    global.setTimeout = (fn, ms) => { callbacks.push({ fn, ms }); return { fake: true }; };
  });

  afterEach(() => {
    global.setTimeout = originalSetTimeout;
    // the plugins keep the restarters of the module loaded first
    require.cache[restarterPath] = cached;
    stub.reset();
  });

  it('should restart once for a burst of requests and stay pending until the restart is done', async () => {
    const { getRestarter: getFresh } = stub.load(restarterPath);
    const restarter = getFresh("firerouter_test");
    expect(restarter.isPending()).to.equal(false);
    restarter.schedule();
    restarter.schedule();
    expect(callbacks.map(c => c.ms)).to.deep.equal([5000]);
    expect(restarter.isPending()).to.equal(true);
    callbacks[0].fn();
    expect(stub.calls).to.deep.equal(["sudo systemctl stop firerouter_test; sudo systemctl start firerouter_test"]);
    expect(restarter.isPending()).to.equal(true, 'the restart is still running');
    await restarter.running;
    expect(restarter.isPending()).to.equal(false);
  });

  it('should not stay pending after a failed restart', async () => {
    const { getRestarter: getFresh } = stub.load(restarterPath);
    const restarter = getFresh("firerouter_test");
    stub.failOn("firerouter_test");
    restarter.schedule();
    callbacks[0].fn();
    await restarter.running;
    expect(restarter.isPending()).to.equal(false);
  });
});

describe('Test the config transaction journal', function() {
  const ncm = require('../../core/network_config_mgr.js');
  const originalFile = ncm._transactionJournalFile;
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-journal-'));
    ncm._transactionJournalFile = () => path.join(dir, 'config_transaction.json');
  });

  afterEach(() => {
    ncm._transactionJournalFile = originalFile;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('should write the journal readable only by its owner, and replace it whole', async () => {
    expect(await ncm.getTransactionJournal()).to.equal(null);
    await ncm.saveTransactionJournal({ transID: 't1', applied: null, staged: { ncid: 'a' } });
    await ncm.saveTransactionJournal({ transID: 't1', applied: { ncid: 'a' }, staged: null });
    expect(await ncm.getTransactionJournal()).to.deep.equal({ transID: 't1', applied: { ncid: 'a' }, staged: null });
    expect(fs.statSync(ncm._transactionJournalFile()).mode & 0o777).to.equal(0o600);
    expect(fs.readdirSync(dir)).to.deep.equal(['config_transaction.json'], 'no temporary file left');
  });

  it('should keep the plain atomic write of the other callers unchanged', async () => {
    const util = require('../../util/util.js');
    const file = path.join(dir, 'plain.json');
    await util.writeFileAtomic(file, 'x');
    expect(fs.readFileSync(file, 'utf8')).to.equal('x');
    expect(fs.readdirSync(dir)).to.deep.equal(['plain.json']);
  });
});

describe('Test the redis save to disk of a transaction', function() {
  const ncm = require('../../core/network_config_mgr.js');
  const fakeRedis = (script) => {
    const calls = [];
    return {
      calls,
      infoAsync: async () => { calls.push('info'); return script.info.shift() || 'rdb_bgsave_in_progress:0\r\nrdb_last_bgsave_status:ok'; },
      bgsaveAsync: async () => { calls.push('bgsave'); const r = script.bgsave.shift(); if (r instanceof Error) throw r; return 'Background saving started'; }
    };
  };

  it('should wait for a save running before it, start its own and wait for it to finish', async () => {
    const client = fakeRedis({ info: ['rdb_bgsave_in_progress:1', 'rdb_bgsave_in_progress:0', 'rdb_bgsave_in_progress:1', 'rdb_bgsave_in_progress:0',
      'rdb_bgsave_in_progress:0\r\nrdb_last_bgsave_status:ok'], bgsave: [] });
    await ncm.saveRedisToDisk(5000, client);
    expect(client.calls).to.deep.equal(['info', 'info', 'bgsave', 'info', 'info', 'info']);
  });

  it('should start another save when one was already in progress', async () => {
    const client = fakeRedis({ info: [], bgsave: [new Error('ERR Background save already in progress')] });
    await ncm.saveRedisToDisk(5000, client);
    expect(client.calls.filter(c => c === 'bgsave')).to.have.length(2);
  });

  it('should fail when the save fails, cannot start, or takes too long', async () => {
    let client = fakeRedis({ info: ['rdb_bgsave_in_progress:0', 'rdb_bgsave_in_progress:0', 'rdb_bgsave_in_progress:0\r\nrdb_last_bgsave_status:err'], bgsave: [] });
    let error = await ncm.saveRedisToDisk(5000, client).then(() => null, (err) => err.message);
    expect(error).to.equal('redis save to disk failed');
    client = fakeRedis({ info: [], bgsave: [new Error('ERR MISCONF')] });
    error = await ncm.saveRedisToDisk(5000, client).then(() => null, (err) => err.message);
    expect(error).to.equal('redis save to disk could not start: ERR MISCONF');
    client = { infoAsync: async () => 'rdb_bgsave_in_progress:1', bgsaveAsync: async () => {} };
    error = await ncm.saveRedisToDisk(300, client).then(() => null, (err) => err.message);
    expect(error).to.equal('redis save to disk did not finish in 0.3 seconds');
    client = { infoAsync: () => new Promise(() => {}), bgsaveAsync: async () => {} };
    error = await ncm.saveRedisToDisk(300, client).then(() => null, (err) => err.message);
    expect(error).to.equal('redis save to disk did not finish in 0.3 seconds', 'a redis call that never answers counts too');
    let bgsaves = 0;
    let answer = null;
    client = { infoAsync: () => new Promise((resolve) => { answer = resolve; }), bgsaveAsync: async () => { bgsaves++; } };
    error = await ncm.saveRedisToDisk(100, client).then(() => null, (err) => err.message);
    answer('rdb_bgsave_in_progress:0');
    await new Promise((resolve) => setImmediate(resolve));
    expect(bgsaves).to.equal(0, 'no save started after the deadline');
  });
});
