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

// Off-box: the link state written over enabled of an OpenVPN interface is not taken for a config change

let chai = require('chai');
let expect = chai.expect;

const stub = require('./stub_exec.js');
const Plugin = require('../../plugins/plugin.js');
const OpenVPNInterfacePlugin = stub.load(require.resolve('../../plugins/interface/openvpn_intf_plugin.js'));

describe('Test OpenVPN interface enabled and link state', function() {
  const config = () => ({enabled: false, instance: "server", type: "server", meta: {uuid: "u", type: "lan"}});
  let plugin;

  beforeEach(async () => {
    stub.reset();
    plugin = new OpenVPNInterfacePlugin("tun_fwvpn");
    await plugin.configure(config());
    // the tunnel exists although the config has the server off
    await plugin.createInterface();
    await new Promise(resolve => setImmediate(resolve));
  });

  it('writes the link state over enabled in memory', () => {
    expect(plugin.networkConfig.enabled).to.equal(true);
  });

  it('sees no change when only the link state differs from the config', () => {
    expect(plugin.getConfigChangeType(config())).to.equal(Plugin.CHANGE_NONE);
  });

  it('keeps a reapply another change asked for', () => {
    plugin.onConfigChanged(Plugin.CHANGE_FULL);
    expect(plugin.getConfigChangeType(config())).to.equal(Plugin.CHANGE_FULL);
  });

  it('sees a change of the configured enabled or of another key', () => {
    expect(plugin.getConfigChangeType(Object.assign(config(), {enabled: true}))).to.not.equal(Plugin.CHANGE_NONE);
    expect(plugin.getConfigChangeType(Object.assign(config(), {instance: "server2"}))).to.equal(Plugin.CHANGE_FULL);
  });

  it('keeps the link state across a configure with the same config', async() => {
    await plugin.configure(config());
    await new Promise(resolve => setImmediate(resolve));
    expect(plugin.networkConfig.enabled).to.equal(true);
    expect(plugin.getConfigChangeType(config())).to.equal(Plugin.CHANGE_NONE);
  });
});
