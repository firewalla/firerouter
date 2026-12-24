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

const pl = require('../../plugins/plugin_loader.js');
const DNSPlugin = require('../../plugins/dns/dns_plugin.js');

// the LAN service status asks each DNS instance which dnsmasq it should run
describe('DNSPlugin service process for the LAN service status', function() {
  const originalGet = pl.getPluginInstance;
  let dir, intf, plugin;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-dns-'));
    intf = null;
    pl.getPluginInstance = (category, name) => category === "interface" && name === "br0" ? intf : null;
    plugin = new DNSPlugin("br0");
    plugin._getConfFilePath = () => path.join(dir, "dnsmasq.dns.br0.conf");
    plugin._getInstancePid = async () => "4242";
  });

  afterEach(() => {
    pl.getPluginInstance = originalGet;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const IntfPlugin = require('../../plugins/interface/intf_base_plugin.js');
  const lan = (config) => { const i = new IntfPlugin("br0"); i.networkConfig = Object.assign({ meta: { type: "lan" } }, config); return i; };

  it('should report the running dnsmasq of an instance with a conf', async () => {
    fs.writeFileSync(plugin._getConfFilePath(), "");
    expect(await plugin.getServiceProcess()).to.deep.equal({ pid: "4242" });
  });

  it('should need a dnsmasq for an enabled LAN with an address even without a conf', async () => {
    intf = lan({ enabled: true, ipv4: "192.0.2.1/24" });
    expect(await plugin.getServiceProcess()).to.deep.equal({ pid: null });
  });

  it('should need one for an enabled LAN with a delegated IPv6 prefix only', async () => {
    intf = lan({ enabled: true, ipv6DelegateFrom: "eth0" });
    expect(await plugin.getServiceProcess()).to.deep.equal({ pid: null });
  });

  it('should need none for a disabled interface, one without an address, a WAN, or no interface', async () => {
    expect(await plugin.getServiceProcess()).to.equal(null);
    intf = lan({ enabled: false, ipv4: "192.0.2.1/24" });
    expect(await plugin.getServiceProcess()).to.equal(null);
    intf = lan({ enabled: true });
    expect(await plugin.getServiceProcess()).to.equal(null);
    intf = lan({ enabled: true, ipv4: "192.0.2.1/24", meta: { type: "wan" }, dhcp: true });
    expect(await plugin.getServiceProcess()).to.equal(null);
  });
});
