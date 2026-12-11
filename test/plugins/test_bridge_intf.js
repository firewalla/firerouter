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

'use strict'

let chai = require('chai');
let expect = chai.expect;

const stub = require('./stub_exec.js');
const BridgeInterfacePlugin = stub.load(require.resolve('../../plugins/interface/bridge_intf_plugin.js'));
const pl = require('../../plugins/plugin_loader.js');
const fsp = require('fs').promises;

describe('Test bridge interface plugin', function(){
  this.timeout(30000);

  beforeEach(() => stub.reset());

  describe('stp port status', function(){
    it('should read the port status through mstpctl showportdetail', async()=> {
      const plugin = stub.build(BridgeInterfacePlugin, "br0", {intf: ["eth1", "eth2"], enabled: true});
      await plugin.getStpPortStatus();
      const cmds = stub.matching("mstpctl");
      expect(cmds.length).to.be.equal(1);
      expect(cmds[0]).to.match(/^sudo \S+\/mstpctl showportdetail br0$/);
    });
  });

  describe('stp apply', function(){
    const origGetPluginInstance = pl.getPluginInstance;
    const origReaddir = fsp.readdir;
    const member = { isInterfacePresent: async () => true };

    beforeEach(() => {
      pl.getPluginInstance = () => member;
      fsp.readdir = async () => [];
    });
    afterEach(() => {
      pl.getPluginInstance = origGetPluginInstance;
      fsp.readdir = origReaddir;
    });

    // stpState is what /sys/class/net/br0/bridge/stp_state reads, null when it can't be read
    function build(extra, stpState = null) {
      const plugin = stub.build(BridgeInterfacePlugin, "br0",
        Object.assign({intf: ["eth1", "eth2"], enabled: true}, extra));
      plugin.subscribeChangeFrom = () => {};
      plugin._getSysFSClassNetValueOf = async (intf, key) => (intf === "br0" && key === "bridge/stp_state") ? stpState : null;
      plugin._stateSync = {
        startMonitor: async () => {}, stopMonitor: async () => {}, syncInitialPortStates: async () => {},
        addVlanPort: async (port, add) => { await add(); },
      };
      return plugin;
    }

    describe('running bridge', function(){
      it('should not toggle stp when mstpd runs the bridge', async()=> {
        stub.outputFor("showbridge br0 enabled", "yes\n");
        expect(await build({}, "2").createInterface()).to.be.equal(true);
        expect(stub.matching("brctl stp br0")).to.be.deep.equal([]);
      });

      it('should toggle stp off then on when mstpd has the bridge disabled', async()=> {
        stub.outputFor("showbridge br0 enabled", "no\n");
        await build({}, "2").createInterface();
        expect(stub.matching("brctl stp br0")).to.be.deep.equal(["sudo brctl stp br0 off", "sudo brctl stp br0 on"]);
      });

      it('should toggle stp off then on for kernel stp', async()=> {
        await build({}, "1").createInterface();
        expect(stub.matching("brctl stp br0")).to.be.deep.equal(["sudo brctl stp br0 off", "sudo brctl stp br0 on"]);
        expect(stub.matching("showbridge")).to.be.deep.equal([]);
      });

      it('should toggle stp when the state cannot be read', async()=> {
        await build({}, null).createInterface();
        expect(stub.matching("brctl stp br0")).to.be.deep.equal(["sudo brctl stp br0 off", "sudo brctl stp br0 on"]);
      });

      it('should toggle stp when showbridge fails', async()=> {
        stub.failOn("showbridge");
        await build({}, "2").createInterface();
        expect(stub.matching("brctl stp br0")).to.be.deep.equal(["sudo brctl stp br0 off", "sudo brctl stp br0 on"]);
      });
    });

    describe('mixed bridge with a vlan member', function(){
      function holdAdds(plugin) {
        const held = [];
        plugin._stateSync.addVlanPort = async (port, add) => { held.push(port); await add(); };
        return held;
      }

      it('should add a VLAN member through the hold-down path and the other members directly', async()=> {
        const plugin = build({intf: ["eth2", "eth3", "eth0.3999"]}, "1");
        const held = holdAdds(plugin);
        await plugin.createInterface();
        expect(held).to.be.deep.equal(["eth0.3999"]);
        expect(stub.matching("brctl addif br0").length).to.be.equal(3);
      });

      it('should leave a VLAN member already in the bridge alone', async()=> {
        fsp.readdir = async () => ["eth0.3999"];
        const plugin = build({intf: ["eth2", "eth3", "eth0.3999"]}, "1");
        const held = holdAdds(plugin);
        await plugin.createInterface();
        expect(held).to.be.deep.equal([]);
        expect(stub.matching("brctl addif br0 eth0.3999")).to.be.deep.equal([]);
      });

      it('should add VLAN members directly when mstpd does not run the bridge', async()=> {
        const stpOff = build({intf: ["eth2", "eth0.3999"], stp: false}, "1");
        const heldOff = holdAdds(stpOff);
        await stpOff.createInterface();
        const allVlan = build({intf: ["eth1.10", "eth2.10"]}, "1");
        const heldVlan = holdAdds(allVlan);
        await allVlan.createInterface();
        expect(heldOff.concat(heldVlan)).to.be.deep.equal([]);
        expect(stub.matching("brctl addif br0 eth0.3999").length).to.be.equal(1);
        expect(stub.matching("brctl addif br0 eth1.10").length).to.be.equal(1);
      });

    });

    describe('priority', function(){
      const setter = "mstpctl settreeprio br0 0 0";

      it('should set priority 0 after stp is turned on', async()=> {
        await build({}, "1").createInterface();
        const on = stub.calls.indexOf("sudo brctl stp br0 on");
        const prio = stub.calls.findIndex(c => c.endsWith(setter));
        expect(on).to.be.at.least(0);
        expect(prio).to.be.above(on);
      });

      it('should set priority 0 when the toggle is skipped', async()=> {
        stub.outputFor("showbridge br0 enabled", "yes\n");
        await build({}, "2").createInterface();
        expect(stub.matching(setter).length).to.be.equal(1);
      });

      it('should not set priority when stp is disabled', async()=> {
        await build({stp: false}).createInterface();
        expect(stub.matching("settreeprio")).to.be.deep.equal([]);
      });

      it('should not set priority on a single member bridge', async()=> {
        await build({intf: ["eth1"]}).createInterface();
        expect(stub.matching("settreeprio")).to.be.deep.equal([]);
      });

      it('should not set priority on a vlan bridge', async()=> {
        await build({intf: ["eth1.10", "eth2.10"]}).createInterface();
        expect(stub.matching("settreeprio")).to.be.deep.equal([]);
      });

      it('should still apply when the setter fails', async()=> {
        stub.failOn("settreeprio");
        expect(await build({}, "1").createInterface()).to.be.equal(true);
        expect(stub.matching("settreeprio").length).to.be.equal(1);
        expect(stub.matching("ip link set dev br0 up").length).to.be.equal(1);
      });
    });
  });

  describe('port state reads', function(){
    const { BridgePortStateSync } = BridgeInterfacePlugin;
    const origReadFile = fsp.readFile;
    const origReaddir = fsp.readdir;
    const origReadlink = fsp.readlink;
    // /sys/class/net/<bridge>/brif/<port>/state contents by "<bridge>/<port>", a missing key fails the read
    let states;

    beforeEach(() => {
      states = {};
      fsp.readFile = async (file) => {
        const m = file.match(/^\/sys\/class\/net\/([^/]+)\/brif\/([^/]+)\/state$/);
        const raw = m && states[`${m[1]}/${m[2]}`];
        if (raw === undefined)
          throw new Error(`ENOENT: ${file}`);
        return raw;
      };
    });
    afterEach(() => {
      fsp.readFile = origReadFile;
      fsp.readdir = origReaddir;
      fsp.readlink = origReadlink;
    });

    describe('readBrifState', function(){
      it('should return the state number', async()=> {
        states["br0/eth1"] = "3\n";
        expect(await BridgePortStateSync.readBrifState("br0", "eth1")).to.be.equal(3);
        states["br0/eth1"] = "0\n";
        expect(await BridgePortStateSync.readBrifState("br0", "eth1")).to.be.equal(0);
      });

      it('should return undefined when the read fails', async()=> {
        expect(await BridgePortStateSync.readBrifState("br0", "eth9")).to.be.equal(undefined);
      });
    });

    describe('getNativeBridgePortState', function(){
      beforeEach(() => {
        fsp.readlink = async (file) => file === "/sys/class/net/eth1/master" ? "../br0" : (() => { throw new Error("ENOENT"); })();
      });

      it('should read the state through the native bridge', async()=> {
        states["br0/eth1"] = "4\n";
        expect(await BridgePortStateSync.getNativeBridgePortState("eth1")).to.be.equal(4);
      });

      it('should return null without a native bridge', async()=> {
        expect(await BridgePortStateSync.getNativeBridgePortState("eth2")).to.be.equal(null);
      });

      it('should return undefined when the state cannot be read', async()=> {
        expect(await BridgePortStateSync.getNativeBridgePortState("eth1")).to.be.equal(undefined);
      });
    });

    describe('applyVlanPortStates', function(){
      beforeEach(() => {
        fsp.readdir = async () => ["eth0", "eth1", "eth1.10", "eth2.10"];
        fsp.readlink = async () => "../br1";
      });

      it('should skip a vlan port already at the target state', async()=> {
        states["br1/eth1.10"] = "3\n";
        await BridgePortStateSync.applyVlanPortStates("eth1", 3);
        expect(stub.matching("bridge link set")).to.be.deep.equal([]);
      });

      it('should set forwarding when the vlan port differs', async()=> {
        states["br1/eth1.10"] = "0\n";
        await BridgePortStateSync.applyVlanPortStates("eth1", 3);
        expect(stub.matching("bridge link set")).to.be.deep.equal(["sudo bridge link set dev eth1.10 state forwarding"]);
      });

      it('should collapse every other state to disabled', async()=> {
        for (const stpState of [1, 2, 4]) {
          stub.reset();
          states["br1/eth1.10"] = "3\n";
          await BridgePortStateSync.applyVlanPortStates("eth1", stpState);
          expect(stub.matching("bridge link set")).to.be.deep.equal(["sudo bridge link set dev eth1.10 state disabled"]);
        }
      });

      it('should skip a disabled vlan port when the target is disabled', async()=> {
        states["br1/eth1.10"] = "0\n";
        await BridgePortStateSync.applyVlanPortStates("eth1", 4);
        expect(stub.matching("bridge link set")).to.be.deep.equal([]);
      });

      it('should set the state when the vlan port state cannot be read', async()=> {
        await BridgePortStateSync.applyVlanPortStates("eth1", 3);
        expect(stub.matching("bridge link set")).to.be.deep.equal(["sudo bridge link set dev eth1.10 state forwarding"]);
      });
    });
  });

  describe('port state events', function(){
    const { BridgePortStateSync } = BridgeInterfacePlugin;
    const era = require('../../event/EventRequestApi.js');
    const origAddStateEvent = era.addStateEvent;
    // addStateEvent arguments: [state_type, state_key, state_value, labels, ts]
    let events, logs;
    const syncs = [];

    // `bridge monitor link` lines of a member port, in the common format and in the one with the
    // extra "state <ADMIN-STATE>" token after the ifname (iproute2 on gold)
    const line = (port, state, master = "br0") =>
      `4: ${port}: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master ${master} state ${state} priority 32 cost 4`;
    const goldLine = (port, state) =>
      `4: ${port} state UP : <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master br0 state ${state} priority 32 cost 4`;

    const origConfirmMs = BridgePortStateSync.BLOCK_CONFIRM_MS;
    // what `mstpctl showportdetail br0 <port>` prints for the port's role and state
    const portDetail = (port, role, state) =>
      `br0:${port} CIST info\n  enabled            yes                     role                 ${role}\n` +
      `  port id            8.003                   state                ${state}\n`;
    const settle = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));

    beforeEach(() => {
      events = [];
      logs = {info: [], warn: []};
      era.addStateEvent = async (...args) => { events.push(args); };
      // a discarding waits this long before mstpd's role is read
      BridgePortStateSync.BLOCK_CONFIRM_MS = 10;
    });
    afterEach(() => {
      era.addStateEvent = origAddStateEvent;
      BridgePortStateSync.BLOCK_CONFIRM_MS = origConfirmMs;
      for (const sync of syncs.splice(0))
        for (const pending of sync._pendingBlocks.values()) clearTimeout(pending.timer);
    });

    function newSync() {
      const log = {info: m => logs.info.push(m), warn: m => logs.warn.push(m), debug: () => {}};
      const sync = new BridgePortStateSync("br0", log);
      syncs.push(sync);
      sync.applied = [];
      sync._scheduleApply = (port, stateNum) => sync.applied.push([port, stateNum]);
      return sync;
    }

    // a port already seen at this state, whose last message was that state
    function seed(sync, port, state) {
      sync._lastStates.set(port, state);
      sync._reportedStates.set(port, state);
    }

    function feed(sync, ...lines) {
      for (const l of lines)
        sync._handleLine(l);
    }

    const common = {bridge: "br0", port: "eth2", ok_value: 0, no_error: 1};

    describe('mapping', function(){
      // kernel state name -> [state name, state_value]
      const table = {
        forwarding: ["forwarding", 0],
        blocking: ["discarding", 2],
        listening: ["discarding", 2],
      };
      for (const kernel of Object.keys(table)) {
        it(`should publish kernel ${kernel} as ${table[kernel][0]} (${table[kernel][1]})`, async()=> {
          const [name, value] = table[kernel];
          stub.outputFor("showportdetail", portDetail("eth2", "Alternate", "discarding"));
          const sync = newSync();
          // the old state differs from the new one in both name and value
          const old = name === "discarding" ? "forwarding" : "discarding";
          seed(sync, "eth2", old);
          feed(sync, line("eth2", kernel));
          // a discarding is held back until mstpd's role is read
          if (name === "discarding") {
            expect(events).to.be.deep.equal([]);
            await settle();
          }
          expect(events.length).to.be.equal(1);
          expect(events[0].slice(0, 3)).to.be.deep.equal(["bridge_port_stp_state", "eth2", value]);
          const role = name === "discarding" ? {role: "alternate"} : {};
          expect(events[0][3]).to.be.deep.equal(Object.assign({current_state: name, last_state: old}, common, role));
        });
      }
    });

    describe('learning', function(){
      it('should not publish learning', ()=> {
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "learning"));
        expect(events).to.be.deep.equal([]);
      });

      it('should publish nothing for forwarding -> learning -> forwarding', ()=> {
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "learning"), line("eth2", "forwarding"));
        expect(events).to.be.deep.equal([]);
      });

      it('should publish a forwarding baseline for a port first seen learning', ()=> {
        const sync = newSync();
        feed(sync, line("eth2", "learning"), line("eth2", "forwarding"));
        expect(events.map(e => [e[3].current_state, e[3].last_state])).to.be.deep.equal([["forwarding", null]]);
      });

      it('should publish a resume as discarding -> forwarding, learning in between', async()=> {
        stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking"));
        await settle();
        feed(sync, line("eth2", "learning"), line("eth2", "forwarding"));
        expect(events.map(e => [e[3].current_state, e[3].last_state])).to.be.deep.equal([
          ["discarding", "forwarding"], ["forwarding", "discarding"],
        ]);
      });

      it('should keep a blocked port blocked while it is down, and publish the resume when it comes back forwarding', async()=> {
        stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking"));
        await settle();
        feed(sync, line("eth2", "disabled"), line("eth2", "forwarding"));
        expect(events.map(e => [e[3].current_state, e[3].last_state])).to.be.deep.equal([
          ["discarding", "forwarding"], ["forwarding", "discarding"],
        ]);
        expect(sync._lastStates.get("eth2")).to.be.equal("forwarding");
      });
    });

    describe('disabled', function(){
      // states that are kept but not published: the state is recorded, no event
      for (const kernel of ["disabled", "learning"]) {
        it(`should record kernel ${kernel} without publishing it`, ()=> {
          const sync = newSync();
          seed(sync, "eth2", "forwarding");
          feed(sync, line("eth2", kernel));
          expect(events).to.be.deep.equal([]);
          expect(sync._lastStates.get("eth2")).to.be.equal(kernel);
        });
      }

      it('should publish nothing when an unblocked port goes down and comes back', ()=> {
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "disabled"), line("eth2", "forwarding"));
        expect(events).to.be.deep.equal([]);
      });

      it('should publish a forwarding baseline for a port first seen disabled, and nothing at its forwarding', ()=> {
        const sync = newSync();
        feed(sync, line("eth2", "disabled"));
        expect(events.map(e => [e[3].current_state, e[3].last_state])).to.be.deep.equal([["forwarding", null]]);
        feed(sync, line("eth2", "forwarding"));
        expect(events).to.have.length(1);
      });

      for (const first of ["disabled", "learning"]) {
        it(`should publish a block of a port first seen ${first} as a change from forwarding`, async()=> {
          stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
          const sync = newSync();
          feed(sync, line("eth2", first), line("eth2", "blocking"));
          await settle();
          expect(events.map(e => [e[3].current_state, e[3].last_state, e[3].role])).to.be.deep.equal([
            ["forwarding", null, undefined], ["discarding", "forwarding", "backup"],
          ]);
        });
      }

      it('should publish a port first seen blocked as its first state', async()=> {
        stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
        const sync = newSync();
        feed(sync, line("eth2", "blocking"));
        await settle();
        expect(events.map(e => [e[3].current_state, e[3].last_state, e[3].role])).to.be.deep.equal([["discarding", null, "backup"]]);
      });
    });

    describe('edge ports of APs', function(){
      const origAccess = fsp.access;
      beforeEach(() => {
        stub.reset();
        // only wlan5g_a and its WDS station interface are wireless
        fsp.access = async (p) => {
          if (/\/(wlan5g_a|wlan5g_a\.sta1)\/phy80211$/.test(p)) return;
          throw new Error("ENOENT");
        };
      });
      afterEach(() => { fsp.access = origAccess; });
      const settle = () => new Promise(resolve => setImmediate(resolve));

      it('should set an AP port that comes back blocking as an edge port', async()=> {
        const sync = newSync();
        feed(sync, line("wlan5g_a", "disabled"), line("wlan5g_a", "blocking"));
        await settle();
        expect(stub.matching("mstpctl setportadminedge br0 wlan5g_a yes").length).to.be.equal(1);
        expect(stub.matching("mstpctl setportbpdufilter br0 wlan5g_a yes").length).to.be.equal(1);
      });

      it('should set it again once, after the monitor restarted with a recreated bridge', async()=> {
        const sync = newSync();
        feed(sync, line("wlan5g_a", "blocking"));
        await settle();
        feed(sync, line("wlan5g_a", "blocking"));
        await settle();
        expect(stub.matching("setportadminedge").length).to.be.equal(1);
        await sync.stopMonitor();
        feed(sync, line("wlan5g_a", "blocking"));
        await settle();
        expect(stub.matching("setportadminedge").length).to.be.equal(2);
      });

      it('should set it again after it left the bridge', async()=> {
        const sync = newSync();
        feed(sync, line("wlan5g_a", "blocking"));
        await settle();
        feed(sync, "Deleted 14: wlan5g_a: <BROADCAST,MULTICAST> mtu 1500 state DOWN ");
        feed(sync, line("wlan5g_a", "blocking"));
        await settle();
        expect(stub.matching("setportadminedge").length).to.be.equal(2);
      });

      it('should leave wired ports, WDS station interfaces and ports in other states', async()=> {
        const sync = newSync();
        feed(sync, line("eth2", "blocking"), line("wlan5g_a.sta1", "blocking"), line("wlan5g_a", "forwarding"), line("wlan5g_a", "learning"));
        await settle();
        expect(stub.matching("setportadminedge").length).to.be.equal(0);
        expect(stub.matching("setportbpdufilter").length).to.be.equal(0);
      });
    });

    describe('BPDU filter on VLAN members', function(){
      const origReaddir = fsp.readdir;
      const origAccess = fsp.access;
      const origBase = BridgePortStateSync.RETRY_BASE_MS;
      const origReadFile = fsp.readFile;
      const origPath = process.env.PATH;
      const fs = require('fs');
      const os = require('os');
      const path = require('path');
      const wait = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
      const bpdu = "mstpctl setportbpdufilter";
      const lowers = {"eth1.100": "eth1", "eth2.200": "eth2"};
      const goldVlanLine = (port, lower, state) =>
        `5: ${port} state UP @${lower}: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master br0 state ${state} priority 32 cost 4`;
      const vlanLine = (port, lower, state) =>
        `5: ${port}@${lower}: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master br0 state ${state} priority 32 cost 4`;
      let dir;
      const monitored = [];

      before(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-bridge-"));
        fs.writeFileSync(path.join(dir, "bridge"), "#!/bin/sh\nexec sleep 30\n", {mode: 0o755});
      });
      after(() => {
        fs.unlinkSync(path.join(dir, "bridge"));
        fs.rmdirSync(dir);
      });
      beforeEach(() => {
        stub.reset();
        fsp.readdir = async (p) => {
          const m = p.match(/^\/sys\/class\/net\/([^/]+)\/$/);
          if (m && lowers[m[1]])
            return ["address", `lower_${lowers[m[1]]}`, "master"];
          if (m && m[1] === "wlan5g_a.sta1")
            return ["address", "master"];
          throw new Error(`ENOENT: ${p}`);
        };
        fsp.access = async () => { throw new Error("ENOENT"); };
        BridgePortStateSync.RETRY_BASE_MS = 5;
      });
      afterEach(async () => {
        for (const sync of monitored.splice(0))
          await sync.stopMonitor();
        fsp.readdir = origReaddir;
        fsp.access = origAccess;
        fsp.readFile = origReadFile;
        process.env.PATH = origPath;
        BridgePortStateSync.RETRY_BASE_MS = origBase;
      });

      it('should filter every VLAN member in a mixed bridge, including a forwarding LAN port', async()=> {
        const sync = newSync();
        feed(sync, goldVlanLine("eth1.100", "eth1", "blocking"), vlanLine("eth2.200", "eth2", "forwarding"));
        await wait(20);
        expect(stub.matching("setportbpdufilter").map(c => c.split(" ").slice(-3).join(" ")).sort()).to.be.deep.equal([
          "br0 eth1.100 yes", "br0 eth2.200 yes",
        ]);
        expect(stub.matching("setportadminedge").map(c => c.split(" ").slice(-3).join(" ")).sort()).to.be.deep.equal([
          "br0 eth1.100 yes", "br0 eth2.200 yes",
        ]);
      });

      it('should set the filter on a VLAN member already in the bridge', async()=> {
        process.env.PATH = `${dir}${path.delimiter}${origPath}`;
        fsp.readFile = async () => "3\n";
        const sync = newSync();
        monitored.push(sync);
        await sync.startMonitor(["eth2", "eth1.100"]);
        await wait(20);
        expect(stub.matching("mstpctl set").map(c => c.replace(/^sudo \S+\/mstpctl /, ""))).to.be.deep.equal([
          "setportbpdufilter br0 eth1.100 yes", "setportadminedge br0 eth1.100 yes",
        ]);
      });

      it('should set it again after the port is disabled, detached or the monitor restarts', async()=> {
        const sync = newSync();
        feed(sync, goldVlanLine("eth1.100", "eth1", "blocking"));
        await wait(20);
        feed(sync, goldVlanLine("eth1.100", "eth1", "disabled"), goldVlanLine("eth1.100", "eth1", "blocking"));
        await wait(20);
        expect(stub.matching(bpdu).length).to.be.equal(1);
        feed(sync, "Deleted 5: eth1.100 state DOWN @eth1: <BROADCAST,MULTICAST> mtu 1500 state DOWN ");
        feed(sync, goldVlanLine("eth1.100", "eth1", "blocking"));
        await wait(20);
        expect(stub.matching(bpdu).length).to.be.equal(2);
        process.env.PATH = `${dir}${path.delimiter}${origPath}`;
        fsp.readFile = async () => "3\n";
        monitored.push(sync);
        await sync.startMonitor(["eth1.100"]);
        await wait(20);
        expect(stub.matching(bpdu).length).to.be.equal(3);
      });

      it('should leave wired ports and VLAN-looking interfaces without a lower device alone', async()=> {
        const sync = newSync();
        feed(sync, goldVlanLine("eth9.100", "eth9", "blocking"), line("eth2", "blocking"), line("wlan5g_a.sta1", "blocking"));
        await wait(20);
        expect(stub.matching(bpdu)).to.be.deep.equal([]);
        expect(stub.matching("setportadminedge")).to.be.deep.equal([]);
      });

      it('should retry until mstpd knows the VLAN port', async()=> {
        stub.failOn("setportbpdufilter", 2);
        const sync = newSync();
        feed(sync, goldVlanLine("eth1.100", "eth1", "blocking"));
        await wait(100);
        expect(stub.matching(bpdu).length).to.be.equal(3);
        expect(stub.matching("setportadminedge br0 eth1.100 yes").length).to.be.equal(1);
        expect(logs.warn).to.be.deep.equal([]);
      });

      it('should give up after bounded retries and try again at the next port-up', async()=> {
        stub.failOn("setportbpdufilter");
        const sync = newSync();
        feed(sync, goldVlanLine("eth1.100", "eth1", "blocking"));
        await wait(100);
        expect(stub.matching(bpdu).length).to.be.equal(BridgePortStateSync.RETRY_MAX + 1);
        expect(stub.matching("setportadminedge")).to.be.deep.equal([]);
        expect(logs.warn.length).to.be.equal(1);
        stub.reset();
        feed(sync, goldVlanLine("eth1.100", "eth1", "blocking"));
        await wait(20);
        expect(stub.matching(bpdu).length).to.be.equal(1);
      });

      it('should stop retrying after the VLAN member leaves the bridge', async()=> {
        stub.failOn("setportbpdufilter");
        const sync = newSync();
        feed(sync, goldVlanLine("eth1.100", "eth1", "blocking"));
        await wait(0);
        feed(sync, "Deleted 5: eth1.100 state DOWN @eth1: <BROADCAST,MULTICAST> mtu 1500 state DOWN ");
        await wait(50);
        expect(stub.matching(bpdu).length).to.be.equal(1);
        expect(logs.warn).to.be.deep.equal([]);
      });

      it('should stop retrying when the monitor stops, warning once', async()=> {
        stub.failOn("setportbpdufilter");
        const sync = newSync();
        process.env.PATH = `${dir}${path.delimiter}${origPath}`;
        await sync.startMonitor([]);
        feed(sync, goldVlanLine("eth1.100", "eth1", "blocking"));
        await wait(0);
        await sync.stopMonitor();
        await wait(50);
        expect(stub.matching(bpdu).length).to.be.equal(1);
        expect(logs.warn.length).to.be.equal(1);
      });

      it('should not let a retry of an earlier join write for a port that joined again', async()=> {
        stub.failOn("setportbpdufilter", 1);
        const sync = newSync();
        feed(sync, goldVlanLine("eth1.100", "eth1", "blocking"));
        await wait(0);
        feed(sync, "Deleted 5: eth1.100 state DOWN @eth1: <BROADCAST,MULTICAST> mtu 1500 state DOWN ");
        feed(sync, goldVlanLine("eth1.100", "eth1", "blocking"));
        await wait(50);
        expect(stub.matching(bpdu).length).to.be.equal(2);
        expect(stub.matching("setportadminedge br0 eth1.100 yes").length).to.be.equal(1);
      });
    });

    describe('joining the bridge', function(){
      const origReaddir = fsp.readdir;
      const origReadFile = fsp.readFile;
      const origBase = BridgePortStateSync.RETRY_BASE_MS;
      const bpdu = "mstpctl setportbpdufilter";
      const goldVlanLine = (port, lower, state) =>
        `5: ${port} state UP @${lower}: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master br0 state ${state} priority 32 cost 4`;
      const addif = "sudo brctl addif br0 eth1.100";
      const added = async () => { stub.calls.push(addif); return true; };
      const ofPort = () => stub.calls.filter(c => c.includes("eth1.100")).map(c => c.replace(/^sudo \S+\/mstpctl /, "mstpctl "));

      beforeEach(() => {
        stub.reset();
        fsp.readdir = async () => ["address", "lower_eth1", "master"];
        fsp.readFile = async () => "0x1003\n";
        BridgePortStateSync.RETRY_BASE_MS = 5;
      });
      afterEach(() => {
        fsp.readdir = origReaddir;
        fsp.readFile = origReadFile;
        BridgePortStateSync.RETRY_BASE_MS = origBase;
      });

      it('should hold the port down until its filter and edge are set', async()=> {
        await newSync().addVlanPort("eth1.100", added);
        expect(ofPort()).to.be.deep.equal([
          "sudo ip link set dev eth1.100 down", addif,
          "mstpctl setportbpdufilter br0 eth1.100 yes", "mstpctl setportadminedge br0 eth1.100 yes",
          "sudo ip link set dev eth1.100 up",
        ]);
      });

      it('should wait for a write the monitor started while the port was being added', async()=> {
        const sync = newSync();
        await sync.addVlanPort("eth1.100", async () => {
          stub.calls.push(addif);
          feed(sync, goldVlanLine("eth1.100", "eth1", "disabled"));
          return true;
        });
        expect(ofPort()).to.be.deep.equal([
          "sudo ip link set dev eth1.100 down", addif,
          "mstpctl setportbpdufilter br0 eth1.100 yes", "mstpctl setportadminedge br0 eth1.100 yes",
          "sudo ip link set dev eth1.100 up",
        ]);
      });

      it('should leave a port down that the config keeps disabled', async()=> {
        fsp.readFile = async () => "0x1002\n";
        await newSync().addVlanPort("eth1.100", added);
        expect(ofPort()).to.be.deep.equal([
          addif, "mstpctl setportbpdufilter br0 eth1.100 yes", "mstpctl setportadminedge br0 eth1.100 yes",
        ]);
      });

      it('should write again for a port the monitor remembers from before it left the bridge', async()=> {
        const sync = newSync();
        await sync.addVlanPort("eth1.100", added);
        await sync.addVlanPort("eth1.100", added);
        expect(stub.matching(bpdu).length).to.be.equal(2);
      });

      it('should bring the port up and write nothing when it could not be added', async()=> {
        await newSync().addVlanPort("eth1.100", async () => false);
        expect(ofPort()).to.be.deep.equal(["sudo ip link set dev eth1.100 down", "sudo ip link set dev eth1.100 up"]);
        expect(logs.warn).to.be.deep.equal([]);
      });

      it('should bring the port up when the filter never lands, warning once', async()=> {
        stub.failOn("setportbpdufilter");
        await newSync().addVlanPort("eth1.100", added);
        expect(ofPort().pop()).to.be.equal("sudo ip link set dev eth1.100 up");
        expect(logs.warn.length).to.be.equal(1);
      });

      it('should go on when the port cannot be put down', async()=> {
        stub.failOn("link set dev eth1.100 down");
        await newSync().addVlanPort("eth1.100", added);
        expect(stub.matching(bpdu).length).to.be.equal(1);
        expect(ofPort().pop()).to.be.equal("sudo ip link set dev eth1.100 up");
      });

      it('should warn when the port cannot be brought up', async()=> {
        stub.failOn("link set dev eth1.100 up");
        await newSync().addVlanPort("eth1.100", added);
        expect(logs.warn.length).to.be.equal(1);
      });
    });

    describe('first sighting and change', function(){
      const kernelLines = () => logs.info.filter(m => m.includes("(kernel"));

      it('should publish a port seen for the first time as its initial state', async()=> {
        stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
        const sync = newSync();
        feed(sync, line("eth2", "forwarding"));
        expect(events.length).to.be.equal(1);
        expect(events[0].slice(0, 3)).to.be.deep.equal(["bridge_port_stp_state", "eth2", 0]);
        expect(events[0][3]).to.be.deep.equal(Object.assign({current_state: "forwarding", last_state: null}, common));
        expect(kernelLines()).to.be.deep.equal(["bridge port br0:eth2 forwarding (kernel forwarding)"]);
        // the change behind it is one message that names the state it came from
        feed(sync, line("eth2", "blocking"));
        await settle();
        expect(events.length).to.be.equal(2);
        expect(events[1][3]).to.be.deep.equal(Object.assign({current_state: "discarding", last_state: "forwarding", role: "backup"}, common));
      });

      it('should publish a change as one message', async()=> {
        stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking"));
        await settle();
        expect(events.length).to.be.equal(1);
        expect(events[0][3]).to.be.deep.equal(Object.assign({current_state: "discarding", last_state: "forwarding", role: "backup"}, common));
      });

      it('should log the kernel word once per change', ()=> {
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "listening"), line("eth2", "blocking"));
        expect(kernelLines()).to.be.deep.equal(["bridge port br0:eth2 forwarding -> discarding (kernel listening)"]);
      });
    });

    describe('loop block confirmation', function(){
      const mstpctlCalls = () => stub.matching("showportdetail");

      for (const role of ["Alternate", "Backup"]) {
        it(`should publish a discarding that mstpd still has as ${role.toLowerCase()}, with the role`, async()=> {
          stub.outputFor("showportdetail", portDetail("eth2", role, "discarding"));
          const sync = newSync();
          seed(sync, "eth2", "forwarding");
          feed(sync, line("eth2", "blocking"));
          await settle();
          expect(events.length).to.be.equal(1);
          expect(events[0][3].role).to.be.equal(role.toLowerCase());
          expect(mstpctlCalls().length).to.be.equal(1);
          expect(mstpctlCalls()[0]).to.match(/^sudo \S+\/mstpctl showportdetail br0 eth2$/);
        });
      }

      for (const role of ["Designated", "Root", "Disabled"]) {
        it(`should not publish a discarding that mstpd has as ${role.toLowerCase()}`, async()=> {
          stub.outputFor("showportdetail", portDetail("eth2", role, "discarding"));
          const sync = newSync();
          seed(sync, "eth2", "forwarding");
          feed(sync, line("eth2", "blocking"));
          await settle(150);
          expect(events).to.be.deep.equal([]);
          expect(logs.info.some(m => m.includes("discarding not published"))).to.be.equal(true);
        });
      }

      it('should publish a block that mstpd only turns up on a later look at a still designated port', async()=> {
        BridgePortStateSync.BLOCK_CONFIRM_MS = 20;
        stub.outputFor("showportdetail", portDetail("eth2", "Designated", "discarding"));
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking"));
        await settle(30);
        expect(events).to.be.deep.equal([]);
        stub.outputFor("showportdetail", portDetail("eth2", "Alternate", "discarding"));
        await settle(30);
        expect(events.length).to.be.equal(1);
        expect(events[0][3].role).to.be.equal("alternate");
        expect(sync._pendingBlocks.size).to.be.equal(0);
      });

      it('should stop looking at a designated port after the rechecks are used', async()=> {
        stub.outputFor("showportdetail", portDetail("eth2", "Designated", "discarding"));
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking"));
        await settle(200);
        expect(mstpctlCalls().length).to.be.equal(1 + BridgePortStateSync.BLOCK_RECHECKS);
        expect(sync._pendingBlocks.size).to.be.equal(0);
      });

      it('should not publish a discarding when mstpd no longer has the port discarding', async()=> {
        stub.outputFor("showportdetail", portDetail("eth2", "Backup", "forwarding"));
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking"));
        await settle();
        expect(events).to.be.deep.equal([]);
      });

      it('should publish the discarding without a role when mstpctl fails', async()=> {
        stub.failOn("showportdetail");
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking"));
        await settle();
        expect(events.length).to.be.equal(1);
        expect(events[0][3]).to.be.deep.equal(Object.assign({current_state: "discarding", last_state: "forwarding", role: null}, common));
      });

      it('should drop a discarding that another state ends before the wait is over', async()=> {
        BridgePortStateSync.BLOCK_CONFIRM_MS = 30;
        stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking"));
        await settle(5);
        feed(sync, line("eth2", "learning"), line("eth2", "forwarding"));
        await settle(60);
        // no discarding and no role read, and a port that was not blocked publishes no forwarding
        expect(mstpctlCalls()).to.be.deep.equal([]);
        expect(events).to.be.deep.equal([]);
        expect(sync._pendingBlocks.size).to.be.equal(0);
      });

      it('should not publish a forwarding that equals the last published state after a dropped discarding', async()=> {
        BridgePortStateSync.BLOCK_CONFIRM_MS = 30;
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking"), line("eth2", "forwarding"));
        await settle(60);
        expect(events).to.be.deep.equal([]);
      });

      it('should restart the wait when the port goes discarding again', async()=> {
        BridgePortStateSync.BLOCK_CONFIRM_MS = 30;
        stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking"));
        await settle(20);
        feed(sync, line("eth2", "learning"), line("eth2", "blocking"));
        await settle(20);
        expect(events).to.be.deep.equal([]);
        await settle(40);
        expect(events.map(e => [e[3].current_state, e[3].last_state])).to.be.deep.equal([
          ["discarding", "forwarding"],
        ]);
      });

      it('should publish a discarding with the ts of its line, not of the confirmation', async()=> {
        stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        const T = 1700000000000;
        const origNow = Date.now;
        Date.now = () => T;
        try {
          feed(sync, line("eth2", "blocking"));
        } finally {
          Date.now = origNow;
        }
        await settle();
        expect(events.map(e => e[4])).to.be.deep.equal([T]);
      });

      it('should drop a pending discarding when the monitor stops', async()=> {
        stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking"));
        await sync.stopMonitor();
        await settle();
        expect(events).to.be.deep.equal([]);
        expect(mstpctlCalls()).to.be.deep.equal([]);
      });
    });

    describe('lines that publish nothing', function(){
      it('should ignore a line with the state the port already has', ()=> {
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "forwarding"), line("eth2", "forwarding"));
        expect(events).to.be.deep.equal([]);
      });

      it('should ignore listening after blocking, both being discarding', async()=> {
        stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking"), line("eth2", "listening"));
        await settle();
        expect(events.length).to.be.equal(1);
      });

      it('should ignore a port of another bridge', ()=> {
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking", "br1"), line("eth2.10", "blocking", "br1"));
        expect(events).to.be.deep.equal([]);
        expect(sync._lastStates.get("eth2")).to.be.equal("forwarding");
      });

      it('should ignore a line without a state', ()=> {
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, "4: eth2: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master br0 priority 32 cost 4");
        expect(events).to.be.deep.equal([]);
      });

      it('should ignore an unknown state, keep the stored one and warn once', ()=> {
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "wobbling"), line("eth2", "wobbling"));
        expect(events).to.be.deep.equal([]);
        expect(sync._lastStates.get("eth2")).to.be.equal("forwarding");
        expect(sync.applied).to.be.deep.equal([]);
        expect(logs.warn.length).to.be.equal(1);
      });
    });

    describe('line formats', function(){
      it('should publish a line with the extra state token after the ifname', ()=> {
        const sync = newSync();
        seed(sync, "eth2", "discarding");
        feed(sync, goldLine("eth2", "forwarding"));
        expect(events.length).to.be.equal(1);
        expect(events[0].slice(0, 3)).to.be.deep.equal(["bridge_port_stp_state", "eth2", 0]);
      });
    });

    describe('line formats with @lower', function(){
      it('should not mirror the state of a vlan port of another bridge from a line with the state token before @lower', async()=> {
        const origReadlink = fsp.readlink, origReadFile = fsp.readFile;
        fsp.readlink = async (file) => file === "/sys/class/net/eth2/master" ? "../br0" : (() => { throw new Error("ENOENT"); })();
        fsp.readFile = async () => "3\n";
        try {
          const sync = newSync();
          feed(sync, "4: eth2.100 state UP @eth2: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master br1 state blocking priority 32 cost 4");
          await settle();
          expect(sync.applied).to.be.deep.equal([]);
        } finally {
          fsp.readlink = origReadlink;
          fsp.readFile = origReadFile;
        }
      });

      it('should publish a vlan device line with the state token before @lower', ()=> {
        const sync = newSync();
        seed(sync, "eth0.100", "discarding");
        feed(sync, "4: eth0.100 state UP @eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master br0 state forwarding priority 32 cost 4");
        expect(events.length).to.be.equal(1);
        expect(events[0].slice(0, 3)).to.be.deep.equal(["bridge_port_stp_state", "eth0.100", 0]);
      });
    });

    describe('order', function(){
      it('should publish a block and the change after it as two messages in order', async()=> {
        stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        feed(sync, line("eth2", "blocking"));
        await settle();
        feed(sync, line("eth2", "learning"), line("eth2", "forwarding"));
        expect(events.map(e => [e[2], e[3].current_state, e[3].last_state])).to.be.deep.equal([
          [2, "discarding", "forwarding"], [0, "forwarding", "discarding"],
        ]);
        expect(events.map(e => e[4]).every((ts, i, all) => i === 0 || ts > all[i - 1])).to.be.equal(true);
      });

      it('should keep each port\'s messages apart when two ports change at once', async()=> {
        stub.outputFor("showportdetail br0 eth2", portDetail("eth2", "Backup", "discarding"));
        stub.outputFor("showportdetail br0 eth3", portDetail("eth3", "Alternate", "discarding"));
        const sync = newSync();
        seed(sync, "eth2", "forwarding");
        seed(sync, "eth3", "forwarding");
        feed(sync, line("eth2", "blocking"), line("eth3", "blocking"));
        await settle();
        expect(events.map(e => [e[1], e[3].current_state, e[3].last_state, e[3].role])).to.be.deep.equal([
          ["eth2", "discarding", "forwarding", "backup"], ["eth3", "discarding", "forwarding", "alternate"],
        ]);
      });

      describe('timestamps', function(){
        const T = 1700000000000;
        // the lines are handled in one millisecond: the ts is taken while they are handled
        function feedAt(sync, ...lines) {
          const origNow = Date.now;
          Date.now = () => T;
          try {
            feed(sync, ...lines);
          } finally {
            Date.now = origNow;
          }
        }

        it('should not let two messages of one port tie in time', async()=> {
          stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
          const sync = newSync();
          seed(sync, "eth2", "discarding");
          feedAt(sync, line("eth2", "forwarding"), line("eth2", "blocking"));
          await settle();
          expect(events.map(e => e[3].current_state)).to.be.deep.equal(["forwarding", "discarding"]);
          expect(events.map(e => e[4])).to.be.deep.equal([T, T + 1]);
        });

        it('should keep the ts of another port independent', ()=> {
          const sync = newSync();
          seed(sync, "eth2", "discarding");
          seed(sync, "eth3", "discarding");
          feedAt(sync, line("eth2", "forwarding"), line("eth2", "blocking"), line("eth3", "forwarding"));
          expect(events.map(e => [e[1], e[4]])).to.be.deep.equal([["eth2", T], ["eth3", T]]);
        });
      });
    });

    describe('vlan port state mirroring', function(){
      it('should still apply every state of the own bridge, published or not', ()=> {
        const sync = newSync();
        feed(sync, line("eth2", "forwarding"), line("eth2", "forwarding"), line("eth2", "blocking"), line("eth2", "wobbling"));
        expect(sync.applied).to.be.deep.equal([["eth2", 3], ["eth2", 3], ["eth2", 4]]);
      });
    });

    describe('startMonitor', function(){
      const fs = require('fs');
      const os = require('os');
      const path = require('path');
      const origReadFile = fsp.readFile;
      const origReaddir = fsp.readdir;
      const origSyncTimeout = BridgePortStateSync.INITIAL_SYNC_TIMEOUT_MS;
      const origPath = process.env.PATH;
      let dir, sync;

      before(() => {
        // a `bridge` that stays quiet, so startMonitor can run without watching real links
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-bridge-"));
        fs.writeFileSync(path.join(dir, "bridge"), "#!/bin/sh\nexec sleep 30\n", {mode: 0o755});
      });
      after(() => {
        fs.unlinkSync(path.join(dir, "bridge"));
        fs.rmdirSync(dir);
      });
      beforeEach(() => {
        process.env.PATH = `${dir}${path.delimiter}${origPath}`;
        BridgePortStateSync.INITIAL_SYNC_TIMEOUT_MS = 10;
        fsp.readdir = async () => [];
        sync = newSync();
      });
      afterEach(async () => {
        await sync.stopMonitor();
        process.env.PATH = origPath;
        BridgePortStateSync.INITIAL_SYNC_TIMEOUT_MS = origSyncTimeout;
        fsp.readFile = origReadFile;
        fsp.readdir = origReaddir;
      });

      it('should publish each member\'s state read from sysfs as its initial state', async()=> {
        stub.outputFor("showportdetail", portDetail("eth3", "Alternate", "discarding"));
        fsp.readFile = async (file) => file.includes("/eth2/") ? "3\n" : "4\n";
        await sync.startMonitor(["eth2", "eth3"]);
        // a discarding is confirmed with mstpd like any other
        expect(events.map(e => [e[1], e[2], e[3].current_state, e[3].last_state])).to.be.deep.equal([
          ["eth2", 0, "forwarding", null],
        ]);
        await settle();
        expect(events.map(e => [e[1], e[2], e[3].current_state, e[3].last_state])).to.be.deep.equal([
          ["eth2", 0, "forwarding", null], ["eth3", 2, "discarding", null],
        ]);
        expect(events[1][3].role).to.be.equal("alternate");
        expect(sync._lastStates.get("eth2")).to.be.equal("forwarding");
        expect(sync._lastStates.get("eth3")).to.be.equal("discarding");
        expect(sync.applied).to.be.deep.equal([["eth2", 3], ["eth3", 4]]);
        // a port that is not blocked going down is no block event
        feed(sync, line("eth2", "disabled"));
        expect(events.length).to.be.equal(2);
      });

      it('should set an AP port already in the bridge as an edge port, and leave wired ones', async()=> {
        const origAccess = fsp.access;
        fsp.access = async (p) => { if (!p.includes("/wlan5g_a/phy80211")) throw new Error("ENOENT"); };
        try {
          stub.reset();
          fsp.readFile = async () => "3\n";
          await sync.startMonitor(["eth2", "wlan5g_a"]);
          await settle();
          expect(stub.matching("mstpctl setportadminedge br0 wlan5g_a yes").length).to.be.equal(1);
          expect(stub.matching("mstpctl setportbpdufilter br0 wlan5g_a yes").length).to.be.equal(1);
          expect(stub.matching("setportadminedge").length).to.be.equal(1);
        } finally {
          fsp.access = origAccess;
        }
      });

      it('should not seed a member whose state cannot be read', async()=> {
        fsp.readFile = async () => { throw new Error("ENOENT"); };
        await sync.startMonitor(["eth2"]);
        expect(sync._lastStates.size).to.be.equal(0);
        expect(sync.applied).to.be.deep.equal([]);
      });

      it('should not let an older sysfs read overwrite a newer line', async()=> {
        let release;
        fsp.readFile = () => new Promise(resolve => { release = () => resolve("3\n"); });
        const started = sync.startMonitor(["eth2"]);
        await new Promise(resolve => setImmediate(resolve));
        // the line is newer than the read that is still pending
        sync._handleLine(line("eth2", "blocking"));
        release();
        await started;
        expect(sync._lastStates.get("eth2")).to.be.equal("discarding");
        feed(sync, line("eth2", "forwarding"));
        // the newer discarding ended before it was confirmed, so only the forwarding is published
        expect(events.map(e => [e[3].current_state, e[3].last_state])).to.be.deep.equal([
          ["forwarding", null],
        ]);
      });

      it('should forget the states when the monitor stops', async()=> {
        fsp.readFile = async () => "3\n";
        await sync.startMonitor(["eth2"]);
        await sync.stopMonitor();
        expect(sync._lastStates.size).to.be.equal(0);
        expect(sync._reportedStates.size).to.be.equal(0);
        // the next line is a first sighting again, not a change from the state before the stop
        events.length = 0;
        stub.outputFor("showportdetail", portDetail("eth2", "Backup", "discarding"));
        feed(sync, line("eth2", "blocking"));
        await settle();
        expect(events.length).to.be.equal(1);
        expect(events[0][3].current_state).to.be.equal("discarding");
        expect(events[0][3].last_state).to.be.equal(null);
      });
    });
  });
});
