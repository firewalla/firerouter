/*    Copyright 2016-2026 Firewalla Inc.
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

const stub = require('./stub_exec.js');
const DHCPPlugin = stub.load(require.resolve('../../plugins/dhcp/dhcp_plugin.js'));
const DHCP6Plugin = stub.load(require.resolve('../../plugins/dhcp/dhcp6_plugin.js'));
const pl = require('../../plugins/plugin_loader.js');
let log = require('../../util/logger.js')(__filename, 'info');

// writeDHCPConfFile concatenates its values into a line-oriented dnsmasq conf file that
// etc/dnsmasq.dhcp.default.conf pulls in wholesale with conf-dir, and
// firerouter_dhcp.template.service is User=root with no dhcp-scriptuser set anywhere. A line break
// in one of those values stops being dhcp option data and becomes a daemon setting of its own.
describe('Test dhcp plugin configuration', function(){
  this.timeout(30000);

  const confPath = path.join(os.tmpdir(), `firerouter_test_dhcp_${process.pid}.conf`);

  const write = async (extraOptions, overrides = {}) => {
    await fs.unlinkAsync(confPath).catch(() => {});
    const plugin = new DHCPPlugin("eth0");
    plugin._getConfFilePath = () => confPath;
    await plugin.writeDHCPConfFile(
      overrides.iface || "eth0",
      overrides.tags || [],
      "192.168.10.100", "192.168.10.150", "255.255.255.0", overrides.lease || "86400",
      overrides.gateway || "192.168.10.1",
      overrides.nameservers || ["192.168.10.1"],
      overrides.searchDomains || [],
      extraOptions
    ).catch(() => {});
    return await fs.readFileAsync(confPath, {encoding: "utf8"}).catch(() => null);
  };

  after(async () => {
    await fs.unlinkAsync(confPath).catch(() => {});
  });

  // The writer itself does not screen its input. `ncm.validateConfig` is what keeps a control
  // character out of these fields, and what restricts an extraOptions key to a DHCP option code -
  // both covered in test/core/test_ncm.js. What is worth pinning here is the shape of what the
  // writer emits, since every line of it is a directive dnsmasq will act on.
  it('should generate ordinary dhcp options', async() => {
    const content = await write({"15": "lan.example", "252": {value: "http://wpad.example/wpad.dat", force: true}},
      {tags: ["tag1"], searchDomains: ["lan.example"]});
    log.debug("dhcp conf\n", content);
    expect(content).to.not.be.null;
    expect(content).to.contain("dhcp-range=tag:eth0,tag:tag1,192.168.10.100,192.168.10.150,255.255.255.0,86400");
    expect(content).to.contain("dhcp-option=tag:eth0,tag:tag1,3,192.168.10.1");
    expect(content).to.contain("dhcp-option=tag:eth0,tag:tag1,15,lan.example");
    expect(content).to.contain("dhcp-option-force=tag:eth0,tag:tag1,252,http://wpad.example/wpad.dat");
    // nothing in the generated file may be a daemon setting rather than dhcp option data
    for (const line of content.split("\n"))
      expect(line, `unexpected directive ${line}`).to.match(/^(dhcp-range|dhcp-option|dhcp-option-force|dhcp-boot)=/);
  });
});

describe('Test dhcp plugin apply', function(){
  this.timeout(30000);

  const confPath = path.join(os.tmpdir(), `firerouter_test_dhcp_apply_${process.pid}.conf`);
  const range = {from: "192.168.10.100", to: "192.168.10.150"};
  const origGetPluginInstance = pl.getPluginInstance;
  let ifaces;
  let restarts;

  const build = (name, config = {range, subnetMask: "255.255.255.0", lease: 86400}, Plugin = DHCPPlugin) => {
    const plugin = stub.build(Plugin, name, config);
    plugin._getConfFilePath = () => confPath;
    plugin._restartService = () => { restarts++; };
    return plugin;
  };
  const read = () => fs.readFileAsync(confPath, {encoding: "utf8"}).catch(() => null);

  beforeEach(async () => {
    ifaces = {};
    restarts = 0;
    pl.getPluginInstance = (category, name) => category === "interface" ? ifaces[name] : null;
    await fs.unlinkAsync(confPath).catch(() => {});
  });

  afterEach(async () => {
    pl.getPluginInstance = origGetPluginInstance;
    await fs.unlinkAsync(confPath).catch(() => {});
  });

  it('should subscribe to the interface, write its range and restart dhcp', async() => {
    ifaces.br1 = stub.fakeInterface();
    const plugin = build("br1");
    await plugin.apply();
    expect(ifaces.br1.subscribers).to.deep.equal([plugin]);
    expect(await read()).to.contain("dhcp-range=tag:br1,192.168.10.100,192.168.10.150,255.255.255.0,86400");
    expect(restarts).to.equal(1);
  });

  it('should tag a virtual interface by its parent but look it up by its own name', async() => {
    ifaces["br0:0"] = stub.fakeInterface();
    const plugin = build("br0:0");
    await plugin.apply();
    expect(ifaces["br0:0"].subscribers).to.deep.equal([plugin]);
    expect(await read()).to.contain("dhcp-range=tag:br0,");
    expect(await read()).to.not.contain("tag:br0:0");
  });

  it('should write nothing and schedule no restart while the interface is not present', async() => {
    ifaces.br1 = stub.fakeInterface({isInterfacePresent: async () => false});
    const plugin = build("br1");
    await plugin.apply();
    // still subscribed, so the plugin is applied again once the interface shows up
    expect(ifaces.br1.subscribers).to.deep.equal([plugin]);
    expect(await read()).to.be.null;
    expect(restarts).to.equal(0);
  });

  it('should fail without an interface plugin and write nothing', async() => {
    const plugin = build("br1");
    let thrown = null;
    await plugin.apply().catch((err) => { thrown = err; });
    expect(thrown).to.equal("Interface plugin br1 is not found");
    expect(await read()).to.be.null;
    expect(restarts).to.equal(0);
  });

  describe('relay mode', function(){
    const relayConfig = (servers) => ({relay: {servers}});
    const withAddress = (addresses) => stub.fakeInterface({getIPv4Addresses: async () => addresses});

    it('should write one dhcp-relay line for a server, from the address of the network', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      await build("br1", relayConfig(["10.20.0.5"])).apply();
      expect(await read()).to.equal("dhcp-relay=192.168.10.1,10.20.0.5");
      expect(restarts).to.equal(1);
    });

    it('should write one line per server', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      await build("br1", relayConfig(["10.20.0.5", "10.20.0.6"])).apply();
      const content = await read();
      expect(content.split("\n")).to.deep.equal(["dhcp-relay=192.168.10.1,10.20.0.5", "dhcp-relay=192.168.10.1,10.20.0.6"]);
      // dnsmasq must not be handed a range or any other directive for a relayed network
      for (const line of content.split("\n"))
        expect(line, `unexpected directive ${line}`).to.match(/^dhcp-relay=/);
    });

    it('should write only the relay line whatever local server fields the entry carries', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      const full = {range, subnetMask: "255.255.255.0", lease: 86400, gateway: "192.168.10.1", nameservers: ["192.168.10.1"],
        searchDomain: [".lan"], extraOptions: {"15": "lan.example"}, tags: ["grp1"]};
      const garbage = Object.assign({}, full, {range: {from: "x", to: "y"}});
      for (const local of [full, garbage, {range: {}}, {range: null}]) {
        await build("br1", Object.assign({relay: {servers: ["10.20.0.5"]}}, local)).apply();
        const content = await read();
        expect(content, JSON.stringify(local)).to.equal("dhcp-relay=192.168.10.1,10.20.0.5");
        expect(content).to.not.match(/dhcp-range|dhcp-option/);
      }
    });

    it('should take the address as it is when it carries no prefix length', async() => {
      ifaces.br1 = withAddress(["192.168.10.1"]);
      await build("br1", relayConfig(["10.20.0.5"])).apply();
      expect(await read()).to.equal("dhcp-relay=192.168.10.1,10.20.0.5");
    });

    it('should not relay to a server on the network itself', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      await build("br1", relayConfig(["192.168.10.2", "10.20.0.5"])).apply();
      expect(await read()).to.equal("dhcp-relay=192.168.10.1,10.20.0.5");
    });

    it('should write an empty file and restart when every server is on the network', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      await build("br1", relayConfig(["192.168.10.2", "192.168.10.3"])).apply();
      expect(await read()).to.equal("");
      expect(restarts).to.equal(1);
    });

    it('should decide which servers are on the network from its current prefix', async() => {
      let addresses = ["192.168.10.1/24"];
      ifaces.br1 = stub.fakeInterface({getIPv4Addresses: async () => addresses});
      const servers = ["192.168.11.5"];
      const plugin = build("br1", relayConfig(servers));
      await plugin.apply();
      expect(await read()).to.equal("dhcp-relay=192.168.10.1,192.168.11.5");
      addresses = ["192.168.10.1/23"];
      await plugin.apply();
      expect(await read()).to.equal("");
      expect(servers).to.deep.equal(["192.168.11.5"]);
    });

    it('should subscribe to the interface in relay mode too', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      const plugin = build("br1", relayConfig(["10.20.0.5"]));
      await plugin.apply();
      expect(ifaces.br1.subscribers).to.deep.equal([plugin]);
    });

    it('should write nothing, warn and schedule no restart when the interface has no ipv4 yet', async() => {
      for (const addresses of [null, []]) {
        restarts = 0;
        ifaces.br1 = withAddress(addresses);
        await build("br1", relayConfig(["10.20.0.5"])).apply();
        expect(await read(), `addresses ${JSON.stringify(addresses)}`).to.be.null;
        expect(restarts).to.equal(0);
      }
    });

    it('should write nothing while the interface is not present', async() => {
      ifaces.br1 = stub.fakeInterface({isInterfacePresent: async () => false, getIPv4Addresses: async () => ["192.168.10.1/24"]});
      await build("br1", relayConfig(["10.20.0.5"])).apply();
      expect(await read()).to.be.null;
      expect(restarts).to.equal(0);
    });

    it('should leave the output of a local network as it was when relay is null or absent', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      const expected = "dhcp-range=tag:br1,192.168.10.100,192.168.10.150,255.255.255.0,86400\n";
      for (const extra of [{}, {relay: null}]) {
        await build("br1", Object.assign({range, subnetMask: "255.255.255.0", lease: 86400}, extra)).apply();
        expect(await read()).to.equal(expected);
      }
    });

    it('should replace the whole file when a network switches between local and relay, and apply twice safely', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      const local = build("br1");
      const relayed = build("br1", relayConfig(["10.20.0.5"]));
      // plugin_loader flushes the previous instance before it applies the new one
      await local.apply();
      expect(await read()).to.contain("dhcp-range=");
      await local.flush();
      await relayed.apply();
      expect(await read()).to.equal("dhcp-relay=192.168.10.1,10.20.0.5");
      await relayed.flush();
      await relayed.apply();
      expect(await read()).to.equal("dhcp-relay=192.168.10.1,10.20.0.5");
      await relayed.flush();
      await local.apply();
      const content = await read();
      expect(content).to.contain("dhcp-range=tag:br1,");
      expect(content).to.not.contain("dhcp-relay");
    });
  });

  // the relay server answers server:67 -> giaddr:67, which the wan input drop would catch
  describe('relay reply rules', function(){
    const relayConfig = (servers) => ({relay: {servers}});
    const withAddress = (addresses) => stub.fakeInterface({getIPv4Addresses: async () => addresses});
    const LIST = "iptables -w -S FR_DHCP_RELAY";
    // a rule as `iptables -S` prints it, the comment is quoted when it holds more than letters, digits and '-'
    const listed = (server, giaddr, name) => {
      const comment = /^[A-Za-z0-9_-]+$/.test(name) ? name : `"${name}"`;
      return `-A FR_DHCP_RELAY -s ${server}/32 -d ${giaddr}/32 -p udp -m udp --sport 67 --dport 67 -m comment --comment ${comment} -j ACCEPT`;
    };
    const deletion = (server, giaddr, name) =>
      `sudo iptables -w -D FR_DHCP_RELAY -s ${server}/32 -d ${giaddr}/32 -p udp -m udp --sport 67 --dport 67 -m comment --comment ${name} -j ACCEPT`;
    // what the chain holds at the first listing, then at every later one
    const chain = (before, after = []) => {
      let n = 0;
      stub.outputFor(LIST, () => (n++ === 0 ? before : after).join("\n") + "\n");
    };
    const added = () => stub.matching("-A FR_DHCP_RELAY");
    const removed = () => stub.matching("-D FR_DHCP_RELAY");
    const warnings = (plugin) => {
      const warns = [];
      plugin.log = Object.assign({}, plugin.log, {warn: (...args) => warns.push(args.join(" "))});
      return warns;
    };

    beforeEach(() => {
      stub.reset();
    });

    it('should allow the replies of the server to the address of the network, tagged with the network', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      await build("br1", relayConfig(["10.20.0.5"])).apply();
      expect(added().length).to.equal(1);
      expect(added()[0]).to.contain("-A FR_DHCP_RELAY -s 10.20.0.5 -d 192.168.10.1 -p udp --sport 67 --dport 67 -m comment --comment dhcp-relay-br1 -j ACCEPT");
      expect(removed().length).to.equal(0);
      // not tied to the interface the reply arrives on
      expect(added()[0]).to.not.contain(" -i ");
    });

    it('should allow each of several servers', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      await build("br1", relayConfig(["10.20.0.5", "10.20.0.6"])).apply();
      expect(added().length).to.equal(2);
      expect(added()[0]).to.contain("-s 10.20.0.5 -d 192.168.10.1 ");
      expect(added()[1]).to.contain("-s 10.20.0.6 -d 192.168.10.1 ");
    });

    it('should allow replies only from the servers outside the network', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      await build("br1", relayConfig(["192.168.10.2", "10.20.0.5"])).apply();
      expect(added().length).to.equal(1);
      expect(added()[0]).to.contain("-s 10.20.0.5 -d 192.168.10.1 ");
    });

    it('should delete the old rules and add none when every server is on the network', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      chain([listed("10.20.0.5", "192.168.10.1", "dhcp-relay-br1")]);
      await build("br1", relayConfig(["192.168.10.2"])).apply();
      expect(removed()).to.deep.equal([deletion("10.20.0.5", "192.168.10.1", "dhcp-relay-br1")]);
      expect(added().length).to.equal(0);
    });

    it('should add no rule for a local network', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      await build("br1").apply();
      expect(added().length).to.equal(0);
    });

    it('should touch nothing while the interface is not present or has no ipv4', async() => {
      ifaces.br1 = stub.fakeInterface({isInterfacePresent: async () => false, getIPv4Addresses: async () => ["192.168.10.1/24"]});
      await build("br1", relayConfig(["10.20.0.5"])).apply();
      ifaces.br2 = withAddress([]);
      await build("br2", relayConfig(["10.20.0.5"])).apply();
      expect(stub.matching("FR_DHCP_RELAY").length).to.equal(0);
    });

    it('should delete the rules it finds in the chain on flush, also in a new instance with no memory', async() => {
      chain([listed("10.20.0.5", "192.168.10.1", "dhcp-relay-br1"), listed("10.20.0.6", "192.168.10.1", "dhcp-relay-br1")]);
      const plugin = build("br1", relayConfig(["10.20.0.5", "10.20.0.6"]));
      const warns = warnings(plugin);
      await plugin.flush();
      expect(removed().length).to.equal(2);
      expect(removed()[0]).to.equal(deletion("10.20.0.5", "192.168.10.1", "dhcp-relay-br1"));
      expect(removed()[1]).to.equal(deletion("10.20.0.6", "192.168.10.1", "dhcp-relay-br1"));
      expect(warns).to.deep.equal([]);
    });

    it('should delete a rule whose comment iptables prints quoted', async() => {
      chain([listed("10.20.0.5", "192.168.10.1", "dhcp-relay-br1:0")]);
      await build("br1:0", relayConfig(["10.20.0.5"])).flush();
      expect(removed()).to.deep.equal([deletion("10.20.0.5", "192.168.10.1", "dhcp-relay-br1:0")]);
    });

    it('should leave the rules of other networks alone', async() => {
      chain([
        listed("10.20.0.5", "192.168.10.1", "dhcp-relay-br1"),
        listed("10.20.0.5", "192.168.20.1", "dhcp-relay-br2"),
        // same prefix, a different network
        listed("10.20.0.5", "192.168.30.1", "dhcp-relay-br10"),
        listed("10.20.0.5", "192.168.40.1", "dhcp-relay-br1:0"),
        // not a rule of the plugin at all
        "-A FR_DHCP_RELAY -s 10.20.0.9/32 -p udp -j ACCEPT",
        "-N FR_DHCP_RELAY",
      ]);
      await build("br1", relayConfig(["10.20.0.5"])).flush();
      expect(removed()).to.deep.equal([deletion("10.20.0.5", "192.168.10.1", "dhcp-relay-br1")]);
    });

    it('should delete the old rule and then add the new one when the servers change, after a restart too', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      chain([listed("10.20.0.5", "192.168.10.1", "dhcp-relay-br1")]);
      await build("br1", relayConfig(["10.20.0.6"])).apply();
      expect(removed()).to.deep.equal([deletion("10.20.0.5", "192.168.10.1", "dhcp-relay-br1")]);
      expect(added().length).to.equal(1);
      expect(added()[0]).to.contain("-s 10.20.0.6 -d 192.168.10.1 ");
      expect(stub.calls.indexOf(removed()[0])).to.be.below(stub.calls.indexOf(added()[0]));
    });

    it('should delete the old rule before adding when the address of the network changes', async() => {
      let addresses = ["192.168.10.1/24"];
      ifaces.br1 = stub.fakeInterface({getIPv4Addresses: async () => addresses});
      const plugin = build("br1", relayConfig(["10.20.0.5"]));
      await plugin.apply();
      addresses = ["192.168.11.1/24"];
      chain([listed("10.20.0.5", "192.168.10.1", "dhcp-relay-br1")]);
      await plugin.apply();
      expect(removed()).to.deep.equal([deletion("10.20.0.5", "192.168.10.1", "dhcp-relay-br1")]);
      expect(added().length).to.equal(2);
      expect(added()[1]).to.contain("-s 10.20.0.5 -d 192.168.11.1 ");
    });

    it('should delete the rules when a network switches from relay to a local server', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      chain([listed("10.20.0.5", "192.168.10.1", "dhcp-relay-br1")]);
      await build("br1").apply();
      expect(removed()).to.deep.equal([deletion("10.20.0.5", "192.168.10.1", "dhcp-relay-br1")]);
      expect(added().length).to.equal(0);
    });

    it('should treat a missing chain as no rules', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      stub.failOn(LIST);
      const plugin = build("br1", relayConfig(["10.20.0.5"]));
      const warns = warnings(plugin);
      await plugin.apply();
      await plugin.flush();
      expect(removed().length).to.equal(0);
      expect(added().length).to.equal(1);
      expect(warns).to.deep.equal([]);
    });

    it('should list the chain once when it holds no rule of the network', async() => {
      chain([listed("10.20.0.5", "192.168.20.1", "dhcp-relay-br2")]);
      await build("br1").flush();
      expect(stub.matching(LIST).length).to.equal(1);
      expect(removed().length).to.equal(0);
    });

    it('should list the chain again after deleting, to check nothing is left', async() => {
      chain([listed("10.20.0.5", "192.168.10.1", "dhcp-relay-br1")]);
      await build("br1").flush();
      expect(stub.matching(LIST).length).to.equal(2);
    });

    it('should warn when a rule is still in the chain after it was deleted', async() => {
      const rule = listed("10.20.0.5", "192.168.10.1", "dhcp-relay-br1");
      chain([rule], [rule]);
      const plugin = build("br1", relayConfig(["10.20.0.5"]));
      const warns = warnings(plugin);
      await plugin.flush();
      expect(removed().length).to.equal(1);
      expect(warns.length).to.equal(1);
      expect(warns[0]).to.contain("br1");
    });

    it('should still write the relay conf and restart when adding a rule fails', async() => {
      ifaces.br1 = withAddress(["192.168.10.1/24"]);
      stub.failOn("-A FR_DHCP_RELAY");
      const plugin = build("br1", relayConfig(["10.20.0.5"]));
      await plugin.apply();
      expect(await read()).to.equal("dhcp-relay=192.168.10.1,10.20.0.5");
      expect(restarts).to.equal(1);
    });

    it('should keep the relay rules of the ipv4 plugin when the dhcp6 plugin of the same name is flushed', async() => {
      chain([listed("10.20.0.5", "192.168.10.1", "dhcp-relay-br1")]);
      // same fixture overrides as the ipv4 plugin, so the flush neither unlinks a real conf file nor restarts the real service
      const plugin = build("br1", {}, DHCP6Plugin);
      await plugin.flush();
      expect(stub.matching("FR_DHCP_RELAY").length).to.equal(0);
      expect(restarts).to.equal(1);
    });
  });
});
