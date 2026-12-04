/*    Copyright 2016-2024 Firewalla Inc.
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

'use strict'

let chai = require('chai');
let expect = chai.expect;

const exec = require('child-process-promise').exec;
let log = require('../../util/logger.js')(__filename, 'info');

let DNSPlugin = require('../../plugins/dns/dns_plugin.js');

// the describes below drive a stubbed copy, which records the commands instead of running them
const fs = require('fs');
const pl = require('../../plugins/plugin_loader.js');
const stub = require('./stub_exec.js');
const StubbedDNSPlugin = stub.load(require.resolve('../../plugins/dns/dns_plugin.js'));

describe('Test interface base dhcp6', function(){
    this.timeout(30000);

    before(async () => {
        this.plugin = new DNSPlugin("eth5");
        this.plugin.configure({useNameserversFromWAN: false, dns6Servers: ["2606:4700:4700::1111", "2001:4860:4860::8888"]});
    });

    after(async () => {
        await exec(`rm ${this.plugin._getResolvFilePath()}`).catch(err=>null);
        await exec(`rm ${this.plugin._getConfFilePath()}`).catch(err=>null);
    });

    it('should dns6', async() => {
      this._intfUuid = "fake-uuid";
      await this.plugin.writeDNSConfFile();
      log.debug(`dns resolv ${this.plugin._getResolvFilePath()}\n`, await exec(`cat ${this.plugin._getResolvFilePath()}`).then(r => r.stdout.trim()).catch(err => null));
    });

    it('should localise queries', async() => {
      await this.plugin.writeDNSConfFile();
      const conf = await exec(`cat ${this.plugin._getConfFilePath()}`).then(r => r.stdout);
      expect(conf).to.match(/^localise-queries$/m);
    });
  });

describe('Test dns release of a socket a sibling instance keeps on an address it gave up', function(){
  this.timeout(10000);
  const A = '2001:db8:a:10::1';
  const B = '2001:db8:a:11::1';
  const line = (addr, pid, proto = 'udp') => `${proto}   UNCONN 0      0      [${addr}]:53      [::]:*    users:(("dnsmasq",pid=${pid},fd=5))`;

  const origs = {};
  let plugin, siblings, interfaces, logs, events, scans;

  // a dnsmasq instance of another LAN: its pid, whether stopping it works, and the addresses its bridge carries
  const sibling = (name, {pid, addrs, kill = true}) => {
    siblings[name] = {name, _getInstancePid: async () => pid, _killInstancePid: async () => { events.push(`kill ${name}`); return kill; }};
    interfaces[name] = {getIPv6Addresses: async () => addrs};
  };
  // what ss shows on each of its runs, the last one repeats
  const ss = (...runs) => {
    scans = 0;
    plugin._getDnsListeners = async () => { events.push("ss"); return runs[Math.min(scans++, runs.length - 1)]; };
  };

  beforeEach(() => {
    stub.reset();
    siblings = {};
    interfaces = {};
    events = [];
    logs = {info: [], warn: [], debug: [], error: []};
    plugin = new StubbedDNSPlugin("br1");
    plugin.log = {info: (m) => logs.info.push(m), warn: (m) => logs.warn.push(m), debug: (m) => logs.debug.push(m), error: (m) => logs.error.push(m)};
    plugin._getInstancePid = async () => '100';
    origs.getPluginInstances = pl.getPluginInstances;
    origs.getPluginInstance = pl.getPluginInstance;
    pl.getPluginInstances = (category) => category === "dns" ? Object.assign({default: {name: "default"}, br1: plugin}, siblings) : undefined;
    pl.getPluginInstance = (category, name) => category === "interface" ? interfaces[name] : undefined;
  });
  afterEach(() => {
    pl.getPluginInstances = origs.getPluginInstances;
    pl.getPluginInstance = origs.getPluginInstance;
  });

  describe('listeners on port 53', () => {
    it('should read an address and the pid of each listener', async() => {
      stub.outputFor("ss -lntup", [
        `Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process`,
        line(A, 200),
        line(A, 200, 'tcp').replace('UNCONN', 'LISTEN'),
        line(B, 300),
        `udp   UNCONN 0 0 192.168.1.1:53 0.0.0.0:* users:(("dnsmasq",pid=200,fd=4))`,
        `udp   UNCONN 0 0 *:53 *:*`,
        `udp   UNCONN 0 0 [fe80::1%br2]:53 [::]:* users:(("dnsmasq",pid=300,fd=6))`,
        '',
      ].join("\n"));
      expect(await plugin._getDnsListeners()).to.eql([
        {addr: '2001:db8:a:10::1', pids: ['200']},
        {addr: '2001:db8:a:11::1', pids: ['300']},
        {addr: 'fe80::1', pids: ['300']},
      ]);
      expect(stub.matching("ss -lntup")).to.eql(["sudo ss -lntup sport = :53"]);
    });

    it('should read nothing from an empty output, and report a failed ss', async() => {
      expect(await plugin._getDnsListeners()).to.eql([]);
      stub.failOn("ss -lntup");
      expect(await plugin._getDnsListeners()).to.equal(null);
    });
  });

  describe('release', () => {
    it('should stop the sibling that keeps an address its bridge lost, check again, and leave this instance alone', async() => {
      sibling("br2", {pid: '200', addrs: [`${B}/64`]});
      ss([{addr: A, pids: ['200']}], []);
      const start = Date.now();
      await plugin._releaseStaleSiblingListeners([`${A}/64`, 'fe80::1/64']);
      expect(events).to.eql(["ss", "kill br2", "ss"]);
      expect(Date.now() - start).to.be.at.least(190);
      expect(logs.info.join()).to.contain("br2");
      expect(logs.warn).to.eql([]);
    });

    it('should make the stopped sibling restart on its next apply, also when it gets the same addresses back', async() => {
      const state = {ip6: [`${A}/64`, `${B}/64`]};
      const stopped = new StubbedDNSPlugin("br2");
      stopped._getInstancePid = async () => '200';
      stopped._killInstancePid = async () => { events.push("kill br2"); return true; };
      siblings.br2 = stopped;
      interfaces.br2 = {getIPv6Addresses: async () => [`${B}/64`]};
      expect(stopped._updateBindState(7, state)).to.be.true;
      expect(stopped._updateBindState(7, state)).to.be.false;
      ss([{addr: A, pids: ['200']}], []);
      await plugin._releaseStaleSiblingListeners([`${A}/64`]);
      expect(stopped._updateBindState(7, state)).to.be.true;
    });

    it('should keep the bind state of a sibling that was not stopped', async() => {
      sibling("br2", {pid: '200', addrs: [`${A}/64`]});
      siblings.br2._bindState = "kept";
      ss([{addr: A, pids: ['200']}], []);
      await plugin._releaseStaleSiblingListeners([`${A}/64`]);
      expect(siblings.br2._bindState).to.equal("kept");
      sibling("br3", {pid: '300', addrs: [], kill: false});
      siblings.br3._bindState = "kept";
      ss([{addr: B, pids: ['300']}], [{addr: B, pids: ['300']}]);
      await plugin._releaseStaleSiblingListeners([`${B}/64`]);
      expect(siblings.br3._bindState).to.equal("kept");
    });

    it('should stop a sibling once when it keeps two addresses', async() => {
      sibling("br2", {pid: '200', addrs: []});
      ss([{addr: A, pids: ['200']}, {addr: B, pids: ['200']}], []);
      await plugin._releaseStaleSiblingListeners([`${A}/64`, `${B}/64`]);
      expect(events.filter(e => e.startsWith("kill"))).to.eql(["kill br2"]);
    });

    it('should not stop a sibling whose bridge still carries the address', async() => {
      sibling("br2", {pid: '200', addrs: [`${A}/64`]});
      ss([{addr: A, pids: ['200']}]);
      await plugin._releaseStaleSiblingListeners([`${A}/64`]);
      expect(events).to.eql(["ss"]);
      expect(logs.warn).to.have.lengthOf(1);
    });

    it('should not stop a sibling whose addresses cannot be read', async() => {
      sibling("br2", {pid: '200', addrs: null});
      ss([{addr: A, pids: ['200']}]);
      await plugin._releaseStaleSiblingListeners([`${A}/64`]);
      expect(events).to.eql(["ss"]);
    });

    it('should warn and stop nothing for a listener that is no instance of ours', async() => {
      sibling("br2", {pid: '200', addrs: []});
      ss([{addr: A, pids: ['999']}]);
      await plugin._releaseStaleSiblingListeners([`${A}/64`]);
      expect(events).to.eql(["ss"]);
      expect(logs.warn).to.have.lengthOf(1);
      expect(logs.warn[0]).to.contain("999");
    });

    it('should not stop its own dnsmasq, or a listener on an address it does not bind', async() => {
      sibling("br2", {pid: '200', addrs: []});
      ss([{addr: A, pids: ['100']}, {addr: B, pids: ['200']}]);
      await plugin._releaseStaleSiblingListeners([`${A}/64`]);
      expect(events).to.eql(["ss"]);
    });

    it('should do nothing when ss fails', async() => {
      sibling("br2", {pid: '200', addrs: []});
      ss(null);
      await plugin._releaseStaleSiblingListeners([`${A}/64`]);
      expect(events).to.eql(["ss"]);
    });

    it('should not check again, or restart anything, when stopping the sibling fails', async() => {
      sibling("br2", {pid: '200', addrs: [], kill: false});
      ss([{addr: A, pids: ['200']}]);
      plugin._restartService = () => { events.push("restart service"); };
      await plugin._releaseStaleSiblingListeners([`${A}/64`]);
      expect(events).to.eql(["ss", "kill br2"]);
    });

    it('should warn when the socket is still there after the polls, and go on', async() => {
      sibling("br2", {pid: '200', addrs: []});
      ss([{addr: A, pids: ['200']}]);
      await plugin._releaseStaleSiblingListeners([`${A}/64`]);
      expect(events).to.eql(["ss", "kill br2", "ss", "ss", "ss", "ss", "ss"]);
      expect(logs.warn).to.have.lengthOf(1);
      expect(logs.warn[0]).to.contain("still there");
    });

    it('should say so, not that the socket was gone, when ss fails while waiting for it', async() => {
      sibling("br2", {pid: '200', addrs: []});
      ss([{addr: A, pids: ['200']}], null);
      await plugin._releaseStaleSiblingListeners([`${A}/64`]);
      expect(logs.info.join()).to.contain("not checked");
      expect(logs.info.join()).to.not.contain("was gone");
    });

    it('should release before the instance restarts, when its bind state changes', async() => {
      const intf = {
        networkConfig: {enabled: true, meta: {uuid: "uuid-1"}},
        isInterfacePresent: async () => true,
        state: async () => ({ip6: [`${A}/64`]}),
        _publishChangeTo() {},
      };
      interfaces.br1 = intf;
      plugin.subscribeChangeFrom = () => {};
      plugin.prepareEnvironment = async () => {};
      plugin.writeDNSConfFile = async () => false;
      plugin._releaseStaleSiblingListeners = async (ip6s) => { events.push(`release ${ip6s.join()}`); };
      plugin._restartInstance = async () => { events.push("restart instance"); };
      plugin._restartService = () => { events.push("restart service"); };
      const origAccess = fs.accessAsync;
      fs.accessAsync = async () => {};
      try {
        await plugin.apply();
      } finally {
        fs.accessAsync = origAccess;
      }
      expect(events).to.eql([`release ${A}/64`, "restart instance"]);
    });
  });
});
